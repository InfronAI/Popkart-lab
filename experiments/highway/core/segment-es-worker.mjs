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

function cloneSlice(ticks) {
  return ticks.map(ev => ev.map(x => ({ action: x.action, down: x.down })));
}

function findActive(seg) {
  const out = [];
  for (let i = 1; i < seg.length - 1; i++) {
    if (seg[i].length) out.push(i);
  }
  return out;
}

function wrapAngleDiff(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return Math.abs(d);
}

/**
 * Rich 8ms edge-stream mutator for stock-1636:
 * - Single-edge fine shifts & pulse moves
 * - Paired DN+UP resize/shifts
 * - Block shifts preserving 8ms oneSubstepDrift patterns
 * - Insert/delete micro-taps (Drift, Left, Right, W-tap st=2 short boost)
 * - Local 1-tick time-warp (compress/expand)
 * - 0ms nitro-dump / Boost shifts
 */
function mutateSegment(baseSeg, activeIdxs, rng, intensity = 1, focusRange = null) {
  const out = cloneSlice(baseSeg);
  const len = out.length;
  if (len < 16) return null;

  const subPool = focusRange
    ? activeIdxs.filter(t => t >= focusRange[0] && t <= focusRange[1])
    : activeIdxs;
  const srcPool = subPool.length ? subPool : activeIdxs;
  if (!srcPool.length) return null;

  const anchor = srcPool[Math.floor(rng() * srcPool.length)];
  const halfW = rng() < 0.72 ? (25 + Math.floor(rng() * 90)) : (100 + Math.floor(rng() * 240));
  const focusLo = Math.max(1, anchor - halfW);
  const focusHi = Math.min(len - 2, anchor + halfW);
  const localActive = srcPool.filter(t => t >= focusLo && t <= focusHi);
  const pool = localActive.length ? localActive : srcPool;

  const rOps = rng();
  const nOps = rOps < 0.28 ? 1 : rOps < 0.62 ? 2 : rOps < 0.86 ? 3 : Math.min(6, 3 + intensity);
  const desc = [];

  for (let op = 0; op < nOps; op++) {
    const roll = rng();

    if (roll < 0.36) {
      // Op 1: Shift a single edge (or same-tick pulse) by ±1..6 ticks
      const t = pool[Math.floor(rng() * pool.length)];
      const evList = out[t];
      if (!evList || !evList.length) continue;
      const eIdx = Math.floor(rng() * evList.length);
      const ev = evList[eIdx];
      const maxD = rng() < 0.65 ? 2 : rng() < 0.88 ? 4 : 8;
      let d = Math.floor(rng() * (2 * maxD + 1)) - maxD;
      if (d === 0) d = rng() < 0.5 ? -1 : 1;
      const nt = t + d;
      if (nt < 1 || nt >= len - 1) continue;

      const isPulse = (ev.action === 2 || ev.action === 5 || ev.action === 8)
        && evList.some(x => x.action === ev.action && x.down !== ev.down);
      if (isPulse) {
        const moved = evList.filter(x => x.action === ev.action);
        out[t] = evList.filter(x => x.action !== ev.action);
        out[nt] = out[nt].concat(moved);
      } else {
        out[t] = evList.filter((_, idx) => idx !== eIdx);
        out[nt] = out[nt].concat([ev]);
      }
      desc.push(`sh(${t}${d > 0 ? '+' : ''}${d},a${ev.action})`);
    } else if (roll < 0.62) {
      // Op 2: Paired DN+UP shift/resize (steer or drift interval)
      const t1 = pool[Math.floor(rng() * pool.length)];
      const downs = (out[t1] || []).filter(e => (e.action === 0 || e.action === 1 || e.action === 4) && e.down);
      if (!downs.length) continue;
      const ev1 = downs[Math.floor(rng() * downs.length)];
      let t2 = -1;
      for (let k = t1 + 1; k < Math.min(len - 1, t1 + 140); k++) {
        if (out[k].some(x => x.action === ev1.action && !x.down)) { t2 = k; break; }
      }
      if (t2 < 0) continue;
      const d1 = Math.floor(rng() * 7) - 3;
      const d2 = rng() < 0.50 ? d1 : (Math.floor(rng() * 7) - 3);
      if (d1 === 0 && d2 === 0) continue;
      const nt1 = t1 + d1, nt2 = t2 + d2;
      if (nt1 < 1 || nt2 >= len - 1 || nt1 >= nt2) continue;
      const i1 = out[t1].findIndex(x => x.action === ev1.action && x.down);
      if (i1 >= 0) out[t1].splice(i1, 1);
      const i2 = out[t2].findIndex(x => x.action === ev1.action && !x.down);
      if (i2 >= 0) out[t2].splice(i2, 1);
      out[nt1].push({ action: ev1.action, down: true });
      out[nt2].push({ action: ev1.action, down: false });
      desc.push(`pr(${t1}/${t2},${d1}/${d2})`);
    } else if (roll < 0.78) {
      // Op 3: Compensated-pair steering/block shift (near-zero downstream heading drift -> high survival on long suffixes!)
      if (rng() < 0.55) {
        const tA = pool[Math.floor(rng() * pool.length)];
        const dA = rng() < 0.5 ? -1 : 1;
        // Find a steer edge at tA and a second steer edge 4..80 ticks later, shifting both coherently
        const evA = (out[tA] || []).find(e => e.action === 0 || e.action === 1);
        if (evA) {
          let tB = -1, evB = null;
          for (let k = tA + 4; k < Math.min(len - 2, tA + 85); k++) {
            const cand = (out[k] || []).find(e => (e.action === 0 || e.action === 1) && (e.action !== evA.action || e.down !== evA.down));
            if (cand) { tB = k; evB = cand; break; }
          }
          if (tB > 0 && tA + dA >= 1 && tA + dA < len - 1 && tB + dA >= 1 && tB + dA < len - 1) {
            const iA = out[tA].indexOf(evA);
            const iB = out[tB].indexOf(evB);
            if (iA >= 0 && iB >= 0) {
              out[tA].splice(iA, 1); out[tA + dA].push(evA);
              out[tB].splice(iB, 1); out[tB + dA].push(evB);
              desc.push(`comp(${tA}/${tB},${dA > 0 ? '+' : ''}${dA})`);
            }
          }
        }
      } else {
        const tA = pool[Math.floor(rng() * pool.length)];
        const span = 6 + Math.floor(rng() * 54);
        const tB = Math.min(len - 4, tA + span);
        const d = rng() < 0.5 ? -(1 + Math.floor(rng() * 2)) : (1 + Math.floor(rng() * 2));
        if (tA + d < 1 || tB + d >= len - 1) continue;
        const copy = out.slice(tA, tB + 1);
        for (let k = tA; k <= tB; k++) out[k] = [];
        for (let k = tA; k <= tB; k++) out[k + d] = out[k + d].concat(copy[k - tA]);
        desc.push(`blk(${tA}..${tB},${d > 0 ? '+' : ''}${d})`);
      }
    } else if (roll < 0.87) {
      // Op 4: Insert short micro-tap (Drift, Left, Right, or W-tap st=2 short boost!)
      const t = Math.max(2, Math.min(len - 8, focusLo + Math.floor(rng() * Math.max(1, focusHi - focusLo))));
      const kind = rng();
      if (kind < 0.25) {
        // W-tap (Forward OFF -> Forward ON same tick) to trigger st=2 short boost!
        out[t].push({ action: DrivingAction.Forward, down: false }, { action: DrivingAction.Forward, down: true });
        desc.push(`wtap(${t})`);
      } else if (kind < 0.40) {
        // Same-tick Drift retap (Drift OFF -> ON) for oneSubstepDrift re-trigger!
        out[t].push({ action: DrivingAction.Drift, down: false }, { action: DrivingAction.Drift, down: true });
        desc.push(`dretap(${t})`);
      } else {
        const dur = 1 + Math.floor(rng() * 5);
        const act = kind < 0.62 ? DrivingAction.Drift : (kind < 0.81 ? DrivingAction.SteerLeft : DrivingAction.SteerRight);
        const nt = Math.min(len - 2, t + dur);
        out[t].push({ action: act, down: true });
        out[nt].push({ action: act, down: false });
        desc.push(`tap(${t}+${dur},a${act})`);
      }
    } else if (roll < 0.94) {
      // Op 5: Local 1-tick time-warp OR dedicated EX/Boost timing shift
      if (rng() < 0.40) {
        const specialTicks = pool.filter(t => out[t].some(e => e.action === 8 || e.action === 5));
        if (specialTicks.length) {
          const t = specialTicks[Math.floor(rng() * specialTicks.length)];
          const hasEx = out[t].some(e => e.action === 8);
          const act = hasEx ? 8 : 5;
          const maxD = hasEx ? 20 : 8;
          let d = Math.floor(rng() * (2 * maxD + 1)) - maxD;
          if (d === 0) d = rng() < 0.5 ? -1 : 1;
          const nt = t + d;
          if (nt >= 1 && nt < len - 1) {
            const moved = out[t].filter(x => x.action === act);
            out[t] = out[t].filter(x => x.action !== act);
            out[nt] = out[nt].concat(moved);
            desc.push(`${act === 8 ? 'ex' : 'bst'}Sh(${t}${d > 0 ? '+' : ''}${d})`);
          }
        }
      } else {
        const warpT = Math.max(2, Math.min(len - 6, focusLo + Math.floor(rng() * Math.max(1, focusHi - focusLo))));
        if (rng() < 0.62) {
          if (warpT + 2 >= len) continue;
          if (out[warpT + 1].length) out[warpT] = out[warpT].concat(out[warpT + 1]);
          out.splice(warpT + 1, 1);
          out.push([]);
          desc.push(`w(-1@${warpT})`);
        } else {
          out.splice(warpT, 0, []);
          out.pop();
          desc.push(`w(+1@${warpT})`);
        }
      }
    } else {
      // Op 6: Delete an existing micro-edge pair (including short drift->grip up to 48 ticks!) OR insert Boost / 0ms nitro-dump
      const kind = rng();
      if (kind < 0.60) {
        const t1 = pool[Math.floor(rng() * pool.length)];
        const downs = (out[t1] || []).filter(e => (e.action === 0 || e.action === 1 || e.action === 4) && e.down);
        if (downs.length) {
          const ev1 = downs[Math.floor(rng() * downs.length)];
          const maxDur = ev1.action === 4 ? 48 : 14;
          let t2 = -1;
          for (let k = t1; k < Math.min(len - 1, t1 + maxDur); k++) {
            if (out[k].some(x => x.action === ev1.action && !x.down)) { t2 = k; break; }
          }
          if (t2 >= t1) {
            const i1 = out[t1].findIndex(x => x.action === ev1.action && x.down);
            if (i1 >= 0) out[t1].splice(i1, 1);
            const i2 = out[t2].findIndex(x => x.action === ev1.action && !x.down);
            if (i2 >= 0) out[t2].splice(i2, 1);
            desc.push(`rm(${t1}-${t2},a${ev1.action})`);
          }
        }
      } else {
        // Insert a Boost pulse (with optional 0ms Forward OFF->ON reset)
        const t = Math.max(2, Math.min(len - 6, focusLo + Math.floor(rng() * Math.max(1, focusHi - focusLo))));
        if (rng() < 0.5) {
          out[t].push(
            { action: DrivingAction.Forward, down: false },
            { action: DrivingAction.Forward, down: true },
            { action: DrivingAction.UseItemOrBooster, down: true },
            { action: DrivingAction.UseItemOrBooster, down: false },
          );
          desc.push(`dump(${t})`);
        } else {
          out[t].push({ action: DrivingAction.UseItemOrBooster, down: true }, { action: DrivingAction.UseItemOrBooster, down: false });
          desc.push(`bst(${t})`);
        }
      }
    }
  }

  return { seg: out, desc: desc.join(','), focusHi };
}

