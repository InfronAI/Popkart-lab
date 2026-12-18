#!/usr/bin/env python3
"""
train_cl_rl1636.py — Multi-GPU 0-ULP Vectorized Closed-Loop Policy Optimizer (BC + Long-Horizon PPO)
for stock-1636 (Light Knight Xun) on village_R01 (2 laps = 7,543.081m).

Couples directly to `libsim1636_vecenv.so` via zero-copy CUDA device pointers (`tensor.data_ptr()`).
Automatically extracts and 0-ULP CPU-verifies any full-race (startOffset=0) closed-loop rollout
that improves upon `best_exact_ms`!
"""
import argparse
import ctypes
import math
import os
import time
import torch
import torch.nn as nn
import torch.nn.functional as F

OBS_DIM = 56
MASK_DIM = 14  # steer[5], drift[3], boost[4], ex[2]


class VecEnv1636:
    def __init__(self, lib_path: str, gpu_id: int, n_envs: int,
                 geo_path: str, meta_path: str, seed_bin: str,
                 save_prefix: str, init_best_ms: float):
        self.lib = ctypes.CDLL(lib_path)
        self.lib.vecenv_create.argtypes = [
            ctypes.c_int, ctypes.c_int, ctypes.c_char_p, ctypes.c_char_p,
            ctypes.c_char_p, ctypes.c_char_p, ctypes.c_double
        ]
        self.lib.vecenv_create.restype = ctypes.c_void_p
        self.lib.vecenv_num_ref_ticks.argtypes = [ctypes.c_void_p]
        self.lib.vecenv_num_ref_ticks.restype = ctypes.c_int
        self.lib.vecenv_reset_masked.argtypes = [
            ctypes.c_void_p, ctypes.c_uint64, ctypes.c_uint64, ctypes.c_uint64, ctypes.c_uint64
        ]
        self.lib.vecenv_step.argtypes = [
            ctypes.c_void_p, ctypes.c_int, ctypes.c_uint64,
            ctypes.c_uint64, ctypes.c_uint64, ctypes.c_uint64,
            ctypes.c_uint64, ctypes.c_uint64, ctypes.c_uint64
        ]
        self.lib.vecenv_save_winner.argtypes = [ctypes.c_void_p, ctypes.c_int]
        self.lib.vecenv_save_winner.restype = ctypes.c_double
        self.lib.vecenv_extract_demo.argtypes = [
            ctypes.c_void_p, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int
        ]
        self.lib.vecenv_extract_demo.restype = ctypes.c_int

        self.device = torch.device(f"cuda:{gpu_id}")
        self.gpu_id = gpu_id
        self.n_envs = n_envs
        self.best_ms = init_best_ms
        self.handle = self.lib.vecenv_create(
            gpu_id, n_envs,
            geo_path.encode(), meta_path.encode(), seed_bin.encode(),
            save_prefix.encode(), float(init_best_ms)
        )
        self.n_ref = self.lib.vecenv_num_ref_ticks(self.handle)

        self.obs = torch.zeros((n_envs, OBS_DIM), dtype=torch.float32, device=self.device)
        self.mask = torch.ones((n_envs, MASK_DIM), dtype=torch.float32, device=self.device)
        self.rew = torch.zeros(n_envs, dtype=torch.float32, device=self.device)
        self.done = torch.zeros(n_envs, dtype=torch.uint8, device=self.device)
        self.fin_ms = torch.zeros(n_envs, dtype=torch.int32, device=self.device)
        self.exact_ms = torch.full((n_envs,), 1e9, dtype=torch.float32, device=self.device)
        self.is_full_ep = torch.zeros(n_envs, dtype=torch.bool, device=self.device)

    def extract_demo(self, demo_bin: str, max_samples: int = 16000):
        h_obs = torch.zeros((max_samples, OBS_DIM), dtype=torch.float32)
        h_mask = torch.zeros((max_samples, MASK_DIM), dtype=torch.float32)
        h_act = torch.zeros((max_samples, 4), dtype=torch.int32)
        n = self.lib.vecenv_extract_demo(
            self.handle, demo_bin.encode(),
            h_obs.data_ptr(), h_mask.data_ptr(), h_act.data_ptr(), max_samples
        )
        return (
            h_obs[:n].to(self.device),
            h_mask[:n].to(self.device),
            h_act[:n].long().to(self.device),
        )

    def sample_start_ticks(self, count: int, full_prob: float) -> torch.Tensor:
        r = torch.rand(count, device=self.device)
        starts = torch.zeros(count, dtype=torch.int32, device=self.device)
        ckpt_m = r >= full_prob
        n_c = int(ckpt_m.sum().item())
        if n_c > 0:
            # Mixture of uniform checkpoints and high-headroom focus zones (Sec 10, Uphill, Big-C)
            u = torch.randint(0, max(1, self.n_ref - 320), (n_c,), device=self.device, dtype=torch.int32)
            z_sel = torch.rand(n_c, device=self.device)
            z1 = torch.randint(4850, min(6400, self.n_ref - 200), (n_c,), device=self.device, dtype=torch.int32)
            z2 = torch.randint(1200, min(2600, self.n_ref - 200), (n_c,), device=self.device, dtype=torch.int32)
            z3 = torch.randint(6800, min(8300, self.n_ref - 200), (n_c,), device=self.device, dtype=torch.int32)
            picked = torch.where(z_sel < 0.25, z1, torch.where(z_sel < 0.45, z2, torch.where(z_sel < 0.65, z3, u)))
            starts[ckpt_m] = picked
        return starts

    def reset_all(self, full_prob: float = 0.40):
        rmask = torch.ones(self.n_envs, dtype=torch.uint8, device=self.device)
        starts = self.sample_start_ticks(self.n_envs, full_prob)
        self.is_full_ep = (starts == 0)
        self.lib.vecenv_reset_masked(
            self.handle, rmask.data_ptr(), starts.data_ptr(),
            self.obs.data_ptr(), self.mask.data_ptr()
        )
        torch.cuda.synchronize(self.device)
        return self.obs, self.mask

    def step(self, actions_i32: torch.Tensor, action_repeat: int = 1, full_prob: float = 0.40):
        self.lib.vecenv_step(
            self.handle, action_repeat, actions_i32.data_ptr(),
            self.obs.data_ptr(), self.mask.data_ptr(), self.rew.data_ptr(),
            self.done.data_ptr(), self.fin_ms.data_ptr(), self.exact_ms.data_ptr()
        )
        done_bool = self.done.bool()
        fin_full_mask = done_bool & self.is_full_ep & (self.fin_ms > 0)
        n_full_fin = int(fin_full_mask.sum().item())
        min_full_ex = None

        if n_full_fin > 0:
            ex_vals = self.exact_ms[fin_full_mask]
            min_val, min_rel = torch.min(ex_vals, dim=0)
            min_full_ex = float(min_val.item())
            if min_full_ex < self.best_ms:
                full_indices = torch.nonzero(fin_full_mask, as_tuple=False).squeeze(-1)
                win_env = int(full_indices[min_rel].item())
                torch.cuda.synchronize(self.device)
                verified_ex = self.lib.vecenv_save_winner(self.handle, win_env)
                if verified_ex < self.best_ms:
                    self.best_ms = verified_ex

        if done_bool.any():
            starts = torch.zeros(self.n_envs, dtype=torch.int32, device=self.device)
            n_d = int(done_bool.sum().item())
            new_st = self.sample_start_ticks(n_d, full_prob)
            starts[done_bool] = new_st
            self.is_full_ep[done_bool] = (new_st == 0)
            self.lib.vecenv_reset_masked(
                self.handle, self.done.data_ptr(), starts.data_ptr(),
                self.obs.data_ptr(), self.mask.data_ptr()
            )

        return self.obs, self.mask, self.rew, done_bool, n_full_fin, min_full_ex


