/**
 * 10-Core Surgical Sector Graft & Exact-State Rejoin Worker for pure stock-1636 Light Knight Xun.
 *
 * Official unmodified KartSim physics (createWr1636Session({ vehicleId: 1636, dualBoostAuto: false })).
 * Supports:
 *  - `evalRejoinBatch`: Evaluate candidate segments on [startCkpt -> sJoin] scored by exact time + tight rejoin to C@sJoin.
 *  - `evolveRejoin`: 10-core macro+micro ES optimizing [startCkpt -> sJoin] for fast arrival + exact state rejoin.
 *  - `evalFullTail`: Splice candidate segments onto C's tail [tJoin..Finish] (trying timing offsets & micro-nudges)
 *    and simulate ALL THE WAY TO THE REAL FINISH LINE (7,543.081m)!
 *  - `evolveDirectFinish`: 10-core direct exactFinishMs optimization (mutating a target window [mutA..mutB] while
 *    rolling out all the way to the finish line — ZERO surrogate error, ZERO horizon cheating!).
 */
import { parentPort, workerData } from 'node:worker_threads';
import { DrivingAction } from '../../../KartSim/client/src/input/driving-input.ts';
import { createWr1636Session, WR1636_VEHICLE_ID } from './wr1636-runtime.mjs';

const VEHICLE_ID = workerData?.vehicleId ?? WR1636_VEHICLE_ID;

let session = null;
async function ensureSession() {
  if (!session) {
    session = await createWr1636Session({
      vehicleId: VEHICLE_ID,
      laps: 2,
      startOffset: 0,
      recordReplay: false,
      recordEdges: false,
    });
  }
  return session;
}

function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function cloneSeg(seg) {
  return seg.map(ev => ev.map(x => ({ action: x.action, down: x.down })));
}

function wrapAngleDiff(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return Math.abs(d);
}

function findActiveInRange(seg, lo, hi) {
  const out = [];
  const a = Math.max(1, lo);
  const b = Math.min(seg.length - 2, hi);
  for (let i = a; i <= b; i++) {
    if (seg[i].length) out.push(i);
  }
  return out;
}

function findDriftIntervals(seg, lo, hi) {
  const out = [];
  let open = -1;
  const a = Math.max(1, lo);
  const b = Math.min(seg.length - 2, hi);
  for (let t = a; t <= b; t++) {
    for (const e of seg[t]) {
      if (e.action === DrivingAction.Drift) {
        if (e.down && open < 0) open = t;
        else if (!e.down && open >= 0) {
          out.push([open, t]);
          open = -1;
        }
      }
    }
  }
  return out;
}