if (parentPort) {
  let elites = [];
  let startCkpt = null;
  let mode = 'finish'; // 'finish' | 'segment'
  let targetState = null; // { s, x, z, vx, vz, heading, yawRate, sl, boostGauge, ex, chg, st, refReachTicks, frozenTail?, frozenTailStartAcc?, frozenTargetS? }
  let maxExtraTicks = 96;
  let weights = { pos: 4.5, velAng: 60, spd: 1.2, hdg: 70, yaw: 2.5, ex: 180, nitro: 25 };

  function reconcileEdgesWorker(curAcc, targetAcc) {
    if (!targetAcc) return [];
    const edges = [];
    const pairs = [
      [DrivingAction.SteerLeft, !!curAcc.leftHeld, !!targetAcc.leftHeld],
      [DrivingAction.SteerRight, !!curAcc.rightHeld, !!targetAcc.rightHeld],
      [DrivingAction.Drift, !!curAcc.rawDriftHeld, !!targetAcc.rawDriftHeld],
      [DrivingAction.Forward, curAcc.forwardSource > 0, targetAcc.forwardSource > 0],
    ];
    for (const [action, cur, tgt] of pairs) {
      if (cur && !tgt) edges.push({ action, down: false });
      else if (!cur && tgt) edges.push({ action, down: true });
    }
    return edges;
  }

  parentPort.on('message', async msg => {
    try {
      const s = await ensureSession();

      if (msg.type === 'setTask') {
        startCkpt = msg.startCkpt;
        mode = msg.mode;
        targetState = msg.targetState || null;
        maxExtraTicks = msg.maxExtraTicks ?? 24;
        if (msg.weights) weights = { ...weights, ...msg.weights };
        elites = msg.elites.map(e => ({
          seg: e.seg,
          scoreMs: e.scoreMs,
          exactMs: e.exactMs,
          activeIdxs: findActive(e.seg),
        }));
        parentPort.postMessage({ reqId: msg.reqId, ok: true });
        return;
      }

      if (msg.type === 'runBatch') {
        const { reqId, count, seed, bestScoreMs, intensity, focusRange, acceptMarginMs = 3.5 } = msg;
        const rng = makeRng(seed);
        const trackLen2 = s.track.length * 2;
        const cr0 = startCkpt.hardCrashes;
        const ar0 = startCkpt.autoResets ?? 0;

        const kept = [];
        let crashes = 0;
        let finishedCount = 0;

        for (let i = 0; i < count; i++) {
          let mut = null;
          if (elites.length >= 2 && rng() < 0.20) {
            const pA = elites[rng() < 0.6 ? 0 : Math.floor(rng() * elites.length)];
            const pB = elites[Math.floor(rng() * elites.length)];
            if (pA !== pB && pA.seg.length > 40 && pB.seg.length > 40) {
              const minL = Math.min(pA.seg.length, pB.seg.length);
              const cut = 12 + Math.floor(rng() * (minL - 24));
              const child = cloneSlice(pA.seg.slice(0, cut)).concat(cloneSlice(pB.seg.slice(cut)));
              mut = { seg: child, desc: `xover(@${cut})`, focusHi: cut };
            }
          }
          if (!mut) {
            const goodElites = elites.filter(e => e.scoreMs < bestScoreMs + 15);
            const poolE = goodElites.length ? goodElites : elites;
            const parentIdx = (poolE.length === 1 || rng() < 0.55) ? 0 : Math.floor(rng() * poolE.length);
            const par = poolE[parentIdx];
            mut = mutateSegment(par.seg, par.activeIdxs, rng, intensity, focusRange);
          }
          if (!mut) continue;

          const seg = mut.seg;
          s.restoreCheckpoint(startCkpt);
          let ok = true;
          let prevP = s.courseProgress();
          const maxK = seg.length + maxExtraTicks;

          if (mode === 'finish') {
            let finished = false;
            let finishMs = Infinity;
            let exactMs = Infinity;
            let usedTicks = 0;
            let maxSafeDist = prevP;

            for (let k = 0; k < maxK; k++) {
              const ev = k < seg.length ? seg[k] : [];
              const r = s.stepEdges(ev);
              usedTicks = k + 1;
              if (r.hardCrashes > cr0 || s.summary().autoResets > ar0) {
                ok = false;
                crashes++;
                break;
              }
              const p = s.courseProgress();
              if (p > maxSafeDist) maxSafeDist = p;
              if (r.finished) {
                finished = true;
                finishMs = r.elapsedMs;
                exactMs = r.elapsedMs - ((p - trackLen2) / Math.max(0.01, p - prevP)) * 8;
                break;
              }
              prevP = p;
            }
            if (ok && finished) {
              finishedCount++;
              if (exactMs < bestScoreMs + acceptMarginMs) {
                kept.push({
                  scoreMs: exactMs,
                  finishMs,
                  exactMs,
                  usedTicks,
                  desc: mut.desc,
                  seg: seg.slice(0, usedTicks),
                });
              }
            } else if (!finished && bestScoreMs > 120000) {
              const remM = Math.max(0, trackLen2 - maxSafeDist);
              const survScore = 200000 + remM * 25;
              if (survScore < bestScoreMs + 1500) {
                kept.push({
                  scoreMs: survScore,
                  finishMs: 999999,
                  exactMs: survScore,
                  usedTicks,
                  desc: `surv(${maxSafeDist.toFixed(0)}m):${mut.desc}`,
                  seg: seg.slice(0, seg.length),
                });
              }
            }
          } else {
            // Segment reconvergence mode: reach targetState.s cleanly, then optionally run frozen WR00 tail to targetState.frozenTargetS!
            const splitS = targetState.splitS ?? targetState.s;
            const hasFrozen = Array.isArray(targetState.frozenTail) && targetState.frozenTail.length > 0 && targetState.frozenTargetS > splitS;
            const finalTargetS = hasFrozen ? targetState.frozenTargetS : targetState.s;

            let reachedSplit = false;
            let reached = false;
            let reachTicks = Infinity;
            let usedTicks = 0; // ticks spent inside mutable seg (up to splitS)
            let totalTicks = 0;
            let maxSafeDist = prevP;

            for (let k = 0; k < maxK; k++) {
              const ev = k < seg.length ? seg[k] : [];
              const r = s.stepEdges(ev);
              usedTicks = k + 1;
              totalTicks = k + 1;
              if (r.hardCrashes > cr0 || s.summary().autoResets > ar0) {
                ok = false;
                crashes++;
                break;
              }
              const p = s.courseProgress();
              if (p > maxSafeDist) maxSafeDist = p;
              if (p >= splitS) {
                reachedSplit = true;
                if (!hasFrozen) {
                  const frac = (splitS - prevP) / Math.max(1e-5, p - prevP);
                  reachTicks = k + Math.max(0, Math.min(1, frac));
                  reached = true;
                }
                prevP = p;
                break;
              }
              prevP = p;
            }

            // Run frozen WR00 continuation tail from splitS -> frozenTargetS!
            if (ok && reachedSplit && hasFrozen) {
              const recon = reconcileEdgesWorker(s.acc, targetState.frozenTailStartAcc);
              const fTail = targetState.frozenTail;
              for (let j = 0; j < fTail.length + 40; j++) {
                let ev = j < fTail.length ? fTail[j] : [];
                if (j === 0 && recon.length) ev = recon.concat(ev);
                const r = s.stepEdges(ev);
                totalTicks = usedTicks + j + 1;
                if (r.hardCrashes > cr0 || s.summary().autoResets > ar0) {
                  ok = false;
                  crashes++;
                  break;
                }
                const p = s.courseProgress();
                if (p > maxSafeDist) maxSafeDist = p;
                if (p >= finalTargetS) {
                  const frac = (finalTargetS - prevP) / Math.max(1e-5, p - prevP);
                  reachTicks = usedTicks + j + Math.max(0, Math.min(1, frac));
                  reached = true;
                  break;
                }
                prevP = p;
              }
            }

            // Survival recovery fallback when bestScoreMs > 5000 (no elite reaches target yet!)
            if (!reached && bestScoreMs > 5000) {
              const remM = Math.max(0, finalTargetS - maxSafeDist);
              const survScore = 10000 + remM * 25;
              if (survScore < bestScoreMs + 1500) {
                kept.push({
                  scoreMs: survScore,
                  exactMs: survScore,
                  deltaMs: survScore,
                  spdDiff: 0,
                  posErr: 99,
                  velErr: 9,
                  hdgErr: 3,
                  ex: 0,
                  sl: 0,
                  usedTicks,
                  desc: `surv(${maxSafeDist.toFixed(0)}m):${mut.desc}`,
                  seg: seg.slice(0, seg.length),
                });
              }
            }

            if (ok && reached) {
              finishedCount++;
              const b = s.vehicle.body;
              const vst = s.vehicle.state;
              const ex = s.vehicle.timeAttackTachometerGauges().instantRatio;
              const sl = vst.nitro;
              const gauge = vst.boostGauge;
              const audioSt = s.vehicle.audioState();
              const spdKmh = Math.hypot(b.linearVelocity.x, b.linearVelocity.z) * 3.6;

              const posErr = Math.hypot(b.position.x - targetState.x, b.position.z - targetState.z);
              const velAng = Math.atan2(b.linearVelocity.x, b.linearVelocity.z);
              const refVelAng = Math.atan2(targetState.vx, targetState.vz);
              const velAngErr = wrapAngleDiff(velAng, refVelAng);
              const spdDiff = spdKmh - targetState.speedKmh; // positive = FASTER than ref!
              const hdgErr = wrapAngleDiff(vst.heading, targetState.heading);
              const yawErr = Math.abs((vst.yawRate || 0) - (targetState.yawRate || 0));

              const deltaMs = (reachTicks - targetState.refReachTicks) * 8;
              let resPen = 0;
              // Never allow nitro/EX deficit vs reference; reward higher exit speed & EX!
              const nitroDef = (targetState.sl + targetState.boostGauge) - (sl + gauge);
              if (nitroDef > 0.12) resPen += nitroDef * weights.nitro;
              if (sl < targetState.sl) resPen += (targetState.sl - sl) * 35;
              const exOn = !!s.vehicle.runtime.instantAccelerationActive;
              const exDef = targetState.ex - ex;
              const exBonusW = weights.exBonus ?? 55;
              const maxExDef = weights.freeLine ? 0.18 : 1.0;
              if (targetState.exOn && !exOn) {
                // Never skip an active EX burst just to farm fake exBonus!
                resPen += 65;
              } else {
                if (exDef > 0.002) resPen += Math.min(maxExDef, exDef) * weights.ex;
                else if (ex > targetState.ex + 0.005 && !targetState.exOn) resPen -= Math.min(0.20, ex - targetState.ex) * exBonusW;
              }
              if (targetState.st > 0 && audioSt === 0) resPen += 24;

              // Speed bonus capped at ±18 km/h so we reward faster exits without gaming!
              const spdTerm = -Math.max(-18, Math.min(18, spdDiff)) * weights.spd;
              const matchPen = posErr * weights.pos + velAngErr * weights.velAng + hdgErr * weights.hdg + yawErr * weights.yaw + resPen;
              const scoreMs = deltaMs + spdTerm + matchPen;

              const maxPos = weights.maxPos ?? 6.0;
              const maxHdg = weights.maxHdg ?? 0.35;
              if (scoreMs < bestScoreMs + acceptMarginMs && posErr < maxPos && hdgErr < maxHdg) {
                kept.push({
                  scoreMs,
                  exactMs: deltaMs,
                  deltaMs,
                  spdDiff,
                  posErr,
                  velErr: velAngErr,
                  hdgErr,
                  ex,
                  sl,
                  usedTicks,
                  desc: mut.desc,
                  seg: seg.slice(0, usedTicks),
                });
              }
            }
          }
        }

        kept.sort((a, b) => a.scoreMs - b.scoreMs);
        parentPort.postMessage({
          reqId,
          ok: true,
          evals: count,
          crashes,
          finishedCount,
          kept: kept.slice(0, 6),
        });
      }
    } catch (err) {
      parentPort.postMessage({ reqId: msg.reqId, ok: false, error: err.stack || err.message });
    }
  });
}