class ResBlock(nn.Module):
    def __init__(self, dim: int):
        super().__init__()
        self.fc1 = nn.Linear(dim, dim)
        self.ln1 = nn.LayerNorm(dim)
        self.fc2 = nn.Linear(dim, dim)
        self.ln2 = nn.LayerNorm(dim)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        h = F.silu(self.ln1(self.fc1(x)))
        h = self.ln2(self.fc2(h))
        return F.silu(x + h)


class KartPolicy1636(nn.Module):
    def __init__(self, hidden: int = 512):
        super().__init__()
        self.inp = nn.Sequential(nn.Linear(OBS_DIM, hidden), nn.LayerNorm(hidden), nn.SiLU())
        self.b1 = ResBlock(hidden)
        self.b2 = ResBlock(hidden)
        self.b3 = ResBlock(hidden)
        self.pi_head = nn.Linear(hidden, MASK_DIM)
        self.v_head = nn.Sequential(nn.Linear(hidden, 256), nn.SiLU(), nn.Linear(256, 1))

        nn.init.orthogonal_(self.pi_head.weight, gain=0.02)
        nn.init.zeros_(self.pi_head.bias)

    def forward(self, obs: torch.Tensor, mask: torch.Tensor):
        h = self.b3(self.b2(self.b1(self.inp(obs))))
        raw_logits = self.pi_head(h)
        masked_logits = raw_logits.masked_fill(mask < 0.5, -1e9)
        val = self.v_head(h).squeeze(-1)
        return masked_logits, val

    @staticmethod
    def split_logits(masked_logits: torch.Tensor):
        return (
            masked_logits[:, 0:5],
            masked_logits[:, 5:8],
            masked_logits[:, 8:12],
            masked_logits[:, 12:14],
        )

    def act(self, obs: torch.Tensor, mask: torch.Tensor, deterministic: bool = False):
        logits, val = self.forward(obs, mask)
        ls, ld, lb, le = self.split_logits(logits)
        ds = torch.distributions.Categorical(logits=ls)
        dd = torch.distributions.Categorical(logits=ld)
        db = torch.distributions.Categorical(logits=lb)
        de = torch.distributions.Categorical(logits=le)
        if deterministic:
            a0, a1, a2, a3 = ls.argmax(-1), ld.argmax(-1), lb.argmax(-1), le.argmax(-1)
        else:
            a0, a1, a2, a3 = ds.sample(), dd.sample(), db.sample(), de.sample()
        logp = ds.log_prob(a0) + dd.log_prob(a1) + db.log_prob(a2) + de.log_prob(a3)
        acts = torch.stack([a0, a1, a2, a3], dim=-1)
        return acts, logp, val

    def evaluate_actions(self, obs: torch.Tensor, mask: torch.Tensor, acts: torch.Tensor):
        logits, val = self.forward(obs, mask)
        ls, ld, lb, le = self.split_logits(logits)
        ds = torch.distributions.Categorical(logits=ls)
        dd = torch.distributions.Categorical(logits=ld)
        db = torch.distributions.Categorical(logits=lb)
        de = torch.distributions.Categorical(logits=le)
        logp = (
            ds.log_prob(acts[:, 0])
            + dd.log_prob(acts[:, 1])
            + db.log_prob(acts[:, 2])
            + de.log_prob(acts[:, 3])
        )
        ent = ds.entropy() + dd.entropy() + db.entropy() + de.entropy()
        return logp, ent, val