function evalRejoin(s, startCkpt, seg, target, maxExtra = 64) {
  s.restoreCheckpoint(startCkpt);
  const cr0 = startCkpt.hardCrashes;
  const ar0 = startCkpt.autoResets ?? 0;
  let prevP = s.courseProgress();
  let maxSafeDist = prevP;
  const maxK = seg.length + maxExtra;

  for (let k = 0; k < maxK; k++) {
    const r = s.stepEdges(k < seg.length ? seg[k] : []);
    if (r.hardCrashes > cr0 || s.summary().autoResets > ar0) {
      return {
        reached: false,
        scoreMs: 10000 + Math.max(0, target.s - maxSafeDist) * 30,
        maxSafeDist,
        usedTicks: k + 1,
      };
    }
    const p = s.courseProgress();
    if (p > maxSafeDist) maxSafeDist = p;
    if (p >= target.s) {
      const frac = (target.s - prevP) / Math.max(1e-5, p - prevP);
      const reachTicks = k + Math.max(0, Math.min(1, frac));
      const b = s.vehicle.body;
      const vel = b.linearVelocity;
      const vst = s.vehicle.state;
      const spdKmh = Math.hypot(vel.x, vel.z) * 3.6;
      const exPct = s.vehicle.timeAttackTachometerGauges().instantRatio * 100;
      const sl = vst.nitro;
      const gauge = vst.boostGauge;
      const st = s.vehicle.audioState();
      const posErr = Math.hypot(b.position.x - target.x, b.position.z - target.z);
      const hdgErr = wrapAngleDiff(vst.heading, target.heading);
      const velAngErr = wrapAngleDiff(Math.atan2(vel.x, vel.z), target.velHeading);
      const spdErr = Math.abs(spdKmh - target.spdKmh);
      const boostTimeErr = Math.abs((vst.boostTime ?? 0) - (target.boostTime ?? 0));
      const yawErr = Math.abs((vst.yawRate ?? 0) - (target.yawRate ?? 0));
      const slipErr = Math.abs((vst.slipAngle ?? 0) - (target.slipAngle ?? 0));
      const cumDeltaMs = (reachTicks - target.refTicks) * 8;

      // Resource check (allow spending surplus nitro if target.allowNitroSpend is true!)
      let resPen = 0;
      const minSl = target.minSl ?? target.sl;
      if (sl < minSl) resPen += (minSl - sl) * 35;
      if (minSl === target.sl && Math.abs(gauge - (target.gauge ?? gauge)) > 0.02) {
        resPen += Math.abs(gauge - target.gauge) * 60;
      }
      const exDef = (target.minExPct ?? (target.exPct - 3)) - exPct;
      if (exDef > 0) resPen += exDef * 1.6;
      if (target.st > 0 && st === 0) resPen += 30;
      if (target.st !== st) resPen += 12;

      // Full 12-DOF exact-state rejoin score (matches pos, hdg, vel, spd, boostTime, yawRate, slipAngle!)
      const wPos = target.wPos ?? 35;
      const wHdg = target.wHdg ?? 120;
      const wSpd = target.wSpd ?? 1.8;
      const wBt = target.wBt ?? 120; // 0.05s boostTime diff = 6ms penalty (prevents downstream dual-boost desync!)
      const scoreMs = cumDeltaMs + posErr * wPos + hdgErr * wHdg + velAngErr * (wHdg * 0.8) + spdErr * wSpd
        + boostTimeErr * wBt + yawErr * 45 + slipErr * 45 + resPen;
      return {
        reached: true,
        scoreMs,
        cumDeltaMs,
        posErr,
        hdgErr,
        boostTimeErr,
        spdKmh,
        spdDiff: spdKmh - target.spdKmh,
        exPct,
        sl,
        gauge,
        st,
        usedTicks: k + 1,
        accState: {
          leftHeld: !!s.acc.leftHeld,
          rightHeld: !!s.acc.rightHeld,
          rawSteer: s.acc.rawSteer,
          rawDriftHeld: !!s.acc.rawDriftHeld,
          forwardSource: s.acc.forwardSource,
        },
        pos: { x: b.position.x, z: b.position.z },
        ckptAtJoin: s.captureCheckpoint(),
        seg: seg.slice(0, k + 1),
      };
    }
    prevP = p;
  }

  return {
    reached: false,
    scoreMs: 10000 + Math.max(0, target.s - maxSafeDist) * 30,
    maxSafeDist,
    usedTicks: seg.length,
  };
}

function evalFullRaceFromCkpt(s, startCkpt, seg, trackLen2) {
  s.restoreCheckpoint(startCkpt);
  const cr0 = startCkpt.hardCrashes;
  const ar0 = startCkpt.autoResets ?? 0;
  let prevP = s.courseProgress();
  let maxSafeDist = prevP;

  for (let k = 0; k < seg.length + 60; k++) {
    const r = s.stepEdges(k < seg.length ? seg[k] : []);
    if (r.hardCrashes > cr0 || s.summary().autoResets > ar0) {
      return {
        finished: false,
        scoreMs: 200000 + Math.max(0, trackLen2 - maxSafeDist) * 20,
        crashTick: k,
        crashS: maxSafeDist,
        maxSafeDist,
      };
    }
    const p = s.courseProgress();
    if (p > maxSafeDist) maxSafeDist = p;
    if (r.finished) {
      const exactMs = r.elapsedMs - ((p - trackLen2) / Math.max(0.01, p - prevP)) * 8;
      return {
        finished: true,
        scoreMs: exactMs,
        exactMs,
        finishMs: r.elapsedMs,
        usedTicks: k + 1,
        seg: seg.slice(0, k + 1),
      };
    }
    prevP = p;
  }
  return {
    finished: false,
    scoreMs: 200000 + Math.max(0, trackLen2 - maxSafeDist) * 20,
    crashTick: seg.length,
    crashS: maxSafeDist,
    maxSafeDist,
  };
}

