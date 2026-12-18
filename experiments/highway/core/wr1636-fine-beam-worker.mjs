import { parentPort, workerData } from 'node:worker_threads';
import { createWr1636Session, WR1636_VEHICLE_ID } from './wr1636-runtime.mjs';

const VEHICLE_ID = workerData?.vehicleId ?? WR1636_VEHICLE_ID;
const HOMOTOPY = workerData?.homotopy ?? null;
let session = null;

async function ensureSession() {
  if (!session) {
    session = await createWr1636Session({ vehicleId: VEHICLE_ID, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false, homotopy: HOMOTOPY });
  }
  return session;
}

// 9 core [steerMode, driftHeld] combinations (all with forward=1)
const MICRO_ACTIONS = [
  [0, 0], // Neutral
  [1, 0], // Pure L
  [2, 0], // Pure R
  [3, 0], // L+R -> L
  [4, 0], // L+R -> R
  [1, 1], // L + Drift
  [2, 1], // R + Drift
  [3, 1], // L+R(L) + Drift
  [4, 1], // L+R(R) + Drift
];

/**
 * Expand a slice of beam parents by STEP ticks (e.g. 4 ticks = 32ms).
 * Each candidate returns compact metrics + exact executed actions + checkpoint.
 */
async function expandSlice(msg) {
  const s = await ensureSession();
  const {
    parents,         // [{ pIdx, ckpt, refTick, isRef, refBlk, lookaheadBlk, donorBlks }]
    stepTicks,       // e.g. 4 or 8
    lookaheadTicks = 0,
    recoveryMode = false,
    allowExtraGrazes,// max charger grazes allowed per step
    endgameMode,     // true when prog > 6500m
    exWeight,
    nitroWeight,
    speedWeight,
    lineWeight = 0.35,
    hdgWeight = 0,
  } = msg;

  const out = [];

  for (const par of parents) {
    const ckpt0 = par.ckpt;
    const startHardCr = ckpt0.hardCrashes;

    // Inspect start state to know which discrete pulses are physically legal
    s.restoreCheckpoint(ckpt0);
    const v0 = s.vehicle, rt0 = v0.runtime;
    const startSlots = v0.timeAttackSpeedSlots().filter(x => x >= 0).length;
    const startEx = v0.timeAttackTachometerExceed();
    const canEx0 = !!(startEx.usable && !startEx.active);
    const startCanBoost = startSlots > 0 && (rt0.physicsState === 0 || rt0.physicsState === 2);

    const seenKeys = new Set();

    function unpackAct(a) {
      return Array.isArray(a) ? a : a.p;
    }

    function evalBlock(blk, isRef = false, autoSb = false, autoDual = true) {
      // Deduplicate identical action blocks for this parent
      let sig = (autoSb ? 'S' : 's') + (autoDual ? 'D' : 'd');
      for (let k = 0; k < blk.length; k++) {
        const raw = blk[k];
        if (!Array.isArray(raw)) {
          sig += `E${raw.e.length}:${raw.e.map(x => `${x.action}${x.down ? 1 : 0}`).join('')}|`;
        } else {
          sig += `${raw[0]}${raw[1]}${raw[2]}${raw[3]}${raw[4]}`;
        }
      }
      if (!isRef && seenKeys.has(sig)) return;
      seenKeys.add(sig);

      s.restoreCheckpoint(ckpt0);
      const executed = [];
      let finished = false;
      let finishMs = null;
      let prevArmed = false;
      let st0Ticks = 0;
      let oneSubTicks = 0;
      let exFired = false;

      for (let k = 0; k < blk.length; k++) {
        const raw = blk[k];
        const v = s.vehicle, rt = v.runtime;
        let r;
        if (!Array.isArray(raw)) {
          let edges = raw.e;
          if (autoDual || autoSb) {
            edges = raw.e.slice();
            if (autoDual && v.dualBoosterMode() === 1 && rt.dualBoosterState !== 6) {
              if (!prevArmed) {
                if (!edges.some(e => e.action === 5 && e.down)) {
                  edges.push({ action: 5, down: true }, { action: 5, down: false });
                }
                prevArmed = true;
              }
            } else if (v.dualBoosterMode() !== 1) {
              prevArmed = false;
            }
            if (autoSb && rt.driftLifecycleB50 > 0 && (rt.physicsState === 0 || (rt.physicsState === 2 && rt.driftLifecycleB44 <= 0.04))) {
              if (!edges.some(e => e.action === 2 && !e.down)) {
                edges.push({ action: 2, down: false }, { action: 2, down: true });
              }
            }
          }
          r = s.stepEdges(edges);
          executed.push({ e: edges, p: raw.p });
        } else {
          let sm = raw[0], dr = raw[1], tap = raw[2], bo = raw[3], ex = raw[4];

          // Auto-arm dual boost cleanly when inside dualMode===1 window
          if (autoDual && v.dualBoosterMode() === 1 && rt.dualBoosterState !== 6) {
            if (!prevArmed) { bo = 1; prevArmed = true; }
          } else if (v.dualBoosterMode() !== 1) {
            prevArmed = false;
          }

          // Automatic startRaceBooster() re-trigger inside 0..100ms window (discovered from WR00 1:30.984, +96ms free st=1!)
          if (autoSb && !tap && ckpt0.tickIndex + k === 12 && rt.physicsState === 1) {
            tap = 1;
          }

          // Smart auto short-boost fill when b50 > 0 and boost ended/expiring (NEVER cancel active st=3/10 nitro!)
          if (autoSb && !tap && rt.driftLifecycleB50 > 0) {
            if (rt.physicsState === 0 || (rt.physicsState === 2 && rt.driftLifecycleB44 <= 0.04)) {
              tap = 1;
            }
          }

          // Prevent illegal/wasted EX pulse
          if (ex) {
            const exInfo = v.timeAttackTachometerExceed();
            if (exInfo.usable && !exInfo.active) exFired = true;
            else ex = 0;
          }

          r = s.stepStructuredAction({ steerMode: sm, driftHeld: dr, shortBoostTap: tap, boostPulse: bo, exPulse: ex });
          executed.push([sm, dr, tap, bo, ex]);
        }

        if (rt.physicsState === 0) st0Ticks++;
        if (rt.oneSubstepDrift) oneSubTicks++;

        // Strict zero-hard-crash & zero-auto-reset guard (kartweb.app AI leaderboard compliant)
        if (r.hardCrashes > startHardCr || s.summary().autoResets > (ckpt0.autoResets ?? 0)) return;

        if (r.finished) {
          finished = true;
          finishMs = r.elapsedMs;
          break;
        }
      }

      const v = s.vehicle, rt = v.runtime;
      const b = v.body;
      const prog = s.courseProgress();
      const spd = Math.hypot(b.linearVelocity.x, b.linearVelocity.z) * 3.6;
      const sl = v.timeAttackSpeedSlots().filter(x => x >= 0).length;
      const g = v.mainGaugeRatio();
      const exR = v.timeAttackTachometerGauges().instantRatio;
      const exAct = rt.instantAccelerationActive ? 1 : 0;
      const st = rt.physicsState;
      const sum = s.summary();

      // Safety check: don't allow completely backwards or stalled states
      if (!isRef && spd < 60 && prog > 30) return;

      const ck = s.captureCheckpoint();

      // Optional per-expansion lookahead disabled when post-prune survival shield is active (saves 10x CPU!)
      const lookaheadProgBonus = 0;

      const boostStateVal = VEHICLE_ID === 1449
        ? (st === 2 ? 1.8 : st === 10 ? 0.85 : st === 3 ? 0.65 : st === 1 ? 0.55 : 0) + (rt.driftLifecycleB50 > 0 ? 0.7 : 0)
        : (st === 2 ? 0.72 : st === 10 ? 0.64 : st === 3 ? 0.35 : st === 1 ? 0.42 : 0) + (rt.driftLifecycleB50 > 0 ? 0.32 : 0);
      const exActiveVal = exAct ? 0.45 : 0;
      const chgVal = (VEHICLE_ID === 1636 && !endgameMode)
        ? ((rt.chargerPendingUses || 0) * 1.15 + (rt.chargerActive ? 3.8 : 0))
        : 0;

      // Balanced forward progress score (higher is better!)
      // Conserve nitro value across ignition: active nitro remaining fraction equals a banked slot!
      const activeNitroFrac = (st === 3 || st === 10) ? Math.min(1.0, (rt.stateRemainingMs || 0) / 2900) : 0;
      const effNitroW = nitroWeight;
      const effSpeedW = speedWeight;
      const energyVal = endgameMode
        ? (spd * effSpeedW * 1.1 + exActiveVal * 1.5 + boostStateVal)
        : (spd * effSpeedW + ((sl + activeNitroFrac) * effNitroW + g * (effNitroW * 0.80)) + exR * exWeight + exActiveVal + chgVal + boostStateVal);

      const lineDist = par.refPt ? Math.hypot(b.position.x - par.refPt.x, b.position.z - par.refPt.z) : 0;
      const vHdg = Math.atan2(b.linearVelocity.x, b.linearVelocity.z);
      const dHdg = par.refPt ? Math.abs(Math.atan2(Math.sin(vHdg - par.refPt.vHdg), Math.cos(vHdg - par.refPt.vHdg))) : 0;
      const vFwd = b.linearVelocity.x * b.forward.x + b.linearVelocity.z * b.forward.z;
      const vLat = b.linearVelocity.x * b.right.x + b.linearVelocity.z * b.right.z;
      const slipDeg = spd > 5 ? Math.atan2(vLat, vFwd) * 180 / Math.PI : 0;
      const route0 = s.world.sampleRoute(v, 0);
      const route1 = s.world.sampleRoute(v, 4);
      let signedLat = 0;
      let roadHdgErr = 0;
      if (route0.sampled && route1.sampled) {
        const tx = route1.point.x - route0.point.x;
        const tz = route1.point.z - route0.point.z;
        const tn = Math.hypot(tx, tz) || 1;
        // True road right vector perpendicular to road tangent (independent of car yaw!)
        const rx = -tz / tn, rz = tx / tn;
        signedLat = (b.position.x - route0.point.x) * rx + (b.position.z - route0.point.z) * rz;
        const roadHdg = Math.atan2(tx, tz);
        roadHdgErr = Math.abs(Math.atan2(Math.sin(vHdg - roadHdg), Math.cos(vHdg - roadHdg)));
      }
      // Hard anti-spin guardrail: reject true spin-outs (|slip| > 72 deg or heading > 83 deg off road)
      // while allowing tight 180-deg hairpin apexes (55-70 deg slip).
      if (!isRef && !finished && (Math.abs(slipDeg) > 72 || (prog > 20 && roadHdgErr > 1.45))) return;
      const latBin = Math.max(-4, Math.min(4, Math.round(signedLat / 2.5)));
      const slipBin = slipDeg < -42 ? -2 : slipDeg < -12 ? -1 : slipDeg <= 12 ? 0 : slipDeg <= 42 ? 1 : 2;
      const slipErr = par.refPt && Number.isFinite(par.refPt.slipDeg) ? Math.abs(slipDeg - par.refPt.slipDeg) : 0;
      const refNitro = par.refPt && Number.isFinite(par.refPt.nitro) ? par.refPt.nitro : 0;
      const myNitro = sl + g + (st === 3 || st === 10 ? 0.55 : 0);
      const refSpd = par.refPt && Number.isFinite(par.refPt.spd) ? par.refPt.spd : spd;
      // Full-state WR00 mimic score: tracks (x, z, vHdg, signedSlipDeg, nitroEnergy) while rewarding 1449's st=2/b50!
      const mimicScore = finished
        ? (1e7 - finishMs * 100)
        : (prog * 0.70 - lineDist * 2.6 - dHdg * 26.0 - slipErr * 0.36
          - Math.max(0, refNitro - myNitro) * 8.5
          + Math.min(spd, refSpd + 28) * 0.045
          + (VEHICLE_ID === 1449 ? ((st === 2 ? 2.6 : 0) + (rt.driftLifecycleB50 > 0 ? 1.2 : 0)) : 0));
      const anchorScore = finished
        ? (1e7 - finishMs * 100)
        : (prog + lookaheadProgBonus + spd * 0.06 - lineDist * 2.2 - dHdg * 18.0 - slipErr * 0.12 - Math.abs(signedLat) * 0.25);
      // True road-centerline safety score (independent of WR01/1636's aggressive wall-skimming yaw!)
      const centerScore = finished
        ? (1e7 - finishMs * 100)
        : (prog * 0.45 + spd * 0.03 - Math.abs(signedLat) * 3.8 - roadHdgErr * 40.0 - Math.abs(slipDeg) * 0.12);
      // Corner-safe survival score: low prog weight so wall-bound fast cars can NEVER evict clean centered cars!
      const safeCornerScore = finished
        ? (1e7 - finishMs * 100)
        : (prog * 0.25 - Math.abs(signedLat) * 5.0 - roadHdgErr * 48.0 - Math.abs(slipDeg) * 0.22);
      const hdgBin = roadHdgErr < 0.16 ? 0 : 1;

      const cleanOsdTicks = (Math.abs(slipDeg) <= 59 && spd >= 205) ? oneSubTicks : 0;
      const effLineW = VEHICLE_ID === 1449 ? lineWeight : 0;
      const effHdgW = VEHICLE_ID === 1449 ? hdgWeight : 0;
      const wallEdgePen = 0;
      const score = finished
        ? (1e7 - finishMs * 100 + spd * 0.1)
        : (prog + lookaheadProgBonus + energyVal - st0Ticks * (VEHICLE_ID === 1449 ? 0.18 : 0.08) + cleanOsdTicks * (VEHICLE_ID === 1449 ? 0.11 : 0.015) - lineDist * effLineW - dHdg * effHdgW - wallEdgePen);

      out.push({
        pIdx: par.pIdx,
        isRef,
        finished,
        finishMs,
        prog,
        elapsedMs: ck.elapsedMs,
        tick: ck.tickIndex,
        spd,
        sl,
        g,
        exR,
        exAct,
        st,
        b50: rt.driftLifecycleB50,
        chargerGrazes: sum.chargerGrazes,
        x: b.position.x,
        z: b.position.z,
        yaw: Math.atan2(b.forward.x, b.forward.z),
        signedLat,
        latBin,
        slipBin,
        hdgBin,
        slipDeg,
        score,
        mimicScore,
        anchorScore,
        centerScore,
        safeCornerScore,
        rawProgScore: finished ? (1e7 - finishMs * 100) : (prog + spd * 0.045),
        energyProgScore: finished ? (1e7 - finishMs * 100) : (prog + energyVal * 1.65),
        exProgScore: finished ? (1e7 - finishMs * 100) : (prog + spd * speedWeight + exR * (exWeight * 2.2) + exActiveVal * 2.5 + chgVal * 2.2 + sum.chargerGrazes * 0.6),
        executed,
        ckpt: ck,
      });
    }

    // 1. Exact pinned reference continuation (guaranteed survival!)
    evalBlock(par.refBlk, par.isRef, false, false);
    // 2. Reference continuation with autoShortBoost + autoDualBoost
    evalBlock(par.refBlk, false, true, true);

    // 2b. Closed-loop slip-compensated road-following candidate (prevents wall-cluster collapse!)
    if (VEHICLE_ID === 1449) {
      s.restoreCheckpoint(ckpt0);
      const b0 = s.vehicle.body;
      const spd0 = Math.hypot(b0.linearVelocity.x, b0.linearVelocity.z) * 3.6;
      const look0 = Math.max(18, Math.min(36, spd0 * 0.13));
      const samp0 = s.world.sampleRoute(s.vehicle, look0);
      if (samp0.sampled) {
        const dx0 = samp0.point.x - b0.position.x, dz0 = samp0.point.z - b0.position.z;
        const ang0 = Math.atan2(dx0 * b0.right.x + dz0 * b0.right.z, Math.max(1, dx0 * b0.forward.x + dz0 * b0.forward.z));
        const vF0 = b0.linearVelocity.x * b0.forward.x + b0.linearVelocity.z * b0.forward.z;
        const vL0 = b0.linearVelocity.x * b0.right.x + b0.linearVelocity.z * b0.right.z;
        const slip0 = spd0 > 15 ? Math.atan2(vL0, vF0) : 0;
        const tA0 = ang0 - slip0 * 0.45;
        const smSafe = tA0 > 0.025 ? 1 : tA0 < -0.025 ? 2 : 0;
        const drSafe = (Math.abs(ang0) > 0.28 && spd0 > 175 && Math.abs(slip0) < 0.70) ? 1 : 0;
        const safeBlk = par.refBlk.map(() => [drSafe ? (ang0 > 0 ? 1 : 2) : smSafe, drSafe, 0, 0, 0]);
        evalBlock(safeBlk, false, false, true);
      }
    }

    // 3. Multi-WR donor blocks matched at parent's position
    if (par.donorBlks) {
      for (const dBlk of par.donorBlks) {
        evalBlock(dBlk, false, true, true);
      }
    }

    // 4. 1-tick edge shifts on refBlk (preserves exact 8ms fine timing!)
    const refPacked = par.refBlk.map(unpackAct);
    for (let k = 1; k < refPacked.length; k++) {
      if (refPacked[k][0] !== refPacked[k - 1][0] || refPacked[k][1] !== refPacked[k - 1][1]) {
        const early = refPacked.map((a, idx) => idx === k - 1 ? [refPacked[k][0], refPacked[k][1], a[2], a[3], a[4]] : a);
        const late = refPacked.map((a, idx) => idx === k ? [refPacked[k - 1][0], refPacked[k - 1][1], a[2], a[3], a[4]] : a);
        evalBlock(early, false, true, true);
        evalBlock(late, false, true, true);
      }
    }

    // 5. All 9 core [steerMode, driftHeld] micro-actions held for stepTicks (preserving ref pulses + smart autoSb/autoDual)
    const refHasTap = refPacked.some(a => a[2]);
    const refHasBo = refPacked.some(a => a[3]);
    const refHasEx = refPacked.some(a => a[4]);
    const hasB50 = rt0.driftLifecycleB50 > 0;
    for (let m = 0; m < MICRO_ACTIONS.length; m++) {
      const [sm, dr] = MICRO_ACTIONS[m];
      if (!recoveryMode) {
        const blk = refPacked.map(a => [sm, dr, a[2], a[3], a[4]]);
        evalBlock(blk, false, true, true);
      }
      // Also test clean (no forced short-boost/nitro) during recovery, when b50>0 on drifts, or when ref had pulses
      if (recoveryMode || (hasB50 && dr === 1) || ((refHasTap || refHasBo || refHasEx) && par.rankInBeam < 12)) {
        const cleanBlk = refPacked.map(() => [sm, dr, 0, 0, 0]);
        evalBlock(cleanBlk, false, false, !recoveryMode);
      }
    }

    // 6. Conditional discrete pulse injections on top beam parents (ONLY when physically legal!)
    if (par.rankInBeam < 24) {
      // Instant 0ms Drift OFF->ON double-drift retap (WR00 mechanic!)
      if (rt0.driftState > 0 && par.rankInBeam < 16) {
        const retapBlk = refPacked.map((a, k) => k === 0
          ? { e: [{ action: 4, down: false }, { action: 4, down: true }], p: [a[0], 1, 0, 0, 0] }
          : [a[0], a[1], a[2], a[3], a[4]]);
        evalBlock(retapBlk, false, true, true);
      }
      // Short-boost W-tap injection when b50 > 0
      if (rt0.driftLifecycleB50 > 0) {
        for (const [sm, dr] of [[refPacked[0][0], refPacked[0][1]], [3, 0], [4, 0], [1, 0], [2, 0]]) {
          const blk = refPacked.map((a, k) => [sm, dr, k === 0 ? 1 : 0, a[3], a[4]]);
          evalBlock(blk, false, false, true);
        }
      }
      // 8ms Nitro-Cancel Charger-Farming (1636 super-tech!): when sl>=2 & !chargerActive & st=0 (or st=2 expiring),
      // pulse Boost for 1 tick (pend++ toward 3s chargerActive = +9% EX!) then W-tap back into st=2!
      // CRITICAL: MUST pass autoSb=false so autoSb doesn't inject W-tap on the SAME tick as Boost!
      if (VEHICLE_ID === 1636 && startSlots >= 2 && !rt0.chargerActive && !endgameMode) {
        if (rt0.physicsState === 0) {
          const farmBlk = refPacked.map((a, k) => [a[0], a[1], k === 1 ? 1 : (k === 0 ? 0 : a[2]), k === 0 ? 1 : 0, a[4]]);
          evalBlock(farmBlk, false, false, true);
          // Also pure raw-edge version preserving WR00's exact 8ms steer/drift edges!
          if (!Array.isArray(par.refBlk[0])) {
            const rawFarm = par.refBlk.map((x, k) => {
              const ev = x.e.filter(e => !(k === 0 && e.action === 2));
              if (k === 0) ev.push({ action: 5, down: true }, { action: 5, down: false });
              if (k === 1 && !ev.some(e => e.action === 2 && !e.down)) ev.push({ action: 2, down: false }, { action: 2, down: true });
              return { e: ev, p: x.p };
            });
            evalBlock(rawFarm, false, false, false);
          }
        } else if (rt0.physicsState === 2 && rt0.driftLifecycleB44 <= 0.024 && refPacked.length >= 2) {
          const waitK = Math.min(refPacked.length - 1, Math.ceil(rt0.driftLifecycleB44 / 0.008));
          const farmBlk = refPacked.map((a, k) => [a[0], a[1], k === waitK + 1 ? 1 : 0, k === waitK ? 1 : 0, a[4]]);
          evalBlock(farmBlk, false, false, true);
          if (!Array.isArray(par.refBlk[0])) {
            const rawFarm = par.refBlk.map((x, k) => {
              const ev = x.e.filter(e => !(k <= waitK && e.action === 2));
              if (k === waitK) ev.push({ action: 5, down: true }, { action: 5, down: false });
              if (k === waitK + 1 && !ev.some(e => e.action === 2 && !e.down)) ev.push({ action: 2, down: false }, { action: 2, down: true });
              return { e: ev, p: x.p };
            });
            evalBlock(rawFarm, false, false, false);
          }
        }
      }
      // Nitro injection when slots > 0 and not currently in nitro/dual (also allow when st=0/2 for 8ms charger-farming!)
      if (startCanBoost) {
        for (const [sm, dr] of [[refPacked[0][0], refPacked[0][1]], [3, 0], [4, 0], [0, 0]]) {
          const blk = refPacked.map((a, k) => [sm, dr, 0, k === 0 ? 1 : 0, a[4]]);
          evalBlock(blk, false, false, true);
        }
      }
      // EX injection when usable & not active!
      if (canEx0) {
        for (const [sm, dr] of [[refPacked[0][0], refPacked[0][1]], [3, 0], [4, 0], [1, 0], [2, 0], [0, 0]]) {
          const blk = refPacked.map((a, k) => [sm, dr, a[2], a[3], k === 0 ? 1 : 0]);
          evalBlock(blk, false, true, true);
        }
      }
    }
  }

      // Pre-prune locally inside worker using (latBin x slipBin) grid + top niches
  if (out.length <= 64) return out;
  const keep = new Set();
  for (const c of out) if (c.isRef || c.finished) keep.add(c);
  // 1. Best candidate in EVERY (latBin, slipBin, hdgBin) cell + EVERY latBin by centerScore!
  const bestCellScore = new Map();
  const bestCellCenter = new Map();
  const bestLatCenter = new Map();
  for (const c of out) {
    const key = `${c.latBin}:${c.slipBin}:${c.hdgBin}`;
    if (!bestCellScore.has(key) || c.score > bestCellScore.get(key).score) bestCellScore.set(key, c);
    if (!bestCellCenter.has(key) || c.centerScore > bestCellCenter.get(key).centerScore) bestCellCenter.set(key, c);
    if (!bestLatCenter.has(c.latBin) || c.centerScore > bestLatCenter.get(c.latBin).centerScore) bestLatCenter.set(c.latBin, c);
  }
  for (const c of bestCellScore.values()) keep.add(c);
  for (const c of bestCellCenter.values()) keep.add(c);
  for (const c of bestLatCenter.values()) keep.add(c);
  const addTop = (cmp, k) => {
    const s = out.slice().sort(cmp);
    for (let i = 0; i < Math.min(k, s.length); i++) keep.add(s[i]);
  };
  addTop((a, b) => (b.mimicScore ?? b.anchorScore) - (a.mimicScore ?? a.anchorScore), 18);
  addTop((a, b) => b.centerScore - a.centerScore, 8);
  addTop((a, b) => b.safeCornerScore - a.safeCornerScore, 8);
  addTop((a, b) => b.anchorScore - a.anchorScore, 10);
  addTop((a, b) => b.score - a.score, 14);
  addTop((a, b) => b.rawProgScore - a.rawProgScore, 8);
  addTop((a, b) => b.exProgScore - a.exProgScore, 6);
  addTop((a, b) => b.energyProgScore - a.energyProgScore, 10);

  const kept = [...keep];
  if (lookaheadTicks <= 0) return kept;

  // Post-prune 3-policy survival shield: a state is alive iff at least ONE of
  // {road-follow, hard-Left, hard-Right} survives `lookaheadTicks` without crashing!
  // Never falsely kills inside-corner lines, yet prunes doomed wall-bound cars 128ms before impact!
  const survived = [];
  for (const c of kept) {
    if (c.isRef || c.finished) { survived.push(c); continue; }
    let ok = false;
    for (const mode of [0, 1, 2]) {
      s.restoreCheckpoint(c.ckpt);
      const cr0 = c.ckpt.hardCrashes;
      const ar0 = c.ckpt.autoResets ?? 0;
      let hit = false;
      for (let l = 0; l < lookaheadTicks; l++) {
        let smL = mode, drL = 0;
        if (mode === 0) {
          const vL = s.vehicle, bL = vL.body;
          const spdL = Math.hypot(bL.linearVelocity.x, bL.linearVelocity.z) * 3.6;
          const samp = s.world.sampleRoute(vL, Math.max(16, Math.min(34, spdL * 0.13)));
          if (samp.sampled) {
            const dx = samp.point.x - bL.position.x, dz = samp.point.z - bL.position.z;
            const vH = Math.atan2(bL.linearVelocity.x, bL.linearVelocity.z);
            const des = Math.atan2(dx, dz);
            const err = Math.atan2(Math.sin(des - vH), Math.cos(des - vH));
            smL = err > 0.03 ? 1 : err < -0.03 ? 2 : 0;
          }
        }
        const lr = s.stepStructuredAction({ steerMode: smL, driftHeld: drL, shortBoostTap: 0, boostPulse: 0, exPulse: 0 });
        if (lr.hardCrashes > cr0 || s.summary().autoResets > ar0) { hit = true; break; }
        if (lr.finished) break;
      }
      if (!hit) { ok = true; break; }
    }
    if (ok) survived.push(c);
  }
  return survived.length ? survived : kept.slice(0, 8);
}

parentPort.on('message', async (msg) => {
  try {
    if (msg.type === 'expand') {
      const results = await expandSlice(msg);
      parentPort.postMessage({ type: 'expandResult', reqId: msg.reqId, results });
    }
  } catch (err) {
    parentPort.postMessage({ type: 'error', reqId: msg.reqId, message: err.stack || err.message });
  }
});
