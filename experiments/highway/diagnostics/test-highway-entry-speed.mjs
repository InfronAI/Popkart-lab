import { planId } from '../core/scoring.mjs';
// Choose a steering threshold from prior entry speeds and verify native branch behaviour.
import assert from 'node:assert/strict';
import path from 'node:path';
import { atomicJson, readJson } from '../../../apps/training-lab/src/storage.mjs';
import { raceHighway, corners } from '../core/highway-driving.mjs';

const dir = path.resolve('results/highway-evolution/live');
const base = readJson(path.join(dir, 'reviews/efa923577212bf98f57f/report.json'));
const trial = readJson(path.join(dir, 'exits-' + base.id + '.json'));
const finalStage = trial.stages.at(-1);
const chosen = finalStage.trials.find(
  (t) => JSON.stringify(t.edit) === JSON.stringify(finalStage.selected),
);
const training = [
  ...trial.stages[0].baseline.map((original, i) => ({ original, selected: chosen.rows[i] })),
  ...trial.paired,
];
const anchor = corners.length + 12,
  ring = anchor + 1;
const entry = (r) => r.sectors.find((s) => s.key === anchor);
const speeds = training.map((p) => entry(p.original).speed).sort((a, b) => a - b);
let gap = 0,
  cut = 0;
for (let i = 1; i < speeds.length; i++) {
  const step = speeds[i] - speeds[i - 1];
  if (step > gap) {
    gap = step;
    cut = 5 * Math.round((speeds[i] + speeds[i - 1]) / 10);
  }
}
const plan = base.plan.map((g, i) => {
  if (i !== anchor && i !== ring) return g;
  const field = i === anchor ? 'look' : 'deadband';
  return {
    ...g,
    fastLine: { fromCorner: anchor % corners.length, minKmh: cut, [field]: trial.candidate.plan[i][field] },
  };
});
const id = planId(plan);
function brief(r) {
  const left = entry(r),
    right = r.sectors.find((s) => s.key === ring);
  return {
    offset: r.offset,
    timeMs: r.timeMs,
    completed: r.completed,
    collisions: r.collisions,
    entryKmh: left.speed,
    applied: left.fastLine?.applied ?? false,
    ringApplied: right.fastLine?.applied ?? false,
    contacts: r.sectors.filter((s) => s.contacts).map((s) => [s.key, s.contacts]),
  };
}
const trainingRows = [];
for (const { original, selected } of training) {
  const expected = entry(original).speed >= cut ? selected : original;
  const r = brief(await raceHighway(plan, original.offset));
  assert.equal(r.entryKmh, entry(original).speed);
  assert.equal(r.applied, entry(original).speed >= cut);
  assert.equal(r.ringApplied, r.applied);
  for (const k of ['timeMs', 'completed', 'collisions']) assert.equal(r[k], expected[k]);
  trainingRows.push(r);
}
const native = [];
for (const applied of [false, true]) {
  const { offset } = trainingRows.find((r) => r.applied === applied);
  const a = await raceHighway(applied ? trial.candidate.plan : base.plan, offset, true);
  const b = await raceHighway(plan, offset, true);
  for (const k of ['poses', 'controls', 'result', 'stockEvents', 'collisionSounds'])
    assert.deepEqual(a.replay[k], b.replay[k]);
  assert.deepEqual(a.keys, b.keys);
  native.push({ offset, applied, frames: b.replay.poses.length });
}
const offsets = Array.from({ length: 57 }, (_, i) => (-197399 + 7022 * i) / 100000);
assert.ok(offsets.every((x) => !trainingRows.some((r) => r.offset === x)));
const paired = [];
for (const offset of offsets) {
  const original = brief(await raceHighway(base.plan, offset)),
    conditional = brief(await raceHighway(plan, offset));
  assert.equal(conditional.entryKmh, original.entryKmh);
  assert.equal(conditional.applied, conditional.ringApplied);
  if (!conditional.applied) assert.deepEqual(conditional, original);
  paired.push({ offset, original, conditional });
}
const candidate = { id, plan, sample: await raceHighway(plan, 0) };
atomicJson(path.join(dir, 'entry-speed-' + id + '.json'), {
  version: readJson(new URL('../search/highway-checkpoint-upgrades.json', import.meta.url))[base.version],
  parent: base.id,
  sourceGeneration: base.generation,
  alternate: trial.candidate.id,
  cut,
  gap,
  native,
  trainingRows,
  paired,
  candidate,
});
console.log(id, cut, gap, native);
