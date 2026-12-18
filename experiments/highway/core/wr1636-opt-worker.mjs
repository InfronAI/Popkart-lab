import { parentPort, workerData } from 'node:worker_threads';
import { createWr1636Session } from './wr1636-runtime.mjs';

let session = null;

async function ensureSession() {
  if (!session) {
    session = await createWr1636Session({ laps: 2, startOffset: 0, recordReplay: false, recordEdges: false });
  }
  return session;
}

/**
 * Evaluate a batch of candidate action segments starting from a given checkpoint.
 * Each candidate has:
 *   { id, parentIdx, segActions: [[sm, dr, tap, bo, ex], ...], tailActions: [...], autoDualBoost, autoShortBoost }
 * Runs until targetProgress (and lookaheadProgress if specified) or finish/crash.
 */
async function evaluateBatch(msg) {
  const s = await ensureSession();
  const { checkpoints, candidates, stageTargetProg, lookaheadProg, isFinalStage, maxEvalTicks, maxHardCrashes = 0 } = msg;
  const results = [];

  for (const cand of candidates) {
    const ckpt = checkpoints[cand.parentIdx];
    s.restoreCheckpoint(ckpt);

    const seg = cand.segActions;
    const tail = cand.tailActions || [];
    const totalLen = seg.length + tail.length;
    const executedSeg = [];

    let stageReachTick = -1;
    let stageReachMs = Infinity;
    let stageCkpt = null;
    let lookaheadReachMs = Infinity;
    let lookaheadReached = false;
    let stageProg = s.courseProgress();
    let maxProg = stageProg;
    let aborted = false;
    let prevDualArmed = false;
    let sbUsed = 0, nitroUsed = 0, exUsed = 0;
    let st0Ms = 0, oneSubMs = 0;

    const startTick = ckpt.tickIndex;
    const startHardCr = ckpt.hardCrashes;

    for (let k = 0; k < Math.min(maxEvalTicks, totalLen); k++) {
      const raw = k < seg.length ? seg[k] : tail[k - seg.length];
      let sm = raw[0], dr = raw[1], tap = raw[2], bo = raw[3], ex = raw[4];

      const v = s.vehicle, rt = v.runtime;

      // Smart auto-dual-boost arming: whenever in dualMode===1 and not yet armed (dualBoosterState !== 6), arm cleanly!
      if (cand.autoDualBoost && v.dualBoosterMode() === 1 && rt.dualBoosterState !== 6) {
        if (!prevDualArmed) {
          bo = 1;
          prevDualArmed = true;
        }
      } else if (v.dualBoosterMode() !== 1) {
        prevDualArmed = false;
      }

      // Smart auto-short-boost fill: if b50 > 0 and kart is in st=0 (no boost gap!) or expiring short boost, fire W-tap!
      if (cand.autoShortBoost && !tap && rt.driftLifecycleB50 > 0) {
        if (rt.physicsState === 0 || (rt.physicsState === 2 && rt.driftLifecycleB44 <= 0.04)) {
          tap = 1;
        }
      }

      // Auto endgame nitro spend: near finish (prog > 6600m), if st===0 or st===2 and we have spare nitro slot, fire it!
      if (cand.autoEndgameNitro && !bo && maxProg > 6550) {
        const slots = v.timeAttackSpeedSlots().filter(x => x >= 0).length;
        if (slots > 0 && (rt.physicsState === 0 || rt.physicsState === 2)) {
          bo = 1;
        }
      }

      // Auto endgame EX spend: near finish (prog > 6900m), if EX usable & not active, fire it!
      if (cand.autoEndgameEx && !ex && maxProg > 6850) {
        const exInfo = v.timeAttackTachometerExceed();
        if (exInfo.usable && !exInfo.active) {
          ex = 1;
        }
      }

      const r = s.stepStructuredAction({ steerMode: sm, driftHeld: dr, shortBoostTap: tap, boostPulse: bo, exPulse: ex });
      if (stageCkpt === null) {
        executedSeg.push([sm, dr, tap, bo, ex]);
      }

      if (rt.physicsState === 0) st0Ms += 8;
      if (rt.oneSubstepDrift) oneSubMs += 8;
      if (tap) sbUsed++;
      if (bo) nitroUsed++;
      if (ex) exUsed++;

      if (r.distance > maxProg) maxProg = r.distance;

      // Strict zero-hard-crash guard
      if (r.hardCrashes - startHardCr > maxHardCrashes) {
        aborted = true;
        break;
      }

      // Capture exact checkpoint the moment we cross stageTargetProg
      if (!isFinalStage && stageCkpt === null && r.distance >= stageTargetProg) {
        stageReachTick = k + 1;
        stageReachMs = r.elapsedMs;
        stageProg = r.distance;
        stageCkpt = s.captureCheckpoint();
      }

      if (r.finished) {
        if (stageCkpt === null) {
          stageReachTick = k + 1;
          stageReachMs = r.elapsedMs;
          stageProg = r.distance;
          stageCkpt = s.captureCheckpoint();
        }
        lookaheadReachMs = r.elapsedMs;
        lookaheadReached = true;
        break;
      }

      if (!isFinalStage && lookaheadProg && r.distance >= lookaheadProg) {
        lookaheadReachMs = r.elapsedMs;
        lookaheadReached = true;
        break;
      }
    }

    const sum = s.summary();
    const v = s.vehicle, rt = v.runtime;
    const exitSlots = v.timeAttackSpeedSlots().filter(x => x >= 0).length;
    const exitGauge = v.mainGaugeRatio();
    const exitExRatio = v.timeAttackTachometerGauges().instantRatio;
    const exitSpeedKmh = Math.hypot(v.body.linearVelocity.x, v.body.linearVelocity.z) * 3.6;

    // Position at stage checkpoint for diversity deduplication
    const stageX = stageCkpt ? stageCkpt.body.position.x : v.body.position.x;
    const stageZ = stageCkpt ? stageCkpt.body.position.z : v.body.position.z;

    results.push({
      id: cand.id,
      parentIdx: cand.parentIdx,
      aborted,
      completed: sum.completed,
      finishMs: sum.finishMs,
      hardCrashes: sum.hardCrashes,
      newHardCrashes: sum.hardCrashes - startHardCr,
      chargerGrazes: sum.chargerGrazes,
      stageReached: stageCkpt !== null,
      stageReachTick,
      stageReachMs,
      stageProg,
      lookaheadReached,
      lookaheadReachMs,
      maxProg,
      exitSpeedKmh,
      exitSlots,
      exitGauge,
      exitExRatio,
      exitState: rt.physicsState,
      st0Ms,
      oneSubMs,
      stageX,
      stageZ,
      executedSeg: (stageCkpt !== null && !aborted) ? executedSeg : null,
      stageCkpt: (stageCkpt !== null && !aborted) ? stageCkpt : null,
    });
  }

  return results;
}

parentPort.on('message', async (msg) => {
  try {
    if (msg.type === 'eval') {
      const results = await evaluateBatch(msg);
      parentPort.postMessage({ type: 'evalResult', reqId: msg.reqId, results });
    }
  } catch (err) {
    parentPort.postMessage({ type: 'error', reqId: msg.reqId, message: err.stack || err.message });
  }
});