def bc_loss_fn(model: KartPolicy1636, d_obs: torch.Tensor, d_mask: torch.Tensor, d_act: torch.Tensor):
    logits, _ = model(d_obs, d_mask)
    ls, ld, lb, le = model.split_logits(logits)
    dev = d_obs.device
    wd = torch.tensor([1.0, 1.0, 10.0], device=dev)
    wb = torch.tensor([1.0, 10.0, 22.0, 16.0], device=dev)
    we = torch.tensor([1.0, 40.0], device=dev)
    loss = (
        F.cross_entropy(ls, d_act[:, 0])
        + F.cross_entropy(ld, d_act[:, 1], weight=wd)
        + 2.0 * F.cross_entropy(lb, d_act[:, 2], weight=wb)
        + 2.5 * F.cross_entropy(le, d_act[:, 3], weight=we)
    )
    return loss


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--lib", default="./libsim1636_vecenv.so")
    ap.add_argument("--gpu", type=int, default=0)
    ap.add_argument("--envs", type=int, default=4096)
    ap.add_argument("--horizon", type=int, default=128)
    ap.add_argument("--action-repeat", type=int, default=1)
    ap.add_argument("--seed-bin", default="experiments/highway/native/cuda_v61_ticks.bin")
    ap.add_argument("--extra-demos", nargs="*", default=[])
    ap.add_argument("--save-prefix", default="/workspace/rl_cl1636")
    ap.add_argument("--init-best-ms", type=float, default=90223.156)
    ap.add_argument("--bc-epochs", type=int, default=450)
    ap.add_argument("--bc-anchor", type=float, default=0.15)
    ap.add_argument("--updates", type=int, default=1200)
    ap.add_argument("--lr", type=float, default=2.5e-4)
    ap.add_argument("--ent-coef", type=float, default=0.006)
    ap.add_argument("--full-prob", type=float, default=0.35)
    ap.add_argument("--hidden", type=int, default=512)
    args = ap.parse_args()

    torch.cuda.set_device(args.gpu)
    torch.backends.cuda.matmul.allow_tf32 = True
    device = torch.device(f"cuda:{args.gpu}")

    env = VecEnv1636(
        args.lib, args.gpu, args.envs,
        "experiments/highway/native/village_R01_geo.bin",
        "experiments/highway/native/scene_meta.bin",
        args.seed_bin, args.save_prefix, args.init_best_ms
    )

    obs_list, mask_list, act_list = [], [], []
    for dp in [args.seed_bin] + list(args.extra_demos):
        if os.path.exists(dp):
            o, m, a = env.extract_demo(dp)
            obs_list.append(o)
            mask_list.append(m)
            act_list.append(a)
            print(f"[GPU {args.gpu}] Loaded teacher demo {dp}: {o.shape[0]} ticks", flush=True)
    d_obs = torch.cat(obs_list, dim=0)
    d_mask = torch.cat(mask_list, dim=0)
    d_act = torch.cat(act_list, dim=0)

    model = KartPolicy1636(hidden=args.hidden).to(device)
    model = torch.compile(model)

    # Phase 1: Multi-Demo Supervised BC Warmup (with tiny observation jitter for closed-loop tube stability!)
    if args.bc_epochs > 0:
        bc_opt = torch.optim.AdamW(model.parameters(), lr=1e-3, weight_decay=1e-4)
        t0 = time.time()
        n_demo = d_obs.shape[0]
        bs = 2048
        for ep in range(args.bc_epochs):
            perm = torch.randperm(n_demo, device=device)
            tot_l = 0.0
            steps = 0
            for i in range(0, n_demo, bs):
                idx = perm[i:i + bs]
                bo = d_obs[idx]
                # Anneal small kinematic jitter to 0 in final third of BC so trigger timing is razor-sharp!
                jit = 0.002 * max(0.0, 1.0 - (ep / max(1.0, args.bc_epochs * 0.7)))
                if jit > 0.0:
                    noise = torch.randn_like(bo) * jit
                    noise[:, 4:42] = 0.0  # preserve discrete flags, timers, and exact progress Fourier phase!
                    bo = bo + noise
                loss = bc_loss_fn(model, bo, d_mask[idx], d_act[idx])
                bc_opt.zero_grad(set_to_none=True)
                loss.backward()
                bc_opt.step()
                tot_l += float(loss.item())
                steps += 1
            if ep % 100 == 0 or ep == args.bc_epochs - 1:
                print(f"[GPU {args.gpu} BC] epoch {ep:3d}/{args.bc_epochs} | loss={tot_l/max(1,steps):.4f} ({time.time()-t0:.1f}s)", flush=True)

    # Phase 2: Long-Horizon Potential-Shaped PPO (with 18-update Value-Head Warmup so random v_head doesn't shatter BC!)
    vf_only_opt = torch.optim.AdamW(model.v_head.parameters(), lr=1e-3, eps=1e-5)
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, eps=1e-5)
    vf_warmup_updates = 18
    T = args.horizon
    N = args.envs
    b_obs = torch.zeros((T, N, OBS_DIM), dtype=torch.float32, device=device)
    b_mask = torch.zeros((T, N, MASK_DIM), dtype=torch.float32, device=device)
    b_act = torch.zeros((T, N, 4), dtype=torch.long, device=device)
    b_logp = torch.zeros((T, N), dtype=torch.float32, device=device)
    b_rew = torch.zeros((T, N), dtype=torch.float32, device=device)
    b_done = torch.zeros((T, N), dtype=torch.float32, device=device)
    b_val = torch.zeros((T, N), dtype=torch.float32, device=device)

    obs, mask = env.reset_all(full_prob=args.full_prob)
    gamma = 0.9995
    gae_lambda = 0.97
    start_wall = time.time()
    total_env_ticks = 0

    for upd in range(1, args.updates + 1):
        u_t0 = time.time()
        full_finishes = 0
        best_batch_ms = None

        with torch.no_grad(), torch.amp.autocast("cuda", dtype=torch.bfloat16):
            for t in range(T):
                b_obs[t].copy_(obs)
                b_mask[t].copy_(mask)
                acts, logp, val = model.act(obs, mask, deterministic=False)
                if upd % 2 == 0:
                    det_acts, det_lp, _ = model.act(obs[:128], mask[:128], deterministic=True)
                    acts[:128] = det_acts
                    logp[:128] = det_lp

                b_act[t].copy_(acts)
                b_logp[t].copy_(logp.float())
                b_val[t].copy_(val.float())

                acts_i32 = acts.to(torch.int32).contiguous()
                obs, mask, rew, done_b, n_ff, min_ex = env.step(
                    acts_i32, action_repeat=args.action_repeat, full_prob=args.full_prob
                )
                b_rew[t].copy_(rew)
                b_done[t].copy_(done_b.float())
                full_finishes += n_ff
                if min_ex is not None and (best_batch_ms is None or min_ex < best_batch_ms):
                    best_batch_ms = min_ex

            _, next_val = model(obs, mask)
            next_val = next_val.float()
            # Note: for envs where b_done[T-1] == 1, terminal value is 0 (masked by nonterm=0 below)
            adv = torch.zeros_like(b_rew)
            last_gae = torch.zeros(N, dtype=torch.float32, device=device)
            for t in reversed(range(T)):
                nonterm = 1.0 - b_done[t]
                nv = next_val if t == T - 1 else b_val[t + 1]
                delta = b_rew[t] + gamma * nv * nonterm - b_val[t]
                last_gae = delta + gamma * gae_lambda * nonterm * last_gae
                adv[t] = last_gae
            ret = adv + b_val

        total_env_ticks += T * N * args.action_repeat
        f_obs = b_obs.reshape(-1, OBS_DIM)
        f_mask = b_mask.reshape(-1, MASK_DIM)
        f_act = b_act.reshape(-1, 4)
        f_logp = b_logp.reshape(-1)
        f_adv = adv.reshape(-1)
        f_ret = ret.reshape(-1)
        f_adv = (f_adv - f_adv.mean()) / (f_adv.std() + 1e-8)

        batch_sz = T * N
        mb_sz = min(32768, batch_sz // 4)
        anchor_w = args.bc_anchor * max(0.05, 1.0 - (upd / max(1, args.updates)))

        pi_l_acc, vf_l_acc, ent_acc, n_mb = 0.0, 0.0, 0.0, 0
        is_vf_warm = (upd <= vf_warmup_updates and args.bc_epochs > 0)
        for _ in range(3):
            perm = torch.randperm(batch_sz, device=device)
            for start in range(0, batch_sz, mb_sz):
                mb = perm[start:start + mb_sz]
                with torch.amp.autocast("cuda", dtype=torch.bfloat16):
                    new_lp, ent, new_v = model.evaluate_actions(f_obs[mb], f_mask[mb], f_act[mb])
                    v_loss = 0.5 * F.smooth_l1_loss(new_v.float(), f_ret[mb])
                    if is_vf_warm:
                        loss = v_loss
                        pg_val = 0.0
                    else:
                        ratio = (new_lp.float() - f_logp[mb]).clamp(-10.0, 10.0).exp()
                        ma = f_adv[mb]
                        pg1 = -ma * ratio
                        pg2 = -ma * torch.clamp(ratio, 0.85, 1.15)
                        pg_loss = torch.max(pg1, pg2).mean()
                        ent_loss = ent.float().mean()
                        loss = pg_loss + 0.5 * v_loss - args.ent_coef * ent_loss
                        if anchor_w > 0.0:
                            d_idx = torch.randint(0, d_obs.shape[0], (2048,), device=device)
                            loss = loss + anchor_w * bc_loss_fn(model, d_obs[d_idx], d_mask[d_idx], d_act[d_idx])
                        pg_val = float(pg_loss.item())

                if is_vf_warm:
                    vf_only_opt.zero_grad(set_to_none=True)
                    loss.backward()
                    vf_only_opt.step()
                else:
                    opt.zero_grad(set_to_none=True)
                    loss.backward()
                    nn.utils.clip_grad_norm_(model.parameters(), 0.5)
                    opt.step()

                pi_l_acc += pg_val
                vf_l_acc += float(v_loss.item())
                ent_acc += float(ent.float().mean().item())
                n_mb += 1

        if upd % 5 == 0 or best_batch_ms is not None:
            dt = time.time() - u_t0
            tps = (T * N * args.action_repeat) / max(1e-3, dt)
            b_str = f"{best_batch_ms:.2f}ms" if best_batch_ms is not None else "---"
            print(
                f"[GPU {args.gpu} PPO {upd:4d}/{args.updates}] "
                f"ticks={total_env_ticks/1e6:6.1f}M ({tps/1e6:4.2f}M/s) | "
                f"rew={b_rew.mean().item():+.4f} fullFin={full_finishes:3d} batchBest={b_str} "
                f"globalBest={env.best_ms:.3f}ms | ent={ent_acc/max(1,n_mb):.2f}",
                flush=True,
            )


if __name__ == "__main__":
    main()
