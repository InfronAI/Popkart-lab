/**
 * 10-Core Global Macro-Line Beam & Structural Topology Worker for stock-1636 Light Knight Xun.
 *
 * Zero physics modifications — runs official createWr1636Session({ vehicleId: 1636, dualBoostAuto: false }).
 * Supports three complementary global search modes:
 *  1. `expandSubgate`: From-scratch 8ms macro-action tree branching (pure grip PWM, overlap L+R steer,
 *     drift/drag-drift initiation & release, auto-W-tap short boost, manual nitro/dual-boost, EX, 0ms dump)
 *     for discovering completely new racing-line homotopy classes without depending on WR00!
 *  2. `macroEvolveBatch`: Structural macro-topology mutations (whole-drift shift ±6..30t, drift deletion
 *     for pure-grip conversion, drift stretch/compress, boost/W-tap macro shift, EX macro shift/inject,
 *     0ms nitro-dump inject) + 8ms edge polish, scored purely by calibrated straightaway physics value V(G_k)
 *     (ZERO position penalty to WR00!).
 *  3. `evalSeeds`: Fast parallel evaluation of donor grafts / cross-lap templates / full-race finish sprints.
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

function findActive(seg) {
  const out = [];
  for (let i = 1; i < seg.length - 1; i++) {
    if (seg[i].length) out.push(i);
  }
  return out;
}

/**
 * Find contiguous Drift (action=4) intervals [tStart, tEnd] inside a segment.
 */