function mutateWindow(baseSeg, activeIdxsAll, driftsAll, mutLo, mutHi, rng, macroProb = 0.35, intensity = 1) {
  const out = cloneSeg(baseSeg);
  const len = out.length;
  const lo = Math.max(1, mutLo);
  const hi = Math.min(len - 2, mutHi);
  if (hi <= lo + 6) return null;
  const activeIdxs = activeIdxsAll.filter(t => t >= lo && t <= hi);
  const drifts = driftsAll.filter(([d0, d1]) => d0 >= lo && d1 <= hi);

  const desc = [];
  const doMacro = rng() < macroProb;

  if (doMacro) {
    const r = rng();
    if (r < 0.25 && drifts.length) {
      const [d0, d1] = drifts[Math.floor(rng() * drifts.length)];
      const spanA = Math.max(lo, d0 - 3), spanB = Math.min(hi, d1 + 4);
      const sh = (rng() < 0.5 ? -1 : 1) * (4 + Math.floor(rng() * 18));
      if (spanA + sh >= lo && spanB + sh <= hi) {
        const copy = out.slice(spanA, spanB + 1);
        for (let k = spanA; k <= spanB; k++) out[k] = [];
        for (let k = spanA; k <= spanB; k++) out[k + sh] = out[k + sh].concat(copy[k - spanA]);
        desc.push(`M-drSh(${d0}..${d1},${sh > 0 ? '+' : ''}${sh})`);
      }
    } else if (r < 0.45 && drifts.length) {
      const [d0, d1] = drifts[Math.floor(rng() * drifts.length)];
      const i0 = out[d0].findIndex(x => x.action === DrivingAction.Drift && x.down);
      const i1 = out[d1].findIndex(x => x.action === DrivingAction.Drift && !x.down);
      if (i0 >= 0 && i1 >= 0) {
        out[d0].splice(i0, 1);
        out[d1].splice(i1, 1);
        desc.push(`M-gripDel(${d0}..${d1})`);
      }
    } else if (r < 0.68 && drifts.length) {
      const [d0, d1] = drifts[Math.floor(rng() * drifts.length)];
      const delta = (rng() < 0.5 ? -1 : 1) * (3 + Math.floor(rng() * 14));
      const nd1 = d1 + delta;
      if (nd1 > d0 + 2 && nd1 <= hi) {
        const i1 = out[d1].findIndex(x => x.action === DrivingAction.Drift && !x.down);
        if (i1 >= 0) {
          out[d1].splice(i1, 1);
          out[nd1].push({ action: DrivingAction.Drift, down: false });
          desc.push(`M-drLen(${d0}..${d1}->${nd1})`);
        }
      }
    } else if (r < 0.85) {
      // Steering arc insert/nudge inside [lo..hi]
      const t = lo + Math.floor(rng() * Math.max(1, hi - lo - 18));
      const dur = 4 + Math.floor(rng() * 14);
      const dir = rng() < 0.5 ? DrivingAction.SteerLeft : DrivingAction.SteerRight;
      out[t].push({ action: dir, down: true });
      out[Math.min(hi, t + dur)].push({ action: dir, down: false });
      desc.push(`M-arc(${t}+${dur},a${dir})`);
    } else {
      // Shift EX or Boost pulse by ±4..30 ticks
      const sp = activeIdxs.filter(t => out[t].some(e => e.action === 5 || e.action === 8));
      if (sp.length) {
        const t = sp[Math.floor(rng() * sp.length)];
        const act = out[t].some(e => e.action === 8) ? 8 : 5;
        const d = (rng() < 0.5 ? -1 : 1) * (4 + Math.floor(rng() * (act === 8 ? 30 : 14)));
        const nt = t + d;
        if (nt >= lo && nt <= hi) {
          const moved = out[t].filter(x => x.action === act);
          out[t] = out[t].filter(x => x.action !== act);
          out[nt] = out[nt].concat(moved);
          desc.push(`M-${act === 8 ? 'ex' : 'bst'}Sh(${t}${d > 0 ? '+' : ''}${d})`);
        }
      }
    }
  }

  const pool = activeIdxs.length ? activeIdxs : [Math.floor((lo + hi) / 2)];
  const nOps = doMacro ? (rng() < 0.5 ? 1 : 2) : (rng() < 0.4 ? 1 : rng() < 0.78 ? 2 : Math.min(4, 1 + intensity));
  const anchor = pool[Math.floor(rng() * pool.length)];
  const fLo = Math.max(lo, anchor - 80), fHi = Math.min(hi, anchor + 80);
  const locPool = activeIdxs.filter(t => t >= fLo && t <= fHi);
  const usePool = locPool.length ? locPool : pool;

  for (let op = 0; op < nOps; op++) {
    const roll = rng();
    if (roll < 0.22 && usePool.length >= 2) {
      // Heading-balanced steering dipole: nudge two nearby steering edges in opposite directions so downstream heading cancels!
      const tA = usePool[Math.floor(rng() * usePool.length)];
      const near = usePool.filter(t => t > tA && t <= Math.min(hi, tA + 90) && out[t]?.length);
      if (out[tA]?.length && near.length) {
        const tB = near[Math.floor(rng() * near.length)];
        const eA = out[tA][Math.floor(rng() * out[tA].length)];
        const eB = out[tB][Math.floor(rng() * out[tB].length)];
        const d = (rng() < 0.5 ? -1 : 1) * (rng() < 0.7 ? 1 : 2);
        const ntA = tA + d, ntB = tB - d;
        if (eA && eB && ntA >= lo && ntA <= hi && ntB >= lo && ntB <= hi && ntA !== ntB) {
          out[tA] = out[tA].filter(x => x !== eA);
          out[ntA] = out[ntA].concat([eA]);
          out[tB] = out[tB].filter(x => x !== eB);
          out[ntB] = out[ntB].concat([eB]);
          desc.push(`dip(${tA}${d > 0 ? '+' : ''}${d}/${tB}${-d > 0 ? '+' : ''}${-d})`);
          continue;
        }
      }
    }
    if (roll < 0.45 && usePool.length) {
      const t = usePool[Math.floor(rng() * usePool.length)];
      const evs = out[t];
      if (!evs || !evs.length) continue;
      const eIdx = Math.floor(rng() * evs.length);
      const ev = evs[eIdx];
      const maxD = rng() < 0.65 ? 2 : 5;
      let d = Math.floor(rng() * (2 * maxD + 1)) - maxD;
      if (d === 0) d = rng() < 0.5 ? -1 : 1;
      const nt = t + d;
      if (nt < lo || nt > hi) continue;
      const isPulse = (ev.action === 2 || ev.action === 5 || ev.action === 8) && evs.some(x => x.action === ev.action && x.down !== ev.down);
      if (isPulse) {
        const moved = evs.filter(x => x.action === ev.action);
        out[t] = evs.filter(x => x.action !== ev.action);
        out[nt] = out[nt].concat(moved);
      } else {
        out[t] = evs.filter((_, i) => i !== eIdx);
        out[nt] = out[nt].concat([ev]);
      }
      desc.push(`sh(${t}${d > 0 ? '+' : ''}${d},a${ev.action})`);
    } else if (roll < 0.70 && usePool.length) {
      const t1 = usePool[Math.floor(rng() * usePool.length)];
      const downs = (out[t1] || []).filter(e => (e.action === 0 || e.action === 1 || e.action === 4) && e.down);
      if (!downs.length) continue;
      const ev1 = downs[Math.floor(rng() * downs.length)];
      let t2 = -1;
      for (let k = t1 + 1; k < Math.min(hi, t1 + 110); k++) {
        if (out[k].some(x => x.action === ev1.action && !x.down)) { t2 = k; break; }
      }
      if (t2 < 0) continue;
      const d1 = Math.floor(rng() * 7) - 3;
      const d2 = rng() < 0.5 ? d1 : (Math.floor(rng() * 7) - 3);
      if (d1 === 0 && d2 === 0) continue;
      const nt1 = t1 + d1, nt2 = t2 + d2;
      if (nt1 < lo || nt2 > hi || nt1 >= nt2) continue;
      const i1 = out[t1].findIndex(x => x.action === ev1.action && x.down);
      const i2 = out[t2].findIndex(x => x.action === ev1.action && !x.down);
      if (i1 >= 0) out[t1].splice(i1, 1);
      if (i2 >= 0) out[t2].splice(i2, 1);
      out[nt1].push({ action: ev1.action, down: true });
      out[nt2].push({ action: ev1.action, down: false });
      desc.push(`pr(${t1}/${t2},${d1}/${d2})`);
    } else if (roll < 0.85) {
      const t = Math.max(lo, Math.min(hi - 6, fLo + Math.floor(rng() * Math.max(1, fHi - fLo))));
      const kind = rng();
      if (kind < 0.25) {
        out[t].push({ action: DrivingAction.Forward, down: false }, { action: DrivingAction.Forward, down: true });
        desc.push(`wtap(${t})`);
      } else {
        const dur = 1 + Math.floor(rng() * 5);
        const act = kind < 0.45 ? DrivingAction.Drift : (kind < 0.72 ? DrivingAction.SteerLeft : DrivingAction.SteerRight);
        out[t].push({ action: act, down: true });
        out[Math.min(hi, t + dur)].push({ action: act, down: false });
        desc.push(`tap(${t}+${dur},a${act})`);
      }
    } else {
      const warpT = Math.max(lo, Math.min(hi - 4, fLo + Math.floor(rng() * Math.max(1, fHi - fLo))));
      if (rng() < 0.6) {
        if (warpT + 1 >= hi) continue;
        if (out[warpT + 1].length) out[warpT] = out[warpT].concat(out[warpT + 1]);
        out.splice(warpT + 1, 1);
        out.splice(hi, 0, []);
        desc.push(`w(-1@${warpT})`);
      } else {
        out.splice(warpT, 0, []);
        out.splice(hi + 1, 1);
        desc.push(`w(+1@${warpT})`);
      }
    }
  }
  return desc.length ? { seg: out, desc: desc.join(',') } : null;
}

