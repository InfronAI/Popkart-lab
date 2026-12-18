import { planId as hash } from '../../core/scoring.mjs';
// Test whether a rare correction also saves time on wider approaches to the same bend.
import assert from 'node:assert/strict';
import path from 'node:path';
import { atomicJson, readJson } from '../../../../apps/training-lab/src/storage.mjs';
import { raceHighway } from '../../core/highway-driving.mjs';
const [dir, file] = process.argv.slice(2);
const source = readJson(file),
  root = readJson(path.join(dir, 'reviews', source.parent, 'report.json')),
  key = source.key;
const fixed = [0, 0.54, -0.26, 1.89, -0.133, 1.037, 0.87, -1.31, -1.54, -1.6175, 1.3415];
const offsets = [...new Set([...fixed, ...source.offsets, ...[-1.79, -1.23, -0.425, 0.23, 1.439]])];
const brief = ({ completed, timeMs, collisions }) => ({ completed, timeMs, collisions });
const base = [];
for (const offset of offsets) base.push(brief(await raceHighway(root.plan, offset)));
const median = (v) => {
  const xs = v.toSorted((a, b) => a - b);
  return (xs[Math.floor((xs.length - 1) / 2)] + xs[Math.floor(xs.length / 2)]) / 2;
};
const arms = [],
  trials = [];
for (const arm of source.trials.filter((t) => source.finalists.includes(t.id))) {
  const p = root.plan.with(key, { ...root.plan[key], wallSteer: { ...arm.edit, within: 45 } });
  const outcomes = [];
  for (const offset of offsets) {
    const { row, wallChecks } = await raceHighway(p, offset, true),
      c = wallChecks.find((c) => c.key === key);
    assert.equal(c.applied, arm.edit.minLateralSpeed === undefined || c.lateralSpeed >= arm.edit.minLateralSpeed);
    outcomes.push({ offset, clearance: c.clearance, ...brief(row) });
  }
  arms.push({ edit: arm.edit, outcomes });
  const bounds = new Set(outcomes.map((o) => Math.ceil(o.clearance * 10) / 10));
  for (const within of bounds) {
    const edit = { ...arm.edit, within };
    const rows = outcomes.map((r, i) => (r.clearance <= within ? r : base[i]));
    const v = rows.map((r, i) => base[i].timeMs - r.timeMs);
    if (rows.some((r, i) => !r.completed || r.collisions > base[i].collisions)) continue;
    const collisionIdx = offsets.indexOf(source.offsets[0]);
    if (rows[collisionIdx].collisions || v[collisionIdx] <= 0) continue;
    const fixedSaved = v.slice(0, fixed.length);
    const fixedWorst = Math.max(...rows.slice(0, fixed.length).map((r) => r.timeMs));
    const originalWorst = Math.max(...base.slice(0, fixed.length).map((r) => r.timeMs));
    if (fixedWorst > originalWorst || median(fixedSaved) < 0) continue;
    trials.push({
      edit,
      median: median(v),
      fixedMedian: median(fixedSaved),
      fixedWorst,
      worst: Math.max(...rows.map((r) => r.timeMs)),
      loss: Math.min(...v),
      mean: v.reduce((a, b) => a + b, 0) / v.length,
      rows: rows.map(brief),
    });
  }
}
const choices = trials.filter(
  (t) => t.fixedMedian > 0 || t.fixedWorst < Math.max(...base.slice(0, fixed.length).map((r) => r.timeMs)),
);
choices.sort((a, b) => b.median - a.median || a.worst - b.worst || b.mean - a.mean || b.loss - a.loss);
const best = choices[0];
let candidate;
if (best) {
  const plan = root.plan.with(key, { ...root.plan[key], wallSteer: best.edit });
  for (const [i, offset] of offsets.entries())
    assert.deepEqual(brief(await raceHighway(plan, offset)), best.rows[i]);
  candidate = { id: hash(plan), plan, sample: await raceHighway(plan, 0) };
}
atomicJson(path.join(dir, 'wall-distance-' + root.id + '-' + (candidate?.id ?? 'none') + '.json'), {
  version: source.version,
  parent: root.id,
  sourceGeneration: root.generation,
  key,
  offsets,
  fixed,
  base,
  arms,
  trials,
  ...(candidate && { candidate }),
});
console.log(candidate?.id, best?.edit, best?.median);
