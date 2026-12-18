/**
 * cuda_teleport1636.cu — Universal Multi-Thread + CUDA Sector Teleporter
 *
 * Phase 1: Locks base[baseEnter .. bridgeEnd) onto donor[donorEnter]'s exact 12D state
 *          (ignoring EX gauge so base keeps its higher EX!) with B=16,384/gen on RTX 4090.
 * Phase 2: Splices donor[donorEnter .. donorExit) verbatim (with reconcileEdges), verifies
 *          zero-crash traversal through the donor's faster sector, then splices base[baseExit .. end)
 *          and saves the ready-to-close seed .bin for cuda_chainlock1636_fast2!
 *
 * Build:
 *   nvcc -std=c++20 -O3 -arch=sm_89 --fmad=false -ftz=false -prec-div=true -prec-sqrt=true \
 *     -I. experiments/highway/native/cuda/cuda_teleport1636.cu -o cuda_teleport1636 -lpthread
 */
#include "experiments/highway/native/loader.hpp"
#include "experiments/highway/native/cuda/sim1636_cuda.cuh"
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <thread>
#include <vector>

using namespace sim1636;
using TickVec = std::vector<std::vector<EdgeEvent>>;

#define CUDA_CHECK(call) do { \
  cudaError_t err = (call); \
  if (err != cudaSuccess) { \
    fprintf(stderr, "CUDA error at %s:%d: %s\n", __FILE__, __LINE__, cudaGetErrorString(err)); \
    exit(1); \
  } \
} while (0)

using TrackHeader = sim1636_cuda::TrackHeader;
using AccSnapGPU  = sim1636_cuda::AccSnapGPU;
using EvoParams   = sim1636_cuda::EvoParams;
using EvoCandDesc = sim1636_cuda::EvoCandDesc;
using EvoOut      = sim1636_cuda::EvoOut;

struct Rng {
  uint64_t x = 0x123456789abcdef1ULL;
  inline uint64_t next() { x ^= x << 13; x ^= x >> 7; x ^= x << 17; return x; }
  inline int ri(int a, int b) { return a + (int)(next() % (uint64_t)(b - a + 1)); }
};

static void saveBin(const std::string& bp, const TickVec& ticks) {
  int32_t n = (int32_t)ticks.size(), tot = 0;
  std::vector<int32_t> off(n), cnt(n);
  std::vector<EdgeEvent> ev;
  for (int i = 0; i < n; ++i) { off[i] = tot; cnt[i] = (int32_t)ticks[i].size(); tot += cnt[i]; ev.insert(ev.end(), ticks[i].begin(), ticks[i].end()); }
  FILE* bf = std::fopen(bp.c_str(), "wb");
  if (!bf) return;
  int32_t h[2] = { n, tot };
  std::fwrite(h, 4, 2, bf); std::fwrite(off.data(), 4, n, bf); std::fwrite(cnt.data(), 4, n, bf);
  if (tot > 0) std::fwrite(ev.data(), 2, tot, bf);
  std::fclose(bf);
}

static TickVec loadBin(const std::string& bp) {
  TickStream ts;
  if (!ts.load(bp.c_str())) { fprintf(stderr, "Failed to load %s\n", bp.c_str()); exit(1); }
  TickVec out(ts.nTicks);
  for (int t = 0; t < ts.nTicks; ++t) out[t].assign(ts.ev.data() + ts.off[t], ts.ev.data() + ts.off[t] + ts.cnt[t]);
  return out;
}

static std::vector<EdgeEvent> reconcileEdges(const KartState& s, const KartState& tgt) {
  std::vector<EdgeEvent> rec;
  if (s.rawDriftHeld && !tgt.rawDriftHeld) rec.push_back({4, 0});
  else if (!s.rawDriftHeld && tgt.rawDriftHeld) rec.push_back({4, 1});
  if (s.forwardSource > 0 && tgt.forwardSource == 0) rec.push_back({2, 0});
  else if (s.forwardSource == 0 && tgt.forwardSource > 0) rec.push_back({2, 1});
  if (s.leftHeld && !tgt.leftHeld) rec.push_back({0, 0});
  if (s.rightHeld && !tgt.rightHeld) rec.push_back({1, 0});
  if (tgt.leftHeld && tgt.rightHeld) {
    if (tgt.rawSteer > 0) { if (!s.rightHeld) rec.push_back({1, 1}); rec.push_back({0, 1}); }
    else { if (!s.leftHeld) rec.push_back({0, 1}); rec.push_back({1, 1}); }
  } else {
    if (!s.leftHeld && tgt.leftHeld) rec.push_back({0, 1});
    if (!s.rightHeld && tgt.rightHeld) rec.push_back({1, 1});
  }
  return rec;
}

