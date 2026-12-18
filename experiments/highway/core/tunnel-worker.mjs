/**
 * 10-Core Soft-Wall Tunneling + Zero-Integral Dipole Direct-Finish Worker for stock-1636 Light Knight Xun.
 *
 * Key breakthrough over binary-death local ES:
 *  1. NEVER aborts on a light wall graze (hardCrashes <= maxHc); scores by continuous
 *     `softScore = exactFinishMs + hcPenalty * hardCrashes + dropPenalty * sumSpeedDrops`,
 *     allowing search to TUNNEL through 2cm apex-wall barriers (`hc: 0 -> 1 -> 0`) while
 *     ONLY committing `hardCrashes === 0 && autoResets === 0` runs as verified champions!
 *  2. Zero-Integral Dipole Mutations:
 *     - Dipole time-warp: `w(-k @ tA)` + `w(+k @ tB)` (shifts a whole corner block by ±k ticks with ZERO downstream drift!)
 *     - Dipole steer-shift: paired opposite-sign steer edits within 5..70 ticks (ZERO net heading change -> parallel line shift!)
 *     - Crash-targeted repair mutation: when mutating a `hc >= 1` parent, 55% of mutations target
 *       `[firstCrashTick - 130 .. firstCrashTick + 8]` to pop `hc: 1 -> 0` while keeping the `-ms` gain!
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

function findActiveInRange(seg, lo, hi) {
  const out = [];
  const a = Math.max(1, lo);
  const b = Math.min(seg.length - 2, hi);
  for (let i = a; i <= b; i++) if (seg[i].length) out.push(i);
  return out;
}

function findDriftsInRange(seg, lo, hi) {
  const out = [];
  let open = -1;
  const a = Math.max(1, lo);
  const b = Math.min(seg.length - 2, hi);
  for (let t = a; t <= b; t++) {
    for (const e of seg[t]) {
      if (e.action === DrivingAction.Drift) {
        if (e.down && open < 0) open = t;
        else if (!e.down && open >= 0) { out.push([open, t]); open = -1; }
      }
    }
  }
  return out;
}

function evalSoftFull(s, startCkpt, seg, trackLen2, maxHc = 3, hcPenMs = 38) {
  s.restoreCheckpoint(startCkpt);
  const cr0 = startCkpt.hardCrashes;
  const ar0 = startCkpt.autoResets ?? 0;
  let prevP = s.courseProgress();
  let prevSpd = Math.hypot(s.vehicle.body.linearVelocity.x, s.vehicle.body.linearVelocity.z) * 3.6;
  let maxSafeDist = prevP;
  let firstCrashTick = -1;
  let firstCrashS = -1;
  let prevHc = cr0;
  let totalDrop = 0;

  for (let k = 0; k < seg.length + 50; k++) {
    const r = s.stepEdges(k < seg.length ? seg[k] : []);
    const ar = s.summary().autoResets ?? 0;
    if (ar > ar0) {
      return { finished: false, hardCrashes: 99, softScore: 300000 + Math.max(0, trackLen2 - maxSafeDist) * 20, maxSafeDist };
    }
    const vel = s.vehicle.body.linearVelocity;
    const spd = Math.hypot(vel.x, vel.z) * 3.6;
    const p = s.courseProgress();
    if (r.hardCrashes > prevHc) {
      if (firstCrashTick < 0) { firstCrashTick = k; firstCrashS = p; }
      totalDrop += Math.max(0, prevSpd - spd);
      prevHc = r.hardCrashes;
      if (r.hardCrashes - cr0 > maxHc || spd < 85) {
        return {
          finished: false,
          hardCrashes: r.hardCrashes - cr0,
          softScore: 200000 + Math.max(0, trackLen2 - maxSafeDist) * 20,
          firstCrashTick, firstCrashS, maxSafeDist,
        };
      }
    }
    if (p > maxSafeDist) maxSafeDist = p;
    if (r.finished) {
      const hc = r.hardCrashes - cr0;
      const exactMs = r.elapsedMs - ((p - trackLen2) / Math.max(0.01, p - prevP)) * 8;
      const softScore = exactMs + hc * hcPenMs + totalDrop * 0.4;
      return {
        finished: true,
        hardCrashes: hc,
        exactMs,
        finishMs: r.elapsedMs,
        softScore,
        firstCrashTick,
        firstCrashS,
        totalDrop,
        usedTicks: k + 1,
        seg: seg.slice(0, k + 1),
      };
    }
    prevP = p;
    prevSpd = spd;
  }
  return { finished: false, hardCrashes: 99, softScore: 250000 + Math.max(0, trackLen2 - maxSafeDist) * 20, maxSafeDist };
}

function mutateDipoleAndRepair(par, mutLo, mutHi, rng, intensity = 1) {
  const out = cloneSeg(par.seg);
  const len = out.length;
  const lo = Math.max(1, mutLo);
  const hi = Math.min(len - 3, mutHi);
  if (hi <= lo + 12) return null;

  const desc = [];

  // If parent has a wall graze (hc >= 1), 60% of the time target RIGHT BEFORE firstCrashTick to clear the wall!
  let fLo = lo, fHi = hi;
  const isRepair = par.hardCrashes > 0 && par.firstCrashTick > 10 && rng() < 0.62;
  if (isRepair) {
    fLo = Math.max(1, par.firstCrashTick - 135);
    fHi = Math.min(len - 3, par.firstCrashTick + 6);
    desc.push('REP');
  } else {
    // Pick a localized corner zone (width ~140 ticks) inside [lo..hi]
    const span = Math.min(180, hi - lo);
    const center = lo + Math.floor(rng() * (hi - lo));
    fLo = Math.max(lo, center - Math.floor(span / 2));
    fHi = Math.min(hi, fLo + span);
  }

  const localAct = findActiveInRange(out, fLo, fHi);
  const localDrifts = findDriftsInRange(out, fLo, fHi);
  const r = rng();

  if (r < 0.24 && fHi - fLo > 35) {
    // DIPOLE 1: Zero-Integral Block Time-Warp! Shift an entire corner [tA..tB] by ±k ticks with ZERO downstream offset!
    const tA = fLo + Math.floor(rng() * Math.max(1, (fHi - fLo) - 30));
    const blkLen = 14 + Math.floor(rng() * Math.min(110, fHi - tA - 6));
    const tB = Math.min(fHi - 3, tA + blkLen);
    const k = 1 + Math.floor(rng() * (intensity >= 2 ? 3 : 2));
    if (rng() < 0.5) {
      // Shift block [tA..tB] EARLIER by k ticks (delete k ticks before tA, insert k empty ticks after tB)
      if (tA - k >= 1) {
        for (let j = 0; j < k; j++) {
          if (out[tA - 1 - j].length) out[tA - k - 1] = out[tA - k - 1].concat(out[tA - 1 - j]);
        }
        out.splice(tA - k, k);
        for (let j = 0; j < k; j++) out.splice(tB - k, 0, []);
        desc.push(`dipW(-${k}@${tA}..${tB})`);
      }
    } else {
      // Shift block [tA..tB] LATER by k ticks (insert k empty ticks before tA, delete k ticks after tB)
      if (tB + k < len - 2) {
        for (let j = 0; j < k; j++) {
          if (out[tB + j].length) out[tB + k] = out[tB + j].concat(out[tB + k]);
        }
        out.splice(tB, k);
        for (let j = 0; j < k; j++) out.splice(tA, 0, []);
        desc.push(`dipW(+${k}@${tA}..${tB})`);
      }
    }
  } else if (r < 0.48 && fHi - fLo > 24) {
    // DIPOLE 2: Zero-Integral Parallel Lateral Shift (steer dir for d ticks, then opposite dir for d ticks)!
    const t0 = fLo + Math.floor(rng() * Math.max(1, fHi - fLo - 22));
    const dur = 1 + Math.floor(rng() * (isRepair ? 5 : 4));
    const gap = 4 + Math.floor(rng() * Math.min(45, fHi - t0 - 2 * dur - 2));
    const dir = rng() < 0.5 ? DrivingAction.SteerLeft : DrivingAction.SteerRight;
    const opp = dir === DrivingAction.SteerLeft ? DrivingAction.SteerRight : DrivingAction.SteerLeft;
    const t1 = t0 + dur, t2 = t1 + gap, t3 = Math.min(len - 3, t2 + dur);
    if (t3 < len - 2) {
      out[t0].push({ action: dir, down: true });
      out[t1].push({ action: dir, down: false });
      out[t2].push({ action: opp, down: true });
      out[t3].push({ action: opp, down: false });
      desc.push(`dipLat(${t0}+${dur}/g${gap},a${dir})`);
    }
  } else if (r < 0.66 && localDrifts.length) {
    // DIPOLE 3: Drift duration adjust + paired exit steer compensation
    const [d0, d1] = localDrifts[Math.floor(rng() * localDrifts.length)];
    const delta = (rng() < 0.5 ? -1 : 1) * (1 + Math.floor(rng() * 6));
    const nd1 = d1 + delta;
    if (nd1 > d0 + 1 && nd1 < len - 3) {
      const i1 = out[d1].findIndex(x => x.action === DrivingAction.Drift && !x.down);
      if (i1 >= 0) {
        out[d1].splice(i1, 1);
        out[nd1].push({ action: DrivingAction.Drift, down: false });
        desc.push(`drLen(${d0}..${d1}->${nd1})`);
      }
    }
  } else if (r < 0.80 && localAct.length) {
    // Paired hold shift (move both down & up of a Left/Right/Drift hold)
    const nPairs = rng() < 0.6 ? 1 : 2;
    for (let op = 0; op < nPairs; op++) {
      const t1 = localAct[Math.floor(rng() * localAct.length)];
      const downs = (out[t1] || []).filter(e => (e.action === 0 || e.action === 1 || e.action === 4) && e.down);
      if (!downs.length) continue;
      const ev1 = downs[Math.floor(rng() * downs.length)];
      let t2 = -1;
      for (let k = t1 + 1; k < Math.min(len - 2, t1 + 100); k++) {
        if (out[k].some(x => x.action === ev1.action && !x.down)) { t2 = k; break; }
      }
      if (t2 < 0) continue;
      const d1 = Math.floor(rng() * 7) - 3;
      const d2 = rng() < 0.5 ? d1 : (Math.floor(rng() * 7) - 3);
      if (d1 === 0 && d2 === 0) continue;
      const nt1 = t1 + d1, nt2 = t2 + d2;
      if (nt1 < 1 || nt2 >= len - 2 || nt1 >= nt2) continue;
      const i1 = out[t1].findIndex(x => x.action === ev1.action && x.down);
      const i2 = out[t2].findIndex(x => x.action === ev1.action && !x.down);
      if (i1 >= 0) out[t1].splice(i1, 1);
      if (i2 >= 0) out[t2].splice(i2, 1);
      out[nt1].push({ action: ev1.action, down: true });
      out[nt2].push({ action: ev1.action, down: false });
      desc.push(`pr(${t1}/${t2},${d1}/${d2})`);
    }
  } else if (localAct.length) {
    // Targeted 1-2 fine edge shifts / micro-taps (plus boost/EX shifts!)
    const nOps = rng() < 0.55 ? 1 : 2;
    for (let op = 0; op < nOps; op++) {
      if (rng() < 0.7) {
        const t = localAct[Math.floor(rng() * localAct.length)];
        const evs = out[t];
        if (!evs || !evs.length) continue;
        const eIdx = Math.floor(rng() * evs.length);
        const ev = evs[eIdx];
        const maxD = (ev.action === 8 || ev.action === 5) ? 6 : 3;
        let d = Math.floor(rng() * (2 * maxD + 1)) - maxD;
        if (d === 0) d = rng() < 0.5 ? -1 : 1;
        const nt = t + d;
        if (nt < 1 || nt >= len - 2) continue;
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
      } else {
        const t = fLo + Math.floor(rng() * Math.max(1, fHi - fLo - 5));
        const dur = 1 + Math.floor(rng() * 3);
        const act = rng() < 0.5 ? DrivingAction.SteerLeft : DrivingAction.SteerRight;
        out[t].push({ action: act, down: true });
        out[Math.min(len - 3, t + dur)].push({ action: act, down: false });
        desc.push(`tap(${t}+${dur},a${act})`);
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

      if (msg.type === 'setTask') {
        state = {
          startCkpt: msg.startCkpt,
          mutLo: msg.mutLo,
          mutHi: msg.mutHi,
          maxHc: msg.maxHc ?? 3,
          hcPenMs: msg.hcPenMs ?? 38,
          parents: msg.parents,
        };
        parentPort.postMessage({ reqId: msg.reqId, ok: true });
        return;
      }

      if (msg.type === 'evolveBatch') {
        const { reqId, count, seed, bestCleanMs, bestSoftMs, intensity = 1 } = msg;
        const rng = makeRng(seed);
        const { startCkpt, mutLo, mutHi, maxHc, hcPenMs, parents } = state;
        const kept = [];
        let evals = 0, finClean = 0, finSoft = 0;

        for (let i = 0; i < count; i++) {
          evals++;
          const pIdx = (parents.length <= 1 || rng() < 0.5) ? Math.floor(rng() * Math.min(3, parents.length)) : Math.floor(rng() * parents.length);
          const par = parents[pIdx];
          let mut = null;
          if (parents.length >= 2 && rng() < 0.14) {
            const other = parents[Math.floor(rng() * parents.length)];
            const minL = Math.min(par.seg.length, other.seg.length, mutHi);
            if (minL > mutLo + 30) {
              const cut = mutLo + 10 + Math.floor(rng() * (minL - mutLo - 20));
              mut = { seg: cloneSeg(par.seg.slice(0, cut)).concat(cloneSeg(other.seg.slice(cut))), desc: `xover(@${cut})` };
            }
          }
          if (!mut) mut = mutateDipoleAndRepair(par, mutLo, mutHi, rng, intensity);
          if (!mut) continue;

          const ev = evalSoftFull(s, startCkpt, mut.seg, trackLen2, maxHc, hcPenMs);
          if (ev.finished) {
            if (ev.hardCrashes === 0) {
              finClean++;
              if (ev.exactMs < bestCleanMs + 6.0) kept.push({ ...ev, desc: mut.desc });
            } else {
              finSoft++;
              if (ev.softScore < bestSoftMs + 35.0 || ev.exactMs < bestCleanMs - 1.0) {
                kept.push({ ...ev, desc: mut.desc });
              }
            }
          }
        }
        kept.sort((a, b) => a.softScore - b.softScore);
        // Keep best clean + best soft (by exactMs!) so tunneling branches stay alive!
        const cleans = kept.filter(x => x.hardCrashes === 0).sort((a, b) => a.exactMs - b.exactMs).slice(0, 4);
        const fastSoft = kept.filter(x => x.hardCrashes > 0).sort((a, b) => a.exactMs - b.exactMs).slice(0, 4);
        const bySoft = kept.slice(0, 4);
        const out = [];
        const seen = new Set();
        for (const x of [...cleans, ...fastSoft, ...bySoft]) {
          const sig = `${Math.round(x.exactMs * 50)}_${x.hardCrashes}`;
          if (!seen.has(sig)) { seen.add(sig); out.push(x); }
        }
        parentPort.postMessage({ reqId, ok: true, evals, finClean, finSoft, kept: out });
        return;
      }
    } catch (err) {
      parentPort.postMessage({ reqId: msg.reqId, ok: false, error: err.stack || err.message });
    }
  });
}
