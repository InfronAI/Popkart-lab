import { planId as id } from '../../core/scoring.mjs';
// Enumerate all combinations of the final-lap sectors carried by the faster donor.
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readJson, atomicJson } from '../../../../apps/training-lab/src/storage.mjs';
import { raceHighway, corners } from '../../core/highway-driving.mjs';
const dir = path.resolve('results/highway-evolution/live');
const compose = process.argv[2] === 'compose';
const cross = process.argv[2] === 'cross';
assert.ok(!process.argv[2] || compose || cross);
const [referenceFile, singleDonor, sectorList, seed] = process.argv.slice(3);
if (cross) assert.ok(referenceFile && singleDonor && sectorList && seed);
const src = readJson(
  path.join(
    dir,
    cross ? referenceFile : compose ? 'reviews/b2330dc2eb373c1100cb/report.json' : 'entry-speed-ef58b5812b89d3194650.json',
  ),
);
const parent = src.candidate ?? src;
const stages = cross ? sectorList.split(',').map(Number) : compose ? [32, 35] : [33, 35, 36];
assert.ok(stages.length > 0 && stages.every((k,i) => Number.isInteger(k) && k >= 0 &&
  k < 2 * corners.length && (!i || k > stages[i-1])));
const donorFiles = cross ? [singleDonor] : compose
  ? ['ring-grip-24a080780873e8446654.json', 'finish-approach-6286d249fc1e1d5428c3.json']
  : ['donor-911558844a484b712544.json'];
const donors = donorFiles.map((f) => readJson(path.join(dir, f)).candidate);
const development = [
  0, 0.54, -0.26, 1.89, 1.037, -1.31, 0.87, -1.6175, 1.3415, -1.94321, -0.97346, -0.00371, 0.3153,
];
if (compose) development.push(-1.43712073, -1.6205722, -0.5923135, 0.3091323);
if (cross) development.push(-1.77967889, -0.437698, -0.97493125, -0.163769, -0.65898291);
const fresh = Array.from({ length: 47 }, (_, i) => {
  if (!cross) return ((compose ? -198631 : -196892) + 8511 * i) / 100000;
  const jitter = createHash('sha256').update(seed + '/' + i).digest().readUInt32BE() / 2 ** 32;
  return Number((-2 + 4 * (i + jitter) / 47).toFixed(8));
});
assert.ok(fresh.every((x) => !development.includes(x)));
const middle = (v) => v.toSorted((a, b) => a - b)[Math.floor(v.length / 2)];
async function run(plan, offset) {
  const r = await raceHighway(plan, offset);
  return {
    offset,
    timeMs: r.timeMs,
    completed: r.completed,
    collisions: r.collisions,
    tail: r.sectors
      .slice(stages[0])
      .map(({ key, ms, duration, contacts }) => ({ key, ms, duration, contacts })),
    lapEnds: r.lapEnds,
  };
}
const trials = [];
for (let mask = 0; mask < 2 ** stages.length; mask++) {
  const selected = stages.filter((_, i) => mask & (1 << i));
  const plan = parent.plan.map((g, i) =>
    selected.includes(i) ? (donors[stages.indexOf(i)] ?? donors[0]).plan[i] : g,
  );
  const rows = [];
  for (const offset of development) rows.push(await run(plan, offset));
  const times = rows.map((r) => r.timeMs);
  trials.push({
    selected,
    id: id(plan),
    plan,
    rows,
    failed: rows.filter((r) => !r.completed).length,
    contacts: rows.reduce((n, r) => n + r.collisions, 0),
    score: middle(times), worstMs: Math.max(...times),
  });
}
const winner = trials.toSorted(
  (a, b) => a.failed - b.failed || a.contacts - b.contacts || a.score - b.score || a.worstMs - b.worstMs,
)[0];
const paired = [];
for (const offset of fresh) {
  const base = await run(parent.plan, offset),
    selected = await run(winner.plan, offset);
  assert.equal(base.tail[0].ms, selected.tail[0].ms);
  paired.push({ offset, base, selected });
}
const prefix = cross ? 'cross-' + createHash('sha256').update(seed).digest('hex').slice(0,8) + '-' : compose ? 'ring-tail-' : 'finish-';
atomicJson(path.join(dir, prefix + winner.id + '.json'), {
  version: src.version,
  parent: parent.id,
  sourceGeneration: src.sourceGeneration ?? src.generation,
  donor: compose ? donors.map((d) => d.id) : donors[0].id,
  stages,
  ...(cross && { seed }),
  development,
  fresh,
  trials: trials.map(({ plan, ...trial }) => trial),
  selected: winner.selected,
  candidate: { id: winner.id, plan: winner.plan, sample: await raceHighway(winner.plan, 0) },
  paired,
});
console.log(
  winner.id,
  winner.selected.map((i) => corners[i % corners.length].name),
);
