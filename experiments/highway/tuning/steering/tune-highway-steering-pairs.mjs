import { raceRank as rank, compareRanks as order } from '../../core/scoring.mjs';
import { planId as digest } from '../../core/scoring.mjs';
// Cross two corner settings and score their effect at the finish of the second lap.
import assert from 'node:assert/strict';
import path from 'node:path';
import { atomicJson, readJson } from '../../../../apps/training-lab/src/storage.mjs';
import { raceHighway } from '../../core/highway-driving.mjs';

const [file, lab, first, second, refinement] = process.argv.slice(2);
const lookSteering = refinement === 'look-steering';
const lineSteering = refinement === 'line-steering';
const previousTrial = lookSteering || lineSteering ? undefined : refinement;
const fields = [lineSteering ? 'line' : lookSteering ? 'look' : 'deadband', 'deadband'];
const source = readJson(file),
  base = source.candidate ?? source;
const keys = [Number(first), Number(second)];
assert.ok(
  keys.every((k) => Number.isSafeInteger(k) && k >= 0 && k < base.plan.length) && keys[0] < keys[1],
);
assert.equal(digest(base.plan), base.id);
const pilot = [-1.84714904, 0, -1.18645548, 1.12989448, 0.54];
const development = [
  ...pilot,
  -1.69629467,
  -0.08491401,
  -0.26,
  1.89,
  1.037,
  -0.163769,
  0.87,
  -1.31,
  1.3415,
  -1.6175,
  0.40160526,
  -1.77967889,
];
if (previousTrial) development.push(-0.133, -1.54);
if (lineSteering) development.push(-1.483421, 1.702846, -0.61234128);
const median = (values) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
const cache = new Map();
async function run(plan, offsets) {
  const id = digest(plan),
    rows = [];
  for (const offset of offsets) {
    const token = id + '/' + offset;
    if (!cache.has(token)) {
      const r = await raceHighway(plan, offset);
      cache.set(token, {
        offset,
        timeMs: r.timeMs,
        completed: r.completed,
        collisions: r.collisions,
        contacts: r.sectors.filter((s) => s.contacts).map((s) => s.key),
        tail: r.sectors
          .slice(keys[0])
          .map(({ ms, speed, duration, exitSpeed }) => ({ ms, speed, duration, exitSpeed })),
      });
    }
    rows.push(cache.get(token));
  }
  return rows;
}
const original = await run(base.plan, development);
const previous = previousTrial ? readJson(previousTrial) : null;
if (previous) assert.deepEqual(previous.keys, keys);
const levels = keys.map((k, i) => {
  if (lineSteering && i === 0) return [-1.5, -0.75, -0.375, 0, 0.375, 0.75, 1.5].map(delta => base.plan[k].line + delta);
  if (lookSteering || lineSteering) {
    const current = base.plan[k][fields[i]] ?? 0.023;
    const values = i === 0
      ? [0.9, 0.95, 1.05, 1.1].map(scale => current * scale)
      : [-0.006, -0.003, 0.003, 0.006].map(delta => Math.max(0.001, current + delta));
    return [current, ...new Set(values)];
  }
  const widths = previous
    ? [-0.004, -0.002, 0, 0.002, 0.004].map((delta) =>
        Number(Math.max(0.001, previous.bands[i] + delta).toFixed(3)),
      )
    : [0.003, 0.006, 0.012, 0.016, 0.023];
  return [...new Set([base.plan[k].deadband ?? 0.023, ...widths])];
});
const trials = [];
for (const a of levels[0])
  for (const b of levels[1]) {
    const bands = [a, b],
      plan = base.plan.slice();
    keys.forEach((k, j) => {
      const field = fields[j];
      if ((plan[k][field] ?? 0.023) !== bands[j]) plan[k] = { ...plan[k], [field]: bands[j] };
    });
    const rows = await run(plan, pilot);
    trials.push({ id: digest(plan), plan, bands, rows, rank: rank(rows) });
  }
const seen = new Set(),
  finalists = trials
    .toSorted((a, b) => order(a.rank, b.rank))
    .filter((t) => {
      const sig = JSON.stringify(t.rows.map((r) => [r.timeMs, r.collisions]));
      if (seen.has(sig)) return false;
      seen.add(sig);
      return true;
    })
    .slice(0, 6);
let winner = trials.find((t) => t.id === base.id);
winner.rows = original;
winner.rank = rank(original);
for (const trial of finalists) {
  trial.rows = await run(trial.plan, development);
  trial.rank = rank(trial.rows);
  for (const [i, r] of trial.rows.entries()) {
    assert.equal(r.tail[0].ms, original[i].tail[0].ms);
    assert.equal(r.tail[0].speed, original[i].tail[0].speed);
  }
  if (
    order(trial.rank, winner.rank) < 0 &&
    median(trial.rows.map((r, i) => original[i].timeMs - r.timeMs)) >= 0
  )
    winner = trial;
}
const sample = await raceHighway(winner.plan, 0);
const out = path.join(
  lab,
  (lookSteering || lineSteering ? refinement + '-pair-' : previous ? 'steering-fine-' : 'steering-pair-') +
    keys.join('-') +
    '-' +
    base.id +
    '-' +
    winner.id +
    '.json',
);
atomicJson(out, {
  parent: base.id,
  version: source.version,
  sourceGeneration: source.generation ?? source.sourceGeneration,
  keys,
  fields,
  levels,
  development,
  original,
  trials: trials.map(({ plan, ...t }) => t),
  runs: cache.size + 1,
  bands: winner.bands,
  candidate: { id: winner.id, plan: winner.plan, sample },
});
console.log(out, winner.bands, sample.timeMs, cache.size + 1);