int main(int argc, char** argv) {
  std::string basePath = "experiments/highway/native/metal_v5_ticks.bin";
  std::string donorPath = "experiments/highway/native/wr04_ticks.bin";
  std::string outBin = "/workspace/teleported.bin";
  int baseEnter = 9520, bridgeEnd = 9754, donorEnter = 9798, donorExit = 10448, baseExit = 10406;
  int B = 16384, gens = 220;
  bool relaxRem = false;

  for (int i = 1; i < argc; ++i) {
    std::string a = argv[i];
    if (a == "--base" && i + 1 < argc) basePath = argv[++i];
    else if (a == "--donor" && i + 1 < argc) donorPath = argv[++i];
    else if (a == "--out" && i + 1 < argc) outBin = argv[++i];
    else if (a == "--base-enter" && i + 1 < argc) baseEnter = std::atoi(argv[++i]);
    else if (a == "--bridge-end" && i + 1 < argc) bridgeEnd = std::atoi(argv[++i]);
    else if (a == "--donor-enter" && i + 1 < argc) donorEnter = std::atoi(argv[++i]);
    else if (a == "--donor-exit" && i + 1 < argc) donorExit = std::atoi(argv[++i]);
    else if (a == "--base-exit" && i + 1 < argc) baseExit = std::atoi(argv[++i]);
    else if (a == "--B" && i + 1 < argc) B = std::atoi(argv[++i]);
    else if (a == "--gens" && i + 1 < argc) gens = std::atoi(argv[++i]);
    else if (a == "--relax-rem") relaxRem = true;
  }

  Sim1636 sim; KartState initS{}; std::vector<RefCheck> ch;
  sim.track.loadGeoBin("experiments/highway/native/village_R01_geo.bin");
  loadSceneMeta("experiments/highway/native/scene_meta.bin", sim, initS, ch);
  const float L2 = sim.track.trackLength * 2.f;

  TickVec base = loadBin(basePath);
  TickVec donor = loadBin(donorPath);

  KartState sStart = initS;
  for (int t = 0; t < baseEnter; ++t) sim.stepTick(sStart, base[t].data(), (int)base[t].size());
  KartState sBaseExit = sStart;
  for (int t = baseEnter; t < baseExit; ++t) sim.stepTick(sBaseExit, base[t].data(), (int)base[t].size());

  KartState sDonorEnter = initS;
  for (int t = 0; t < donorEnter; ++t) sim.stepTick(sDonorEnter, donor[t].data(), (int)donor[t].size());
  KartState sDonorExit = sDonorEnter;
  for (int t = donorEnter; t < donorExit; ++t) sim.stepTick(sDonorExit, donor[t].data(), (int)donor[t].size());

  int tgtSl = (sDonorEnter.speedSlots[0] == 6) + (sDonorEnter.speedSlots[1] == 6);
  int wLen = bridgeEnd - baseEnter;
  printf("=== CUDA TELEPORTER: base[%d..%d) (%d ticks) -> donor[%d] (p=%.2fm dr=%d st=%d rem=%d sl=%d) ===\n",
         baseEnter, bridgeEnd, wLen, donorEnter, sDonorEnter.progress, (int)sDonorEnter.drifting,
         sDonorEnter.physicsState, sDonorEnter.stateRemainingMs, tgtSl);
  printf("    Then splice donor[%d..%d) (%d ticks) -> baseExit[%d] (totalTicks_to_exit: %d vs base %d -> Δ=%+d ticks!)\n",
         donorEnter, donorExit, donorExit - donorEnter, baseExit,
         bridgeEnd + (donorExit - donorEnter), baseExit, (bridgeEnd + (donorExit - donorEnter)) - baseExit);

  TrackHeader th{ (int32_t)sim.track.tris.size(), sim.track.minCX, sim.track.minCY, sim.track.gridW, sim.track.gridH, (int32_t)sim.track.route.size(), sim.track.trackLength, 0.f };
  sim1636_cuda::Tuning1636 tun{}; std::memcpy(&tun, &sim.tun, sizeof(tun));
  auto up = [&](const void* src, size_t bytes) {
    void* p = nullptr;
    CUDA_CHECK(cudaMalloc(&p, std::max<size_t>(bytes, 16)));
    if (bytes > 0) CUDA_CHECK(cudaMemcpy(p, src, bytes, cudaMemcpyHostToDevice));
    return p;
  };
  auto* dTris = (sim1636_cuda::Triangle*)up(sim.track.tris.data(), sim.track.tris.size() * sizeof(Triangle));
  auto* dCO   = (int32_t*)up(sim.track.cellOffsets.data(), sim.track.cellOffsets.size() * 4);
  auto* dCC   = (int32_t*)up(sim.track.cellCounts.data(), sim.track.cellCounts.size() * 4);
  auto* dFT   = (int32_t*)up(sim.track.flatTris.data(), sim.track.flatTris.size() * 4);
  auto* dRt   = (sim1636_cuda::RoutePt*)up(sim.track.route.data(), sim.track.route.size() * sizeof(RoutePt));
  int32_t dummy0 = 0; EdgeEvent dummyE{0,0}; AccSnapGPU dummyA{};
  auto* dSOff = (int32_t*)up(&dummy0, 4);
  auto* dSCnt = (int32_t*)up(&dummy0, 4);
  auto* dSEv  = (sim1636_cuda::EdgeEvent*)up(&dummyE, 2);
  auto* dSAcc = (AccSnapGPU*)up(&dummyA, sizeof(AccSnapGPU));

  auto evalBatch = [&](const std::vector<TickVec>& batch) {
    int cnt = (int)batch.size();
    std::vector<EvoCandDesc> descs(cnt);
    std::vector<int32_t> cOff, cCnt;
    std::vector<EdgeEvent> cEv;
    for (int i = 0; i < cnt; ++i) {
      const auto& w = batch[i];
      int mL = (int)w.size();
      descs[i] = { (int32_t)cOff.size(), mL, (int32_t)cEv.size(), -1 };
      int32_t lo = 0;
      for (int t = 0; t < mL; ++t) {
        cOff.push_back(lo); cCnt.push_back((int32_t)w[t].size());
        lo += (int32_t)w[t].size();
        cEv.insert(cEv.end(), w[t].begin(), w[t].end());
      }
    }
    auto* dD   = (EvoCandDesc*)up(descs.data(), descs.size() * sizeof(EvoCandDesc));
    auto* dCO2 = (int32_t*)up(cOff.data(), cOff.size() * 4);
    auto* dCC2 = (int32_t*)up(cCnt.data(), cCnt.size() * 4);
    auto* dCE  = (sim1636_cuda::EdgeEvent*)up(cEv.data(), cEv.size() * 2);
    EvoOut* dOut = nullptr; CUDA_CHECK(cudaMalloc(&dOut, (size_t)cnt * sizeof(EvoOut)));
    sim1636_cuda::KartState kStart{}; std::memcpy(&kStart, &sStart, sizeof(kStart));
    EvoParams ep{ cnt, baseEnter, wLen, L2, 0, 0, 0, 0 };
    sim1636_cuda::eval_window_batch<<<(cnt + 127) / 128, 128>>>(
      th, tun, dTris, dCO, dCC, dFT, dRt, kStart, dD, dCO2, dCC2, dCE, dSOff, dSCnt, dSEv, dSAcc, 1, ep, dOut);
    std::vector<EvoOut> res(cnt);
    CUDA_CHECK(cudaMemcpy(res.data(), dOut, (size_t)cnt * sizeof(EvoOut), cudaMemcpyDeviceToHost));
    cudaFree(dD); cudaFree(dCO2); cudaFree(dCC2); cudaFree(dCE); cudaFree(dOut);
    return res;
  };

  TickVec baseW(base.begin() + baseEnter, base.begin() + bridgeEnd);
  std::vector<TickVec> elites = { baseW };
  Rng rng{ 0x9988776655443322ULL };
  auto t0 = std::chrono::steady_clock::now();

  for (int gen = 1; gen <= gens; ++gen) {
    std::vector<TickVec> batch(B);
    int nThr = 16;
    uint64_t rSeed = rng.next();
    std::vector<std::thread> ths;
    for (int ti = 0; ti < nThr; ++ti) {
      int i0 = (B * ti) / nThr, i1 = (B * (ti + 1)) / nThr;
      ths.emplace_back([&, ti, i0, i1]() {
        Rng lr{ rSeed ^ (0x9e3779b97f4a7c15ULL * (uint64_t)(ti + 1)) };
        for (int i = i0; i < i1; ++i) {
          TickVec w = elites[i % elites.size()];
          if (i >= (int)elites.size()) {
            int nM = lr.ri(1, gen < gens / 3 ? 6 : (gen < 2 * gens / 3 ? 3 : 1));
            int mS = gen < gens / 3 ? 6 : (gen < 2 * gens / 3 ? 2 : 1);
            for (int m = 0; m < nM; ++m) {
              int t = lr.ri(2, wLen - 3);
              if (!w[t].empty() && lr.ri(0, 2) > 0) {
                int j = lr.ri(0, (int)w[t].size() - 1); auto ev = w[t][j];
                int nt = std::clamp(t + lr.ri(-mS, mS), 1, wLen - 2);
                if (nt == t) continue;
                if (ev.action == 2 || ev.action == 8) {
                  std::vector<EdgeEvent> moved, stay;
                  for (auto e : w[t]) { if (e.action == ev.action) moved.push_back(e); else stay.push_back(e); }
                  bool hd = false, hu = false;
                  for (auto e : moved) { if (e.down) hd = true; else hu = true; }
                  if (hd && hu) { w[t] = std::move(stay); w[nt].insert(w[nt].end(), moved.begin(), moved.end()); }
                } else {
                  w[t].erase(w[t].begin() + j); w[nt].push_back(ev);
                }
              } else {
                int r = lr.ri(0, 7);
                uint8_t act = (r < 3) ? 0 : (r < 6 ? 1 : 4);
                int dur = lr.ri(1, gen < gens / 2 ? 4 : 1);
                w[t].push_back({act, 1}); w[std::min(wLen - 2, t + dur)].push_back({act, 0});
              }
            }
          }
          batch[i] = std::move(w);
        }
      });
    }
    for (auto& th : ths) th.join();

    auto out = evalBatch(batch);
    std::vector<float> sc(B);
    for (int i = 0; i < B; ++i) {
      const auto& o = out[i];
      if (o.crashTick < 999000) { sc[i] = 1e6f - o.crashProgress; continue; }
      float dx = o.endPos.x - sDonorEnter.pos.x, dyP = o.endPos.y - sDonorEnter.pos.y, dz = o.endPos.z - sDonorEnter.pos.z;
      float dp = std::sqrt(dx*dx + dyP*dyP + dz*dz);
      float fdot = o.endFwd.x*sDonorEnter.forward.x + o.endFwd.y*sDonorEnter.forward.y + o.endFwd.z*sDonorEnter.forward.z;
      float dy = std::acos(std::clamp(fdot, -1.f, 1.f)) * 57.2958f;
      float dvx = o.endVel.x - sDonorEnter.vel.x, dvy = o.endVel.y - sDonorEnter.vel.y, dvz = o.endVel.z - sDonorEnter.vel.z;
      float dv = std::sqrt(dvx*dvx + dvy*dvy + dvz*dvz) * 3.6f;
      float daw = std::fabs(o.endAngVy - sDonorEnter.angVel.y);
      float dg = std::fabs(o.endGauge - sDonorEnter.committedGauge) / 50.f;
      float dsl = (float)std::abs(o.endSl - tgtSl) * 150.f;
      float dst = (o.endPhysState != sDonorEnter.physicsState) ? 150.f : 0.f;
      float ddr = (o.endDr != (int)sDonorEnter.drifting) ? 40.f : 0.f;
      float drem = relaxRem ? 0.f : std::fabs((float)(o.endStateRem - sDonorEnter.stateRemainingMs)) * 25.f;
      float db44 = std::fabs(o.endB44 - sDonorEnter.driftLifecycleB44) * 30.f;
      sc[i] = dp * 150.f + dy * 60.f + dv * 30.f + daw * 220.f + dg + dsl + dst + ddr + drem + db44;
    }
    std::vector<int> ord(B); for (int i = 0; i < B; ++i) ord[i] = i;
    std::nth_element(ord.begin(), ord.begin() + 32, ord.end(), [&](int a, int b) { return sc[a] < sc[b]; });
    std::sort(ord.begin(), ord.begin() + 32, [&](int a, int b) { return sc[a] < sc[b]; });
    elites.clear(); for (int i = 0; i < 32; ++i) elites.push_back(batch[ord[i]]);

    if (gen == 1 || gen % 50 == 0 || gen == gens || (sc[ord[0]] < 2.0f && gen >= 40)) {
      const auto& o = out[ord[0]];
      float dx = o.endPos.x - sDonorEnter.pos.x, dyP = o.endPos.y - sDonorEnter.pos.y, dz = o.endPos.z - sDonorEnter.pos.z;
      float dp = std::sqrt(dx*dx + dyP*dyP + dz*dz);
      float al = dx*sDonorEnter.forward.x + dyP*sDonorEnter.forward.y + dz*sDonorEnter.forward.z;
      float lt = dx*sDonorEnter.right.x + dyP*sDonorEnter.right.y + dz*sDonorEnter.right.z;
      float fdot = o.endFwd.x*sDonorEnter.forward.x + o.endFwd.y*sDonorEnter.forward.y + o.endFwd.z*sDonorEnter.forward.z;
      float dy = std::acos(std::clamp(fdot, -1.f, 1.f)) * 57.2958f;
      float dvx = o.endVel.x - sDonorEnter.vel.x, dvy = o.endVel.y - sDonorEnter.vel.y, dvz = o.endVel.z - sDonorEnter.vel.z;
      float dv = std::sqrt(dvx*dvx + dvy*dvy + dvz*dvz) * 3.6f;
      printf("  [Bridge Gen %3d] sc=%7.2f | dPos=%.4fm (al=%+.3f lt=%+.3f) dYaw=%.3fdeg dVel=%.3fkm/h dAw=%.4f sl=%d(%d) st=%d(%d) rem=%d(%d) ex=%.0f | %.1fs\n",
             gen, sc[ord[0]], dp, al, lt, dy, dv, std::fabs(o.endAngVy - sDonorEnter.angVel.y),
             o.endSl, tgtSl, o.endPhysState, sDonorEnter.physicsState, o.endStateRem, sDonorEnter.stateRemainingMs, o.endEx,
             std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count());
      fflush(stdout);
      if (sc[ord[0]] < 2.0f && gen >= 40) break;
    }
  }

  // Assemble teleported trajectory: base[0..baseEnter) + elites[0] + donor[donorEnter..donorExit) + base[baseExit..end)
  TickVec full(base.begin(), base.begin() + baseEnter);
  full.insert(full.end(), elites[0].begin(), elites[0].end());
  KartState s = sStart;
  for (const auto& tk : elites[0]) sim.stepTick(s, tk.data(), (int)tk.size());
  auto recIn = reconcileEdges(s, sDonorEnter);
  for (int k = donorEnter; k < donorExit; ++k) {
    std::vector<EdgeEvent> ev;
    if (k == donorEnter) ev = recIn;
    ev.insert(ev.end(), donor[k].begin(), donor[k].end());
    sim.stepTick(s, ev.data(), (int)ev.size());
    full.push_back(std::move(ev));
  }
  int newExitTick = (int)full.size();
  float dx = s.pos.x - sBaseExit.pos.x, dyP = s.pos.y - sBaseExit.pos.y, dz = s.pos.z - sBaseExit.pos.z;
  float dp = std::sqrt(dx*dx + dyP*dyP + dz*dz);
  float al = dx*sBaseExit.forward.x + dyP*sBaseExit.forward.y + dz*sBaseExit.forward.z;
  float lt = dx*sBaseExit.right.x + dyP*sBaseExit.right.y + dz*sBaseExit.right.z;
  printf("\n=== TELEPORT TRAVERSAL COMPLETE @ tick=%d (vs baseExit=%d, Δticks=%+d) ===\n",
         newExitTick, baseExit, newExitTick - baseExit);
  printf("    hc=%d | p=%.2fm vs base=%.2fm (al=%+.3fm lt=%+.3fm dPos=%.3fm) | v=%.1f(%.1f) st=%d(%d) rem=%d(%d) sl=%d(%d) ex=%.0f(%.0f)\n",
         s.hardCrashes, s.progress, sBaseExit.progress, al, lt, dp,
         std::sqrt(s.vel.x*s.vel.x+s.vel.y*s.vel.y+s.vel.z*s.vel.z)*3.6f,
         std::sqrt(sBaseExit.vel.x*sBaseExit.vel.x+sBaseExit.vel.y*sBaseExit.vel.y+sBaseExit.vel.z*sBaseExit.vel.z)*3.6f,
         s.physicsState, sBaseExit.physicsState, s.stateRemainingMs, sBaseExit.stateRemainingMs,
         (s.speedSlots[0]==6)+(s.speedSlots[1]==6), (sBaseExit.speedSlots[0]==6)+(sBaseExit.speedSlots[1]==6),
         s.instantGauge, sBaseExit.instantGauge);

  auto recOut = reconcileEdges(s, sBaseExit);
  for (int k = baseExit; k < (int)base.size(); ++k) {
    std::vector<EdgeEvent> ev;
    if (k == baseExit) ev = recOut;
    ev.insert(ev.end(), base[k].begin(), base[k].end());
    full.push_back(std::move(ev));
  }
  saveBin(outBin, full);
  printf("Saved teleported seed -> %s (%zu ticks)\n", outBin.c_str(), full.size());
  return 0;
}