if (parentPort) {
  let state = null;

  parentPort.on('message', async msg => {
    try {
      const s = await ensureSession();
      const trackLen2 = s.track.length * 2;

      if (msg.type === 'evalRejoinBatch') {
        const { reqId, startCkpt, target, items } = msg;
        const results = items.map(it => ({ ...evalRejoin(s, startCkpt, it.seg, target), desc: it.desc }));
        parentPort.postMessage({ reqId, ok: true, results });
        return;
      }

      if (msg.type === 'evalFullBatch') {
        const { reqId, startCkpt, items } = msg;
        const results = items.map(it => ({ ...evalFullRaceFromCkpt(s, startCkpt, it.seg, trackLen2), desc: it.desc, candIdx: it.candIdx }));
        parentPort.postMessage({ reqId, ok: true, results });
        return;
      }

      if (msg.type === 'setTask') {
        state = {
          mode: msg.mode, // 'rejoin' or 'finish'
          startCkpt: msg.startCkpt,
          target: msg.target,
          mutLo: msg.mutLo,
          mutHi: msg.mutHi,
          parents: msg.parents.map(p => ({
            ...p,
            activeIdxs: findActiveInRange(p.seg, msg.mutLo, Math.min(p.seg.length - 2, msg.mutHi)),
            drifts: findDriftIntervals(p.seg, msg.mutLo, Math.min(p.seg.length - 2, msg.mutHi)),
          })),
        };
        parentPort.postMessage({ reqId: msg.reqId, ok: true });
        return;
      }

      if (msg.type === 'evolveBatch') {
        const { reqId, count, seed, bestScoreMs, macroProb = 0.35, intensity = 1, marginMs = 20 } = msg;
        const rng = makeRng(seed);
        const { mode, startCkpt, target, mutLo, mutHi, parents } = state;
        const kept = [];
        let evals = 0, clean = 0;

        for (let i = 0; i < count; i++) {
          evals++;
          const pIdx = (parents.length <= 1 || rng() < 0.55) ? Math.floor(rng() * Math.min(3, parents.length)) : Math.floor(rng() * parents.length);
          const par = parents[pIdx];
          let localLo = mutLo;
          let localHi = Math.min(par.seg.length - 2, mutHi);
          // Focus 80% of mutations right before the crash tick when climbing out of a crash!
          const crashT = mode === 'rejoin'
            ? (!par.reached && par.usedTicks ? par.usedTicks : -1)
            : (!par.finished && par.crashTick ? par.crashTick : -1);
          if (crashT > mutLo + 20 && rng() < 0.80) {
            localLo = Math.max(mutLo, crashT - 150);
            localHi = Math.min(localHi, crashT + 4);
          }
          let mut = null;
          if (parents.length >= 2 && rng() < 0.16 && crashT < 0) {
            const other = parents[Math.floor(rng() * parents.length)];
            const minL = Math.min(par.seg.length, other.seg.length, localHi);
            if (minL > localLo + 30) {
              const cut = localLo + 10 + Math.floor(rng() * (minL - localLo - 20));
              mut = { seg: cloneSeg(par.seg.slice(0, cut)).concat(cloneSeg(other.seg.slice(cut))), desc: `xover(@${cut})` };
            }
          }
          if (!mut) mut = mutateWindow(par.seg, par.activeIdxs, par.drifts, localLo, localHi, rng, macroProb, intensity);
          if (!mut) continue;

          if (mode === 'rejoin') {
            const ev = evalRejoin(s, startCkpt, mut.seg, target);
            if (ev.reached) {
              clean++;
              if (ev.scoreMs < bestScoreMs + marginMs) kept.push({ ...ev, desc: mut.desc });
            } else if (bestScoreMs > 5000 && ev.scoreMs < bestScoreMs + 1200) {
              kept.push({ ...ev, seg: mut.seg, desc: `surv(${ev.maxSafeDist.toFixed(0)}m):${mut.desc}` });
            }
          } else {
            const ev = evalFullRaceFromCkpt(s, startCkpt, mut.seg, trackLen2);
            if (ev.finished) {
              clean++;
              if (ev.scoreMs < bestScoreMs + marginMs) kept.push({ ...ev, desc: mut.desc });
            } else if (bestScoreMs > 150000 && ev.scoreMs < bestScoreMs + 1500) {
              kept.push({ ...ev, seg: mut.seg, desc: `surv(${ev.crashS.toFixed(0)}m):${mut.desc}` });
            }
          }
        }
        kept.sort((a, b) => a.scoreMs - b.scoreMs);
        parentPort.postMessage({ reqId, ok: true, evals, clean, kept: kept.slice(0, 8) });
        return;
      }
    } catch (err) {
      parentPort.postMessage({ reqId: msg.reqId, ok: false, error: err.stack || err.message });
    }
  });
}
