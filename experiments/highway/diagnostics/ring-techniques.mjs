import { planId as digest } from '../core/scoring.mjs';
// Compare native steering and drift inputs for the measured high-speed ring entry.
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readJson, atomicJson } from '../../../apps/training-lab/src/storage.mjs';
import { raceHighway, corners } from '../core/highway-driving.mjs';

const dir = path.resolve('results/highway-evolution/live');
const reference = readJson(path.join(dir, 'reviews/8b5f99b9127b73966857/report.json'));
const first = readJson(path.join(dir, 'entry-speed-ef58b5812b89d3194650.json'));
const sampleGroup = (group) =>
  readJson(path.join(dir, 'entry-stress-' + group + '-' + first.candidate.id + '.json'));
const hot = [
  ...new Set([
    ...first.trainingRows.filter((r) => r.applied).map((r) => r.offset),
    ...['range', 'nearby'].flatMap((g) =>
      sampleGroup(g)
        .rows.filter((r) => r.conditional)
        .map((r) => r.offset),
    ),
  ]),
];
const anchor = corners.length + 12,
  ring = anchor + 1;
const stamp = (r) => [r.sectors[anchor].ms, r.sectors[anchor].speed.toFixed(5)].join('/');
const mode = process.argv[2] ?? 'train';
if (mode !== 'train') {
  assert.ok(['range', 'nearby'].includes(mode));
  const used = new Set(),
    training = new Set(hot),
    bound = mode === 'range' ? 2 : 0.025;
  for (const x of first.trainingRows) used.add(x.entryKmh);
  for (const group of ['range', 'nearby'])
    for (const x of sampleGroup(group).rows) if (x.conditional) used.add(x.entryKmh);
  const rows = [];
  let screened = 0,
    duplicate = 0;
  for (let i = 0; i < 280 && rows.length < 12; i++) {
    const rand =
      createHash('sha256')
        .update('ring-input-v2/' + mode + '/' + i)
        .digest()
        .readUInt32BE(0) /
      2 ** 32;
    const offset = Number(
      ((mode === 'range' ? 0 : hot[i % hot.length]) + (2 * rand - 1) * bound).toFixed(8),
    );
    if (training.has(offset)) continue;
    const r = await raceHighway(reference.plan, offset);
    screened++;
    if (!r.sectors[anchor].fastLine.applied) continue;
    if (used.has(r.sectors[anchor].speed)) {
      duplicate++;
      continue;
    }
    used.add(r.sectors[anchor].speed);
    rows.push({
      offset,
      stamp: stamp(r),
      timeMs: r.timeMs,
      collisions: r.collisions,
      completed: r.completed,
    });
  }
  atomicJson(path.join(dir, 'ring-entries-' + mode + '-' + reference.id + '.json'), {
    mode,
    bound,
    screened,
    duplicate,
    rows,
  });
  console.log(mode, screened, rows.length);
  process.exit(0);
}
const cache = new Map();
const brief = (r) => ({
  offset: r.offset,
  timeMs: r.timeMs,
  completed: r.completed,
  collisions: r.collisions,
  entry: stamp(r),
  contacts: r.sectors.filter((s) => s.contacts).map((s) => s.key),
  ring: r.sectors[ring],
});
const baseline = new Map();
for (const x of hot) {
  const r = await raceHighway(reference.plan, x);
  assert.ok(r.sectors[anchor].fastLine.applied);
  baseline.set(x, brief(r));
}
async function run(edit, offsets) {
  const plan = reference.plan.map((g, i) => (i === ring ? { ...g, ...edit } : g));
  const rows = [];
  for (const offset of offsets) {
    const key = digest(plan) + '/' + offset;
    if (!cache.has(key)) {
      const r = brief(await raceHighway(plan, offset));
      assert.equal(r.entry, baseline.get(offset).entry);
      cache.set(key, r);
    }
    rows.push(cache.get(key));
  }
  return rows;
}
function rank(rows) {
  return [
    rows.filter((r) => !r.completed).length,
    rows.reduce((n, r) => n + r.collisions, 0),
    Math.max(...rows.map((r) => r.timeMs)),
    rows.reduce((n, r) => n + r.timeMs, 0),
  ];
}
function order(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}
const collisions = hot.filter((x) => baseline.get(x).collisions);
const screens = [collisions[0], collisions.at(-1), hot.find((x) => !baseline.get(x).collisions)];
const edits = [{}, { technique: 'grip' }];
for (const technique of ['single', 'drag', 'link'])
  for (const lead of [-25, 10, 40])
    for (const hold of [64, 112, 208]) edits.push({ technique, lead, hold });
const trials = [];
for (const edit of edits) {
  const rows = await run(edit, screens);
  trials.push({ edit, screen: rows, score: rank(rows) });
}
const seen = new Set();
const finalists = trials
  .toSorted((a, b) => order(a.score, b.score))
  .filter((t) => {
    const signature = JSON.stringify(
      t.screen.map((r) => [r.timeMs, r.collisions, r.ring.drifts, r.ring.sprays]),
    );
    if (seen.has(signature)) return false;
    seen.add(signature);
    return true;
  })
  .slice(0, 8);
for (const t of trials.slice(0, 2)) if (!finalists.includes(t)) finalists.push(t);
for (const t of finalists) {
  t.rows = await run(t.edit, hot);
  t.fullScore = rank(t.rows);
}
const best = finalists.toSorted((a, b) => order(a.fullScore, b.fullScore))[0];
atomicJson(path.join(dir, 'ring-techniques-' + reference.id + '.json'), {
  version: reference.version,
  parent: reference.id,
  hot,
  screens,
  baseline: [...baseline.values()],
  trials,
  best: best.edit,
  runs: baseline.size + cache.size,
});
console.log(best.edit, best.fullScore, baseline.size + cache.size);
