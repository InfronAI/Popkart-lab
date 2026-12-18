import { parentPort, workerData } from 'node:worker_threads';
import {
  createFastSim,
  buildReferenceProfile,
  scoreTrajectory,
  evaluateFidelity,
} from './i5gs-teacher-solver.mjs';
import {
  buildGoldenTable,
  runClosedLoopTeacher,
} from './i5gs-closed-loop-teacher.mjs';

const { profile, dualAuto, endStation, evalOpts, controllerParams } = workerData;

const sim = await createFastSim({ profile, dualAuto });
const ref = buildReferenceProfile(sim.road, endStation);

parentPort.on('message', msg => {
  const { batchId, tasks, offsets, useClosedLoop = true } = msg;
  const results = new Array(tasks.length);

  for (let i = 0; i < tasks.length; i++) {
    const { id, keys } = tasks[i];
    // Evaluate offset=0 first (fast reject if base trajectory crashes!)
    const baseRes = sim.runSequence(keys, {
      startOffset: 0,
      captureTrace: true,
      stopAtGate: (x0, z0, x1, z1, t0, t1) => ref.gate.detect(x0, z0, x1, z1, t0, t1),
    });
    if (baseRes.crashes > 0 || !baseRes.gateHit) {
      results[i] = {
        id,
        valid: false,
        cleanCount: 0,
        totalCrashes: baseRes.crashes + 10,
        worstScore: 1e9,
        meanScore: 1e9,
      };
      continue;
    }

    const goldenReport = { keys: keys.slice(0, baseRes.gateHit.tick + 2), startOffset: 0 };
    const golden = useClosedLoop ? buildGoldenTable(goldenReport, sim, ref) : null;

    let cleanCount = 0;
    let totalCrashes = 0;
    let scoreSum = 0;
    let worstScore = -Infinity;
    let timeSum = 0;
    let maxTime = 0;
    let posRmseSum = 0;
    let firstCrashTickMin = Infinity;

    for (const off of offsets) {
      let res;
      if (off === 0) {
        res = baseRes;
      } else if (useClosedLoop) {
        res = runClosedLoopTeacher(sim, ref, golden, {
          startOffset: off,
          maxTicks: keys.length + 40,
          params: controllerParams,
        }).result;
      } else {
        res = sim.runSequence(keys, {
          startOffset: off,
          captureTrace: true,
          stopAtGate: (x0, z0, x1, z1, t0, t1) => ref.gate.detect(x0, z0, x1, z1, t0, t1),
        });
      }

      const sc = scoreTrajectory(res, ref, evalOpts);
      totalCrashes += res.crashes;
      if (res.crashes === 0 && res.gateHit) {
        cleanCount++;
        timeSum += res.gateHit.ms;
        if (res.gateHit.ms > maxTime) maxTime = res.gateHit.ms;
      } else {
        const crashFrame = res.trace.find(f => f.crashes > 0);
        if (crashFrame && crashFrame.tick < firstCrashTickMin) firstCrashTickMin = crashFrame.tick;
      }
      scoreSum += sc;
      if (sc > worstScore) worstScore = sc;
      const fid = evaluateFidelity(res, ref);
      posRmseSum += fid.posRmse;
    }

    const n = offsets.length;
    results[i] = {
      id,
      valid: true,
      cleanCount,
      totalOffsets: n,
      totalCrashes,
      meanScore: scoreSum / n,
      worstScore,
      meanTimeMs: cleanCount > 0 ? timeSum / cleanCount : null,
      maxTimeMs: cleanCount > 0 ? maxTime : null,
      meanPosRmse: posRmseSum / n,
      firstCrashTickMin: Number.isFinite(firstCrashTickMin) ? firstCrashTickMin : null,
      baseTimeMs: baseRes.gateHit.ms,
      baseGateTick: baseRes.gateHit.tick,
      baseExitKph: baseRes.gateHit.kph,
      baseStock: baseRes.gateHit.stock,
    };
  }

  parentPort.postMessage({ batchId, results });
});

parentPort.postMessage({ ready: true });