function findDriftIntervals(seg) {
  const out = [];
  let open = -1;
  for (let t = 0; t < seg.length; t++) {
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

function wrapAngleDiff(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return Math.abs(d);
}

/**
 * Calibrated straightaway physics value V(G_k) (lower is better, in equivalent milliseconds):
 *  - ZERO posErr penalty to WR00! Completely free to invent new racing lines!
 *  - Calibrated against live KartSim physics:
 *      +1% EX  ≈ -2.6 ms (measured from WR00 EX#3 vs EX#1: +10.3% EX = -27.7 ms)
 *      +1 km/h ≈ -1.6 ms on exit straightaway
 *      +1 tank ≈ -38 ms (prevents nitro starvation while MAP-Elites preserves sl=0/1/2 diversity)
 *  - Only penalizes wild sideways exit (|slip| > 24° or heading > 22° from straightaway tangent)
 *    so the car exits the straightaway cleanly ready for the next corner!
 */
function computeStraightawayMetrics(s, reachTicks, gate) {
  const b = s.vehicle.body;
  const vel = b.linearVelocity;
  const vst = s.vehicle.state;
  const rt = s.vehicle.runtime;

  const spdKmh = Math.hypot(vel.x, vel.z) * 3.6;
  const vFwd = vel.x * b.forward.x + vel.z * b.forward.z;
  const vLat = vel.x * b.right.x + vel.z * b.right.z;
  const slipDeg = Math.abs(Math.atan2(vLat, Math.max(1, vFwd)) * 180 / Math.PI);

  const ex = s.vehicle.timeAttackTachometerGauges().instantRatio;
  const exOn = !!rt.instantAccelerationActive;
  const sl = vst.nitro;
  const gauge = vst.boostGauge;
  const audioSt = s.vehicle.audioState();
  const chgOn = !!rt.chargerActive;

  // Signed lateral offset relative to reference straightaway point (for MAP-Elites diversity binning only!)
  const dx = b.position.x - gate.x;
  const dz = b.position.z - gate.z;
  const latOff = dx * gate.rx + dz * gate.rz;
  const hdgErr = wrapAngleDiff(vst.heading, gate.heading);
  const velAng = Math.atan2(vel.x, vel.z);
  const velAngErr = wrapAngleDiff(velAng, gate.velHeading);

  const cumDeltaMs = (reachTicks - gate.refReachTicks) * 8;
  const spdDiff = spdKmh - gate.refSpeedKmh;
  const exDiffPct = (ex - gate.refEx) * 100;
  const nitroDiff = (sl + gauge) - (gate.refSl + gate.refGauge);

  // Calibrated physics value (equivalent ms relative to WR00 at this straightaway gate!):
  // ZERO posErr penalty to WR00 — and UNCONDITIONAL EX energy conservation so firing EX right before a gate
  // CANNOT cheat the value function!
  let valueMs = cumDeltaMs;
  valueMs -= Math.max(-20, Math.min(20, spdDiff)) * 1.20;
  // Unconditional EX energy accounting (1% EX ≈ 1.45ms) + guard against transient EX-on speed spike at gate
  valueMs -= Math.max(-55, Math.min(55, exDiffPct)) * 1.45;
  if (exOn && !gate.refExOn) valueMs += 10; // transient EX speed spike decays shortly after gate
  else if (gate.refExOn && !exOn) valueMs += 24; // missed expected active EX burst
  // Continuous nitro inventory value (sl + boostGauge, no discrete cliff double-count; MAP-Elites already bins sl!)
  if (nitroDiff < -0.05) valueMs += (-nitroDiff) * 34;
  else if (nitroDiff > 0.05) valueMs -= Math.min(1.5, nitroDiff) * 26;
  if (gate.refSt > 0 && audioSt === 0) valueMs += 22;
  const chgDiff = (chgOn ? 1 : 0) - (gate.refChgOn ? 1 : 0);
  if (chgDiff !== 0) valueMs -= chgDiff * 6; // relative active charger diff (anchor always 0.00ms!)

  // Straightaway exit cleanliness guard (RELATIVE to reference slip so anchor ALWAYS scores 0.00ms!)
  const slipLim = Math.max(28, (gate.refSlipDeg ?? 0) + 12);
  if (slipDeg > slipLim) valueMs += (slipDeg - slipLim) * 1.8;
  if (velAngErr > 0.30) valueMs += (velAngErr - 0.30) * 140;
  if (hdgErr > 0.45) valueMs += (hdgErr - 0.45) * 90;

  // MAP-Elites diversity niche key: (sl ∈ {0,1,2}) × (exBin ∈ {0,1,2}) × (latBin ∈ {-1,0,1})
  const exBin = ex < 0.25 ? 0 : ex < 0.52 ? 1 : 2;
  const latBin = latOff < -1.0 ? -1 : latOff > 1.0 ? 1 : 0;
  const niche = `sl${sl}_ex${exBin}_lat${latBin}`;

  return {
    valueMs,
    cumDeltaMs,
    spdKmh,
    spdDiff,
    exPct: ex * 100,
    exOn,
    sl,
    gauge,
    slipDeg,
    latOff,
    hdgErr,
    velAngErr,
    niche,
  };
}

/**
 * Evaluate a segment from startCkpt to gate.s (or finish line if mode === 'finish').
 * Optionally verifies `surviveExtraM` meters of crash-free forward cruise past gate.s
 * so we NEVER accept a line aimed straight into a wall right after the gate!
 */
function evalSegment(s, startCkpt, seg, mode, gate, trackLen2, maxExtraTicks = 72) {
  s.restoreCheckpoint(startCkpt);
  const cr0 = startCkpt.hardCrashes;
  const ar0 = startCkpt.autoResets ?? 0;
  let prevP = s.courseProgress();
  let maxSafeDist = prevP;
  const targetS = mode === 'finish' ? trackLen2 : gate.s;
  const maxK = seg.length + maxExtraTicks;

  for (let k = 0; k < maxK; k++) {
    const ev = k < seg.length ? seg[k] : [];
    const r = s.stepEdges(ev);
    const usedTicks = k + 1;
    if (r.hardCrashes > cr0 || s.summary().autoResets > ar0) {
      return {
        reached: false,
        scoreMs: (mode === 'finish' ? 200000 : 10000) + Math.max(0, targetS - maxSafeDist) * 25,
        maxSafeDist,
        usedTicks,
      };
    }
    const p = s.courseProgress();
    if (p > maxSafeDist) maxSafeDist = p;
    if (mode === 'finish' && r.finished) {
      const exactMs = r.elapsedMs - ((p - trackLen2) / Math.max(0.01, p - prevP)) * 8;
      return {
        reached: true,
        scoreMs: exactMs,
        exactMs,
        finishMs: r.elapsedMs,
        cumDeltaMs: exactMs - 90983.91,
        usedTicks,
        niche: 'finish',
        seg: seg.slice(0, usedTicks),
      };
    }
    if (mode === 'gate' && p >= targetS) {
      const frac = (targetS - prevP) / Math.max(1e-5, p - prevP);
      const reachTicks = k + Math.max(0, Math.min(1, frac));
      const metrics = computeStraightawayMetrics(s, reachTicks, gate);
      const ckptAtGate = s.captureCheckpoint();

      // Quick crash-free exit check (40 ticks = 320ms gentle straight/release drift) so car isn't aimed into an immediate wall!
      if (gate.checkExitTicks > 0) {
        for (let j = 0; j < gate.checkExitTicks; j++) {
          const evExit = j === 0
            ? [
                ...(s.acc.rawDriftHeld ? [{ action: DrivingAction.Drift, down: false }] : []),
                ...(s.acc.leftHeld ? [{ action: DrivingAction.SteerLeft, down: false }] : []),
                ...(s.acc.rightHeld ? [{ action: DrivingAction.SteerRight, down: false }] : []),
              ]
            : [];
          const rx = s.stepEdges(evExit);
          if (rx.hardCrashes > cr0 || s.summary().autoResets > ar0) {
            return {
              reached: false,
              scoreMs: 8000 + (gate.checkExitTicks - j) * 40,
              maxSafeDist: p,
              usedTicks,
            };
          }
        }
      }

      return {
        reached: true,
        scoreMs: metrics.valueMs,
        exactMs: metrics.cumDeltaMs,
        ...metrics,
        usedTicks,
        ckptAtGate,
        seg: seg.slice(0, usedTicks),
      };
    }
    prevP = p;
  }

  return {
    reached: false,
    scoreMs: (mode === 'finish' ? 200000 : 10000) + Math.max(0, targetS - maxSafeDist) * 25,
    maxSafeDist,
    usedTicks: seg.length,
  };
}

/**
 * Structural Macro + Micro 8ms Mutator:
 * - 40% MACRO TOPOLOGY JUMPS (escape WR00 local minimum!):
 *     * Shift entire drift block + inner steer by ±6..28 ticks
 *     * Delete an entire drift block -> PURE GRIP corner conversion!
 *     * Stretch / compress drift duration by ±15%..±45%
 *     * Insert a fresh macro drift + counter-steer block (14..32 ticks)
 *     * Macro Boost / W-tap / EX shift (±8..±45 ticks) or EX inject / 0ms nitro-dump
 * - 60% FINE 8ms EDGE POLISH (paired shifts, compensated pairs, micro-taps, 1-tick warp)
 */
function mutateMacroMicro(baseSeg, activeIdxs, drifts, rng, macroProb = 0.45, intensity = 1) {
  const out = cloneSeg(baseSeg);
  const len = out.length;
  if (len < 20 || !activeIdxs.length) return null;

  const desc = [];
  const doMacro = rng() < macroProb;

  if (doMacro) {
    const r = rng();
    if (r < 0.28 && drifts.length) {
      // MACRO 1: Shift an ENTIRE drift interval (and its inner steering!) by ±5..26 ticks!
      const [d0, d1] = drifts[Math.floor(rng() * drifts.length)];
      const spanA = Math.max(1, d0 - 4);
      const spanB = Math.min(len - 2, d1 + 6);
      const maxShift = 6 + Math.floor(rng() * 20);
      const shift = rng() < 0.5 ? -maxShift : maxShift;
      if (spanA + shift >= 1 && spanB + shift < len - 1) {
        const copy = out.slice(spanA, spanB + 1);
        for (let k = spanA; k <= spanB; k++) out[k] = [];
        for (let k = spanA; k <= spanB; k++) out[k + shift] = out[k + shift].concat(copy[k - spanA]);
        desc.push(`M-drSh(${d0}..${d1},${shift > 0 ? '+' : ''}${shift})`);
      }
    } else if (r < 0.46 && drifts.length) {
      // MACRO 2: DELETE an entire drift interval -> PURE GRIP corner! (like WR10 S3/S11!)
      const [d0, d1] = drifts[Math.floor(rng() * drifts.length)];
      const i0 = out[d0].findIndex(x => x.action === DrivingAction.Drift && x.down);
      const i1 = out[d1].findIndex(x => x.action === DrivingAction.Drift && !x.down);
      if (i0 >= 0 && i1 >= 0) {
        out[d0].splice(i0, 1);
        out[d1].splice(i1, 1);
        // Optional steering adjustment to help pure-grip carve tighter
        const stDir = rng() < 0.5 ? DrivingAction.SteerLeft : DrivingAction.SteerRight;
        if (rng() < 0.55 && d0 + 16 < len - 2) {
          out[d0].push({ action: stDir, down: true });
          out[Math.min(len - 2, d1)].push({ action: stDir, down: false });
        }
        desc.push(`M-gripDel(${d0}..${d1})`);
      }
    } else if (r < 0.64 && drifts.length) {
      // MACRO 3: Stretch or compress drift duration (±4..18 ticks)
      const [d0, d1] = drifts[Math.floor(rng() * drifts.length)];
      const delta = (rng() < 0.5 ? -1 : 1) * (4 + Math.floor(rng() * 14));
      const newD1 = d1 + delta;
      if (newD1 > d0 + 3 && newD1 < len - 2) {
        const i1 = out[d1].findIndex(x => x.action === DrivingAction.Drift && !x.down);
        if (i1 >= 0) {
          out[d1].splice(i1, 1);
          out[newD1].push({ action: DrivingAction.Drift, down: false });
          desc.push(`M-drLen(${d0}..${d1}->${newD1})`);
        }
      }
    } else if (r < 0.78) {
      // MACRO 4: Insert a fresh macro drift + counter-steer (or steer arc) anywhere in the sector!
      const t0 = 10 + Math.floor(rng() * Math.max(1, len - 50));
      const dur = 10 + Math.floor(rng() * 24);
      const t1 = Math.min(len - 6, t0 + dur);
      const dir = rng() < 0.5 ? DrivingAction.SteerLeft : DrivingAction.SteerRight;
      const opp = dir === DrivingAction.SteerLeft ? DrivingAction.SteerRight : DrivingAction.SteerLeft;
      out[t0].push({ action: dir, down: true }, { action: DrivingAction.Drift, down: true });
      const tMid = Math.min(t1 - 2, t0 + Math.floor(dur * 0.45));
      out[tMid].push({ action: opp, down: true });
      out[t1].push({ action: DrivingAction.Drift, down: false }, { action: dir, down: false }, { action: opp, down: false });
      if (t1 + 3 < len - 2) {
        out[t1 + 3].push({ action: DrivingAction.Forward, down: false }, { action: DrivingAction.Forward, down: true });
      }
      desc.push(`M-insDr(${t0}+${dur},a${dir})`);
    } else if (r < 0.90) {
      // MACRO 5: Large Boost / W-tap / EX shift (±8..±45 ticks)
      const specials = activeIdxs.filter(t => out[t].some(e => e.action === 5 || e.action === 8));
      if (specials.length) {
        const t = specials[Math.floor(rng() * specials.length)];
        const act = out[t].some(e => e.action === 8) ? 8 : 5;
        const maxD = act === 8 ? 45 : 22;
        const d = (rng() < 0.5 ? -1 : 1) * (6 + Math.floor(rng() * maxD));
        const nt = t + d;
        if (nt >= 2 && nt < len - 2) {
          const moved = out[t].filter(x => x.action === act);
          out[t] = out[t].filter(x => x.action !== act);
          out[nt] = out[nt].concat(moved);
          desc.push(`M-${act === 8 ? 'ex' : 'bst'}Sh(${t}${d > 0 ? '+' : ''}${d})`);
        }
      }
    } else {
      // MACRO 6: Insert EX pulse OR 0ms nitro-dump OR macro steering arc (±12..30 ticks)!
      const t = 8 + Math.floor(rng() * Math.max(1, len - 36));
      const kind = rng();
      if (kind < 0.35) {
        out[t].push({ action: DrivingAction.GaugeState, down: true }, { action: DrivingAction.GaugeState, down: false });
        desc.push(`M-exIns(${t})`);
      } else if (kind < 0.65) {
        out[t].push(
          { action: DrivingAction.Forward, down: false },
          { action: DrivingAction.Forward, down: true },
          { action: DrivingAction.UseItemOrBooster, down: true },
          { action: DrivingAction.UseItemOrBooster, down: false },
        );
        desc.push(`M-dump(${t})`);
      } else {
        const dur = 8 + Math.floor(rng() * 20);
        const dir = rng() < 0.5 ? DrivingAction.SteerLeft : DrivingAction.SteerRight;
        out[t].push({ action: dir, down: true });
        out[Math.min(len - 2, t + dur)].push({ action: dir, down: false });
        desc.push(`M-arc(${t}+${dur},a${dir})`);
      }
    }
  }

  // Always follow (or run alone) with 1-3 fine 8ms adjustments so macro jumps land cleanly on the track!
  const nFine = doMacro ? (rng() < 0.5 ? 1 : 2) : (rng() < 0.35 ? 1 : rng() < 0.75 ? 2 : Math.min(5, 2 + intensity));
  const anchor = activeIdxs[Math.floor(rng() * activeIdxs.length)];
  const focusLo = Math.max(1, anchor - 90);
  const focusHi = Math.min(len - 2, anchor + 90);
  const localPool = activeIdxs.filter(t => t >= focusLo && t <= focusHi);
  const pool = localPool.length ? localPool : activeIdxs;

  for (let op = 0; op < nFine; op++) {
    const roll = rng();
    if (roll < 0.38) {
      const t = pool[Math.floor(rng() * pool.length)];
      const evs = out[t];
      if (!evs || !evs.length) continue;
      const eIdx = Math.floor(rng() * evs.length);
      const ev = evs[eIdx];
      const maxD = rng() < 0.65 ? 2 : 5;
      let d = Math.floor(rng() * (2 * maxD + 1)) - maxD;
      if (d === 0) d = rng() < 0.5 ? -1 : 1;
      const nt = t + d;
      if (nt < 1 || nt >= len - 1) continue;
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
    } else if (roll < 0.68) {
      const t1 = pool[Math.floor(rng() * pool.length)];
      const downs = (out[t1] || []).filter(e => (e.action === 0 || e.action === 1 || e.action === 4) && e.down);
      if (!downs.length) continue;
      const ev1 = downs[Math.floor(rng() * downs.length)];
      let t2 = -1;
      for (let k = t1 + 1; k < Math.min(len - 1, t1 + 120); k++) {
        if (out[k].some(x => x.action === ev1.action && !x.down)) { t2 = k; break; }
      }
      if (t2 < 0) continue;
      const d1 = Math.floor(rng() * 7) - 3;
      const d2 = rng() < 0.5 ? d1 : (Math.floor(rng() * 7) - 3);
      if (d1 === 0 && d2 === 0) continue;
      const nt1 = t1 + d1, nt2 = t2 + d2;
      if (nt1 < 1 || nt2 >= len - 1 || nt1 >= nt2) continue;
      const i1 = out[t1].findIndex(x => x.action === ev1.action && x.down);
      const i2 = out[t2].findIndex(x => x.action === ev1.action && !x.down);
      if (i1 >= 0) out[t1].splice(i1, 1);
      if (i2 >= 0) out[t2].splice(i2, 1);
      out[nt1].push({ action: ev1.action, down: true });
      out[nt2].push({ action: ev1.action, down: false });
      desc.push(`pr(${t1}/${t2},${d1}/${d2})`);
    } else if (roll < 0.84) {
      const t = Math.max(2, Math.min(len - 8, focusLo + Math.floor(rng() * Math.max(1, focusHi - focusLo))));
      const kind = rng();
      if (kind < 0.30) {
        out[t].push({ action: DrivingAction.Forward, down: false }, { action: DrivingAction.Forward, down: true });
        desc.push(`wtap(${t})`);
      } else {
        const dur = 1 + Math.floor(rng() * 6);
        const act = kind < 0.55 ? DrivingAction.Drift : (kind < 0.77 ? DrivingAction.SteerLeft : DrivingAction.SteerRight);
        out[t].push({ action: act, down: true });
        out[Math.min(len - 2, t + dur)].push({ action: act, down: false });
        desc.push(`tap(${t}+${dur},a${act})`);
      }
    } else {
      const warpT = Math.max(2, Math.min(len - 6, focusLo + Math.floor(rng() * Math.max(1, focusHi - focusLo))));
      if (rng() < 0.6) {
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
  }

  return desc.length ? { seg: out, desc: desc.join(',') } : null;
}

/**
 * From-scratch macro-action chunk rollout (16 ticks = 128ms per decision) with automatic W-tap & dual-boost!
 * Generates clean edges for one macro primitive from current checkpoint!
 */
const MACRO_PRIMITIVES = [
  { id: 'STR',   L: 0, R: 0, D: 0, ov: 0 },
  { id: 'L_LT',  L: 1, R: 0, D: 0, ov: 0, pwm: 0.45 },
  { id: 'L_MD',  L: 1, R: 0, D: 0, ov: 0, pwm: 0.75 },
  { id: 'L_HD',  L: 1, R: 0, D: 0, ov: 0, pwm: 1.00 },
  { id: 'R_LT',  L: 0, R: 1, D: 0, ov: 0, pwm: 0.45 },
  { id: 'R_MD',  L: 0, R: 1, D: 0, ov: 0, pwm: 0.75 },
  { id: 'R_HD',  L: 0, R: 1, D: 0, ov: 0, pwm: 1.00 },
  { id: 'DR_L',  L: 1, R: 0, D: 1, ov: 0 },
  { id: 'DR_R',  L: 0, R: 1, D: 1, ov: 0 },
  { id: 'DR_CL', L: 1, R: 1, D: 1, ov: 1 }, // Drift + L+R counter-steer (keeps oneSubstepDrift!)
  { id: 'DR_CR', L: 1, R: 1, D: 1, ov: 2 }, // Drift + R+L counter-steer
  { id: 'OV_L',  L: 1, R: 1, D: 0, ov: 1 }, // Grip release drift with L+R overlap
  { id: 'OV_R',  L: 1, R: 1, D: 0, ov: 2 },
  { id: 'TAP_L', L: 1, R: 0, D: 2, ov: 0 }, // Short 4-tick drift tap Left then release + W-tap!
  { id: 'TAP_R', L: 0, R: 1, D: 2, ov: 0 }, // Short 4-tick drift tap Right then release + W-tap!
  { id: 'EX_STR', L: 0, R: 0, D: 0, ov: 0, ex: 1 }, // Trigger EX + Straight
];

function rolloutMacroPrimitive(s, parentCkpt, prim, chunkTicks, targetS) {
  s.restoreCheckpoint(parentCkpt);
  const cr0 = parentCkpt.hardCrashes;
  const ar0 = parentCkpt.autoResets ?? 0;
  const edgesList = [];
  let prevP = s.courseProgress();
  let reached = false, reachFrac = 0;

  for (let k = 0; k < chunkTicks; k++) {
    const ev = [];
    // Ensure Forward is held (unless we do a W-tap short boost below)
    if (s.acc.forwardSource === 0) ev.push({ action: DrivingAction.Forward, down: true });

    let wantL = false, wantR = false, wantD = false;
    if (prim.pwm !== undefined) {
      const on = ((k * prim.pwm) % 1) < prim.pwm;
      wantL = !!prim.L && on;
      wantR = !!prim.R && on;
    } else if (prim.D === 2) {
      wantD = k < 4;
      wantL = prim.L && k < 7;
      wantR = prim.R && k < 7;
    } else {
      wantL = !!prim.L;
      wantR = !!prim.R;
      wantD = !!prim.D;
    }

    if (prim.ov === 1) {
      // Overlap favoring Left (R pressed first, then L)
      if (!s.acc.rightHeld) ev.push({ action: DrivingAction.SteerRight, down: true });
      if (!s.acc.leftHeld) ev.push({ action: DrivingAction.SteerLeft, down: true });
    } else if (prim.ov === 2) {
      if (!s.acc.leftHeld) ev.push({ action: DrivingAction.SteerLeft, down: true });
      if (!s.acc.rightHeld) ev.push({ action: DrivingAction.SteerRight, down: true });
    } else {
      if (!!s.acc.leftHeld !== wantL) ev.push({ action: DrivingAction.SteerLeft, down: wantL });
      if (!!s.acc.rightHeld !== wantR) ev.push({ action: DrivingAction.SteerRight, down: wantR });
    }
    if (!!s.acc.rawDriftHeld !== wantD) ev.push({ action: DrivingAction.Drift, down: wantD });

    // Auto short-boost W-tap when b50 opens and we are not in nitro/dual!
    const rt = s.vehicle.runtime;
    const st = s.vehicle.audioState();
    if (rt.driftLifecycleB50 > 0 && st === 0) {
      ev.push({ action: DrivingAction.Forward, down: false }, { action: DrivingAction.Forward, down: true });
    }
    // Auto manual nitro / dual boost when ready!
    const dm = s.vehicle.dualBoosterMode();
    const sl = s.vehicle.state.nitro;
    if ((dm === 1 || dm === 2) || (st === 0 && sl > 0 && rt.driftLifecycleB50 === 0)) {
      ev.push({ action: DrivingAction.UseItemOrBooster, down: true }, { action: DrivingAction.UseItemOrBooster, down: false });
    }
    if (prim.ex && k === 0 && s.vehicle.timeAttackTachometerExceed().usable && !rt.instantAccelerationActive) {
      ev.push({ action: DrivingAction.GaugeState, down: true }, { action: DrivingAction.GaugeState, down: false });
    }

    edgesList.push(ev);
    const r = s.stepEdges(ev);
    if (r.hardCrashes > cr0 || s.summary().autoResets > ar0) return null;
    const p = s.courseProgress();
    if (p >= targetS) {
      reached = true;
      reachFrac = k + Math.max(0, Math.min(1, (targetS - prevP) / Math.max(1e-5, p - prevP)));
      break;
    }
    prevP = p;
  }

  const b = s.vehicle.body;
  const vel = b.linearVelocity;
  const spd = Math.hypot(vel.x, vel.z);
  const spdKmh = spd * 3.6;
  const ex = s.vehicle.timeAttackTachometerGauges().instantRatio;
  const sl = s.vehicle.state.nitro;
  const gauge = s.vehicle.state.boostGauge;
  const p = s.courseProgress();
  const drifting = !!s.vehicle.state.drifting;
  return {
    reached,
    reachFrac,
    s: p,
    spdKmh,
    vx: spd > 0.1 ? vel.x / spd : b.forward.x,
    vz: spd > 0.1 ? vel.z / spd : b.forward.z,
    ex,
    sl,
    gauge,
    drifting,
    x: b.position.x,
    z: b.position.z,
    edgesList,
    ckpt: s.captureCheckpoint(),
  };
}

if (parentPort) {
  let taskState = null;

  parentPort.on('message', async msg => {
    try {
      const s = await ensureSession();
      const trackLen2 = s.track.length * 2;

      if (msg.type === 'evalSeeds') {
        const { reqId, startCkpt, mode, gate, seeds } = msg;
        const out = [];
        for (const seed of seeds) {
          const ev = evalSegment(s, startCkpt, seed.seg, mode, gate, trackLen2, 72);
          out.push({ ...ev, desc: seed.desc, parentId: seed.parentId });
        }
        parentPort.postMessage({ reqId, ok: true, results: out });
        return;
      }

      if (msg.type === 'setEvolveTask') {
        taskState = {
          mode: msg.mode,
          gate: msg.gate,
          parents: msg.parents.map(p => ({
            ...p,
            activeIdxs: findActive(p.seg),
            drifts: findDriftIntervals(p.seg),
          })),
        };
        parentPort.postMessage({ reqId: msg.reqId, ok: true });
        return;
      }

      if (msg.type === 'evolveBatch') {
        const { reqId, count, seed, bestScoreMs, macroProb = 0.45, intensity = 1, acceptMarginMs = 24 } = msg;
        const rng = makeRng(seed);
        const { mode, gate, parents } = taskState;
        const kept = [];
        let evals = 0, clean = 0;

        for (let i = 0; i < count; i++) {
          evals++;
          // Pick parent: 50% top-3 by score, 50% uniform across MAP-Elites diverse archive!
          const pIdx = (parents.length <= 1 || rng() < 0.45)
            ? Math.floor(rng() * Math.min(3, parents.length))
            : Math.floor(rng() * parents.length);
          const par = parents[pIdx];

          let mut = null;
          // 18% crossover between two parents that share the SAME startCkpt (same parentId)!
          if (parents.length >= 2 && rng() < 0.18) {
            const peers = parents.filter(p => p.parentId === par.parentId && p !== par);
            if (peers.length) {
              const other = peers[Math.floor(rng() * peers.length)];
              const minL = Math.min(par.seg.length, other.seg.length);
              if (minL > 40) {
                const cut = 12 + Math.floor(rng() * (minL - 24));
                mut = {
                  seg: cloneSeg(par.seg.slice(0, cut)).concat(cloneSeg(other.seg.slice(cut))),
                  desc: `xover(@${cut})`,
                };
              }
            }
          }
          if (!mut) {
            mut = mutateMacroMicro(par.seg, par.activeIdxs, par.drifts, rng, macroProb, intensity);
          }
          if (!mut) continue;

          const ev = evalSegment(s, par.startCkpt, mut.seg, mode, gate, trackLen2, 64);
          if (ev.reached) {
            clean++;
            if (ev.scoreMs < bestScoreMs + acceptMarginMs) {
              kept.push({
                ...ev,
                desc: mut.desc,
                parentId: par.parentId,
                startCkpt: par.startCkpt,
              });
            }
          } else if (bestScoreMs > 5000 && ev.scoreMs < bestScoreMs + 1200) {
            kept.push({
              ...ev,
              desc: `surv(${ev.maxSafeDist.toFixed(0)}m):${mut.desc}`,
              parentId: par.parentId,
              startCkpt: par.startCkpt,
              seg: mut.seg,
            });
          }
        }

        // Deduplicate by niche, keeping top 2 per niche (up to 10 total)
        kept.sort((a, b) => a.scoreMs - b.scoreMs);
        const byNiche = new Map();
        const selected = [];
        for (const k of kept) {
          const n = k.niche || 'surv';
          const cnt = byNiche.get(n) || 0;
          if (cnt < 2 && selected.length < 10) {
            byNiche.set(n, cnt + 1);
            selected.push(k);
          }
        }
        parentPort.postMessage({ reqId, ok: true, evals, clean, kept: selected });
        return;
      }

      if (msg.type === 'expandSubgate') {
        const { reqId, nodes, chunkTicks, targetS, roadGuide } = msg;
        const expanded = [];
        let evals = 0;

        // Helper: look up road tangent & position at station `st` from dense roadGuide [{s,x,z,tx,tz}]
        function guideAt(st) {
          if (!roadGuide?.length) return null;
          let lo = 0, hi = roadGuide.length - 1;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (roadGuide[mid].s < st) lo = mid + 1;
            else hi = mid;
          }
          return roadGuide[lo];
        }

        for (const node of nodes) {
          for (const prim of MACRO_PRIMITIVES) {
            evals++;
            const res = rolloutMacroPrimitive(s, node.ckpt, prim, chunkTicks, targetS);
            if (!res) continue;
            // True road-relative lookahead alignment (ZERO WR00 imitation — purely road geometry!)
            let geomBonus = 0;
            let latSigned = 0;
            const gNow = guideAt(res.s);
            const gAhead = guideAt(Math.min(targetS, res.s + 28));
            if (gNow && gAhead) {
              const rx = -gNow.tz, rz = gNow.tx;
              latSigned = (res.x - gNow.x) * rx + (res.z - gNow.z) * rz;
              const alignNow = res.vx * gNow.tx + res.vz * gNow.tz;
              const alignAhead = res.vx * gAhead.tx + res.vz * gAhead.tz;
              // Strongly reward velocity aligned with the road 28m ahead so beam pre-turns/drifts into hairpins!
              geomBonus += alignNow * 4.0 + alignAhead * 14.0;
              if (Math.abs(latSigned) > 7.5) geomBonus -= (Math.abs(latSigned) - 7.5) * 2.5;
            }
            const progressGain = res.s - node.s;
            // Score combines total distance `res.s` + lookahead alignment + speed + resources
            const score = (res.s - (node.s0 ?? node.s)) * 1.15 + progressGain * 0.4 + geomBonus + res.spdKmh * 0.06 + res.ex * 18 + (res.sl + res.gauge) * 5;
            expanded.push({
              nodeIdx: node.nodeIdx,
              primId: prim.id,
              score,
              latSigned,
              ...res,
            });
          }
        }
        expanded.sort((a, b) => b.score - a.score);
        parentPort.postMessage({ reqId, ok: true, evals, expanded: expanded.slice(0, 40) });
        return;
      }
    } catch (err) {
      parentPort.postMessage({ reqId: msg.reqId, ok: false, error: err.stack || err.message });
    }
  });
}
