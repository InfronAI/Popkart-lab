import { raceRank as rank } from '../../core/scoring.mjs';
import { planId as id } from '../../core/scoring.mjs';
// Search the two bends before the finish while preserving the independently verified prefix.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { readJson, atomicJson } from '../../../../apps/training-lab/src/storage.mjs';
import { raceHighway, corners } from '../../core/highway-driving.mjs';
const dir = path.resolve('results/highway-evolution/live');
const extend = process.argv[2] === 'extend';
const approach = process.argv[2] === 'approach';
assert.ok(!process.argv[2] || extend || approach || process.argv[2] === 'finish');
const supplied = process.argv[3];
if (supplied) assert.match(supplied, /^[0-9a-f]{20}$/);
const referenceId =
  supplied ??
  (approach ? 'b015a915a3b9f164b43b' : extend ? '7fdec659cf6b4f1dec24' : '8b5f99b9127b73966857');
const source = readJson(path.join(dir, 'reviews', referenceId, 'report.json'));
const dev = [0, 0.54, -0.26, 1.89, 0.87, -1.31, -1.6175, 1.3415, -1.94321, 0.3153, 1.037];
const fresh = Array.from({ length: 43 }, (_, i) => {
  if (!supplied) return ((approach ? -198763 : extend ? -198413 : -197896) + 9357 * i) / 100000;
  const draw =
    createHash('sha256')
      .update(['finish-recheck', supplied, process.argv[2], i].join('/'))
      .digest()
      .readUInt32BE() /
    2 ** 32;
  return Number((-2 + (4 * (i + draw)) / 43).toFixed(8));
});
assert.ok(fresh.every((x) => !dev.includes(x)));
const last = 2 * corners.length - 1;
const keys = approach ? [last - 2, last - 3] : extend ? [last, last - 1, last - 2] : [last, last - 1];
const cache = new Map();
const median = (xs) => xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)];
async function results(plan, offsets) {
  const digest = id(plan),
    rows = [];
  for (const offset of offsets) {
    const key = digest + '/' + offset;
    if (!cache.has(key)) {
      const r = await raceHighway(plan, offset);
      cache.set(key, {
        offset,
        timeMs: r.timeMs,
        completed: r.completed,
        collisions: r.collisions,
        tail: r.sectors.slice(keys.at(-1)),
      });
    }
    rows.push(cache.get(key));
  }
  return rows;
}
function order(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}
let plan = source.plan;
const stages = [];
for (const key of keys) {
  const baseline = await results(plan, dev);
  const g = plan[key];
  const edits = [{}];
  for (const grip of approach
    ? [0.75, 1, 1.25, 1.6]
    : extend
      ? [1.25, 1.8, 3.2, 8]
      : [0.85, 1.15, 1.5, 1.8])
    for (const brake of approach ? [0.45, 0.65, 0.9, 1.1] : [0.8, 1.25, 2.1])
      edits.push({ grip: g.grip * grip, brake: g.brake * brake });
  for (const coastBand of [0, 3, 7, 13]) edits.push({ coastBand });
  const trials = [];
  for (const edit of edits) {
    const p = plan.map((gene, i) => (i === key ? { ...gene, ...edit } : gene));
    const screen = await results(p, dev.slice(0, 3));
    for (const [i, r] of screen.entries()) {
      assert.equal(r.tail[key - keys.at(-1)].ms, baseline[i].tail[key - keys.at(-1)].ms);
      assert.equal(r.tail[key - keys.at(-1)].speed, baseline[i].tail[key - keys.at(-1)].speed);
    }
    trials.push({ edit, p, screen, rank: rank(screen) });
  }
  const distinct = new Set();
  const choices = trials
    .toSorted((a, b) => order(a.rank, b.rank))
    .filter((t) => {
      const sig = JSON.stringify(t.screen.map((r) => [r.timeMs, r.collisions]));
      if (distinct.has(sig)) return false;
      distinct.add(sig);
      return true;
    })
    .slice(0, 4);
  let best = { p: plan, score: rank(baseline), edit: {} };
  for (const trial of choices) {
    trial.rows = await results(trial.p, dev);
    trial.score = rank(trial.rows);
    if (
      order(trial.score, best.score) < 0 &&
      median(trial.rows.map((r, i) => r.timeMs - baseline[i].timeMs)) < 0
    )
      best = trial;
  }
  stages.push({ key, baseline, selected: best.edit, trials: trials.map(({ p, ...t }) => t) });
  plan = best.p;
  console.log(key, best.edit, best.score);
}
const paired = [];
for (const offset of fresh) {
  const [previous] = await results(source.plan, [offset]),
    [candidate] = await results(plan, [offset]);
  assert.equal(previous.tail[0].ms, candidate.tail[0].ms);
  paired.push({ offset, previous, candidate });
}
const candidate = { id: id(plan), plan, sample: await raceHighway(plan, 0) };
atomicJson(
  path.join(
    dir,
    (approach ? 'finish-approach-' : extend ? 'finish-extend-' : 'finish-pedals-') +
      (supplied ? supplied + '-' : '') +
      candidate.id +
      '.json',
  ),
  {
    version: source.version,
    sourceGeneration: source.generation,
    parent: source.id,
    dev,
    fresh,
    stages,
    runs: cache.size + 1,
    paired,
    candidate,
  },
);
console.log(candidate.id, cache.size + 1);
