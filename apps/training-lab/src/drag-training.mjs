import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { dataDirectory } from './user-context.mjs';
import { runCorner, trainEntries, testEntries } from './bend-course.mjs';
import { chooseFollowup } from './repeat-training.mjs';
import { loadBendBase } from './bend-base.mjs';
import { atomicJson } from './storage.mjs';

export function slideControl(choose, record = false, initialCrashes = 0) {
  let choice,
    releaseMs,
    sign,
    ended = false,
    duration = 0,
    distance = 0,
    lastX,
    lastZ;
  const samples = [];
  return {
    release(state, t) {
      choice = choose(state);
      releaseMs = t;
      sign = Math.sign(state.lateral);
      lastX = state.x;
      lastZ = state.z;
    },
    steer(mask, age) {
      const p = choice?.plan;
      if (!p || age >= p.steerMs) return mask;
      // All variants release Shift. They differ only in the steering applied after release.
      const right = age % p.period < p.rightMs;
      return (mask & ~12) | (right ? 8 : 0);
    },
    sample(v, t, mask) {
      const rt = v.runtime,
        angle =
          (180 / Math.PI) * Math.atan2(sign * rt.localRightSpeed, Math.max(0.001, rt.localForwardSpeed));
      const sliding =
        v.wheels.grounded && !(mask & 16) && rt.resultCrashCount === initialCrashes && angle >= 10 && rt.localForwardSpeed > 0;
      if (record) samples.push([t, angle, rt.localRightSpeed, v.wheels.grounded]);
      if (!sliding) ended = true;
      if (!ended) {
        duration += 16;
        distance += Math.hypot(v.body.position.x - lastX, v.body.position.z - lastZ);
      }
      lastX = v.body.position.x;
      lastZ = v.body.position.z;
    },
    result() {
      return { choice, releaseMs, duration, distance, ...(record && { samples }) };
    },
  };
}
const plans = [
  null,
  ...[160, 320, 480, 640, 800].flatMap((steerMs) =>
    [0, 32, 64, 128].map((rightMs) => ({ steerMs, period: 128, rightMs })),
  ),
];
const goals = ['practice', 'charge', 'pace'];

export async function trainDrag(id, baseId, onProgress = () => {}) {
  const out=path.join(dataDirectory(),'bend-training',id);
  const {parent,line,frozen}=loadBendBase(baseId);
  const model = {
    format: 'kart-drag-knn-v1',
    plans,
    neighbors: 3,
    scales: { speed: 25, lateral: 12, turn: 0.3, holdMs: 160, x: 4, z: 8 },
    samples: [],
  };

  async function run(entry, choose, record = false) {
    const slide = slideControl(choose, record);
    const r = await runCorner(line, entry, (_, obs) => frozen.pick(obs, true), record, undefined, slide);
    const { choice, releaseMs, duration, distance, samples } = slide.result();
    const metrics = {
      exit: r.exit,
      ms: r.ms,
      kmh: r.kmh,
      collisions: r.collisions,
      accepted: r.accepted,
      short: r.boosts.length > 0,
      charge: 100 * (r.refills + r.gaugeAtExit - r.gaugeAtEntry),
      refills: r.refills,
      duration,
      distance,
      releaseMs,
      state: r.releaseState,
      ...choice,
    };
    if (record) {
      r.replay.controls.source = 'bend-skill-policy';
      r.replay.controls.skillEntry = entry;
      r.replay.controls.skillSection = 'drag';
      r.replay.controls.skillDecisions = [...r.decisions];
      if (choice)
        r.replay.controls.skillDecisions.push({ phase: 4, ms: releaseMs, state: r.releaseState, ...choice });
      r.replay.controls.slideSamples = samples;
      r.replay.controls.slideDuration = duration;
    }
    return { gate: r.gate, metrics, replay: r.replay };
  }
  const checkpoint = (i) =>
    onProgress({ mode: 'drag', iteration: i, total: trainEntries.length + testEntries.length });
  const rows = [];
  try {
    for (const [i, entry] of trainEntries.entries()) {
      const base = (await run(entry, () => ({ plan: null }))).metrics;
      if (base.state) {
        const scores = { practice: [], charge: [], pace: [] };
        for (const [a, plan] of plans.entries()) {
          const v = a ? (await run(entry, () => ({ plan }))).metrics : base;
          const timing = (base.ms - v.ms) / 1000;
          const valid = v.exit && v.accepted === 1;
          scores.practice.push(valid ? (v.duration - base.duration) / 1000 : -10);
          scores.charge.push(valid ? (v.charge - base.charge) / 100 : -10);
          scores.pace.push(valid ? timing : -10);
        }
        model.samples.push({ entry, state: base.state, scores });
      }
      checkpoint(i + 1);
    }
    for (const [i, entry] of testEntries.entries()) {
      const row = { entry },
        central = entry.speed === 185 && entry.offset === 0;
      for (const goal of ['single', ...goals]) {
        const r = await run(
          entry,
          (state) => {
            const pick = goal === 'single' ? { action: 0 } : chooseFollowup(model, state, goal);
            return { ...pick, plan: plans[pick.action], goal };
          },
          central,
        );
        row[goal] = r.metrics;
        if (goal === 'single') row.gate = r.gate;
        if (
          JSON.stringify(r.gate) !== JSON.stringify(row.gate) ||
          JSON.stringify(r.metrics.state) !== JSON.stringify(row.single.state) ||
          row.single.releaseMs !== r.metrics.releaseMs
        )
          throw Error('Drag drift inconsistency before key release');
        if (central) atomicJson(path.join(out, 'drag-' + goal + '.json'), r.replay);
      }
      rows.push(row);
      checkpoint(trainEntries.length + i + 1);
    }
  } finally {
    frozen.dispose();
  }
  const report = {
    id,
    kind: 'drag',
    version: 1,
    track: parent.track,
    vehicle: parent.vehicle,
    baseId,
    baseSeed: parent.seed,
    baseCheckpoint: 'imitation-16',
    referenceHash: parent.referenceHash,
    model,
    rows,
    completedAt: new Date().toISOString(),
  };
  atomicJson(path.join(out, 'report.json'), report);
  return report;
}
if (parentPort && workerData?.kind === 'drag')
  await trainDrag(workerData.id, workerData.baseId, (p) => parentPort.postMessage(p));
