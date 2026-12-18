import { parentPort, workerData } from 'node:worker_threads';
import {
  createFastSim,
  buildReferenceProfile,
  scoreTrajectory,
  evaluateFidelity,
} from './i5gs-teacher-solver.mjs';

const { vehicleId = 1587, refSource = 'i5gs', profile, dualAuto, endStation, prefixKeys = [], startOffset: initOffset = 0 } = workerData;

const sim = await createFastSim({ vehicleId, profile, dualAuto });
const ref = buildReferenceProfile(sim.road, endStation, { refSource });
const gateFn = (x0, z0, x1, z1, t0, t1, dist) => ref.gate.detect(x0, z0, x1, z1, t0, t1, dist);

// Build exact bit-for-bit prefix checkpoint ONCE per worker (10x-30x speedup on Lap 1 & Lap 2!)
const checkpoint = prefixKeys.length > 0
  ? sim.buildCheckpoint(prefixKeys, { startOffset: initOffset })
  : null;
if (checkpoint?.trace?.length) {
  let h = 0;
  for (const s of checkpoint.trace) {
    const p = ref.projectMonotonic(s.x, s.z, h);
    s._proj = p;
    h = p.idx;
  }
}

parentPort.on('message', msg => {
  const { batchId, tasks, evalOpts = {} } = msg;
  const results = new Array(tasks.length);

  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    const { id, keys, startOffset = 0, lookaheadTicks = 0, lookaheadMask = 1, needFidelity = false } = task;
    const ckpt = checkpoint && startOffset === initOffset && keys.length >= checkpoint.ticks ? checkpoint : null;

    if (lookaheadTicks > 0) {
      const extKeys = keys.slice();
      for (let k = 0; k < lookaheadTicks; k++) extKeys.push(lookaheadMask);
      const extRes = sim.runSequence(extKeys, {
        startOffset,
        captureTrace: true,
        stopAtGate: gateFn,
        checkpoint: ckpt,
      });

      const baseLen = Math.min(keys.length, extRes.trace.length);
      const baseTrace = extRes.trace.slice(0, baseLen);
      const baseEndFrame = baseTrace[baseLen - 1];
      const baseCrashes = baseEndFrame ? baseEndFrame.crashes : extRes.crashes;
      const baseGateHit = extRes.gateHit && extRes.gateHit.tick <= keys.length ? extRes.gateHit : null;
      const baseEnd = baseEndFrame ? {
        ...baseEndFrame,
        progress: extRes.end.progress,
      } : extRes.end;
      const baseRes = {
        ticks: baseLen,
        elapsedMs: baseLen * 16,
        crashes: baseCrashes,
        gateHit: baseGateHit,
        end: baseEnd,
        events: {
          ...extRes.events,
          releases: extRes.events.releases.filter(t => t <= baseLen * 16),
          gains: extRes.events.gains.filter(t => t <= baseLen * 16),
          shortBoosts: extRes.events.shortBoosts.filter(t => t <= baseLen * 16),
          exActivations: (extRes.events.exActivations ?? []).filter(t => t <= baseLen * 16),
        },
        trace: baseTrace,
      };

      const baseProj = ref.projectTraceEnd(baseTrace);
      const baseScore = scoreTrajectory(baseRes, ref, evalOpts);
      const extScore = scoreTrajectory(extRes, ref, evalOpts);
      const score = baseCrashes > 0
        ? baseScore
        : extRes.crashes > baseCrashes
          ? baseScore + 500 + (extRes.crashes - baseCrashes) * 400
          : baseScore * 0.7 + extScore * 0.3;

      results[i] = {
        id,
        score,
        crashes: baseCrashes,
        lookaheadCrashes: extRes.crashes,
        gateHit: baseGateHit,
        end: baseEnd,
        events: baseRes.events,
        arc: baseProj.arc,
        lat: baseProj.lat,
        refIdx: baseProj.idx,
        refSlipDeg: baseProj.point.slipDeg,
        refKph: baseProj.point.kph,
        refAnyNitro: baseProj.point.anyNitro,
        refNearDrift: baseProj.nearDrift,
        ...(needFidelity ? { fidelity: evaluateFidelity(baseRes, ref) } : {}),
      };
      continue;
    }

    const res = sim.runSequence(keys, {
      startOffset,
      captureTrace: true,
      stopAtGate: gateFn,
      checkpoint: ckpt,
    });
    const score = scoreTrajectory(res, ref, evalOpts);
    const proj = ref.projectTraceEnd(res.trace);
    results[i] = {
      id,
      score,
      crashes: res.crashes,
      gateHit: res.gateHit,
      end: res.end,
      events: res.events,
      arc: proj.arc,
      lat: proj.lat,
      refIdx: proj.idx,
      refSlipDeg: proj.point.slipDeg,
      refKph: proj.point.kph,
      refAnyNitro: proj.point.anyNitro,
      refNearDrift: proj.nearDrift,
      ...(needFidelity ? { fidelity: evaluateFidelity(res, ref) } : {}),
    };
  }

  parentPort.postMessage({ batchId, results });
});

parentPort.postMessage({ ready: true });
