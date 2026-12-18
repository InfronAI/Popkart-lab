import { raceRank as rank, compareRanks as compare } from '../../core/scoring.mjs';
import { planId as digest } from '../../core/scoring.mjs';
// Compare bridge and long-slope inputs on complete races, retaining separate development and fresh grids.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { raceHighway, corners } from '../../core/highway-driving.mjs';
import { readJson, atomicJson } from '../../../../apps/training-lab/src/storage.mjs';

const [sourceFile, stage, mode] = process.argv.slice(2);
const dir = path.resolve('results/highway-evolution/live');
const source = readJson(sourceFile);
const base = source.candidate ?? source;
const stages = ['left', 'right', 'slope'];
assert.ok(stages.includes(stage));
assert.ok(!mode || mode === 'first' || (mode === 'fine' && stage === 'right'));
const leftKey = (mode === 'first' ? 0 : corners.length) + 6;
const key = leftKey + stages.indexOf(stage);
const g = base.plan[key];
assert.equal(digest(base.plan), base.id);
const training = [
  -1.69629467, 0, -0.08491401, 0.54, -0.163769, 1.89, -1.77967889, -0.65898291, 0.87, -0.26, -1.87954895,
  1.037, 1.3415, -1.31, -1.6175,
];
const fresh = Array.from({ length: 33 }, (_, i) => {
  const draw =
    createHash('sha256')
      .update('bridge-slope-v1/' + base.id + '/' + stage + '/' + (mode ? mode + '/' : '') + i)
      .digest()
      .readUInt32BE() /
    2 ** 32;
  return Number((-2 + (4 * (i + draw)) / 33).toFixed(8));
});
assert.ok(fresh.every((v) => !training.includes(v)));
let edits;
if (mode === 'fine') {
  edits = [12, 16, 18, 20, 22, 24, 26, 28, 32].flatMap((nitroAfter) => [
    { nitroAfter },
    { nitroAfter, coastBand: 3 },
  ]);
} else if (stage === 'right') {
  edits = [10, 20, 30, 40, 55, 75].flatMap((nitroAfter) => [{ nitroAfter }, { nitroAfter, ex: false }]);
  edits.push(
    { ex: false },
    { coastBand: 5 },
    { coastBand: 10 },
    { grip: g.grip * 1.25 },
    { grip: g.grip * 1.4, coastBand: 6 },
    { look: g.look * 0.85 },
    { boost: 0.12 },
  );
} else if (stage === 'left') {
  edits = [64, 96, 128, 192].flatMap((hold) => [
    { technique: 'single', hold },
    { technique: 'drag', hold },
  ]);
  edits.push(
    { technique: 'grip' },
    { technique: 'link', hold: 96 },
    { lead: -15 },
    { lead: 32 },
    { line: g.line - 1.5 },
    { line: g.line + 1.5 },
    { coastBand: 5 },
    { ex: true },
  );
} else {
  edits = [
    { technique: 'grip' },
    { technique: 'single', hold: 64 },
    { technique: 'drag', hold: 96, lead: -15 },
    { coastBand: 0 },
    { coastBand: 12 },
    { grip: g.grip * 1.3 },
    { grip: g.grip * 1.65 },
    { grip: g.grip * 2 },
    { line: g.line - 1.5 },
    { line: g.line + 1.5 },
    { look: g.look * 0.85 },
    { look: g.look * 1.15 },
    { ex: false },
    { nitroAfter: 30 },
    { nitroAfter: 70 },
    { boost: 0.08 },
  ];
}
const cache = new Map();
async function run(plan, offsets) {
  const rows = [];
  for (const offset of offsets) {
    const k = digest(plan) + '/' + offset;
    if (!cache.has(k)) {
      const r = await raceHighway(plan, offset);
      cache.set(k, {
        offset,
        timeMs: r.timeMs,
        completed: r.completed,
        collisions: r.collisions,
        approach: r.sectors
          .slice(leftKey, leftKey + 3)
          .map((s) => ({
            ms: s.ms,
            speed: s.speed,
            duration: s.duration,
            exitSpeed: s.exitSpeed,
            drifts: s.drifts,
            sprays: s.sprays,
          })),
        contacts: r.sectors.filter((s) => s.contacts).map((s) => s.key),
      });
    }
    rows.push(cache.get(k));
  }
  return rows;
}
const median = (xs) => xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)];
const reference = await run(base.plan, training);
const trials = [];
for (const edit of edits) {
  const plan = base.plan.with(key, { ...g, ...edit });
  const rows = await run(plan, training.slice(0, 5));
  trials.push({ edit, id: digest(plan), plan, rows, rank: rank(rows) });
}
const seen = new Set();
const finalists = trials
  .toSorted((a, b) => compare(a.rank, b.rank))
  .filter((t) => {
    const s = JSON.stringify(t.rows.map((r) => [r.timeMs, r.collisions]));
    if (seen.has(s)) return false;
    seen.add(s);
    return true;
  })
  .slice(0, 5);
let winner = { id: base.id, plan: base.plan, rank: rank(reference), edit: {} };
for (const t of finalists) {
  t.rows = await run(t.plan, training);
  t.rank = rank(t.rows);
  for (const [i, r] of t.rows.entries()) {
    const j = key - leftKey;
    assert.equal(r.approach[j].ms, reference[i].approach[j].ms);
    assert.equal(r.approach[j].speed, reference[i].approach[j].speed);
  }
  if (compare(t.rank, winner.rank) < 0 && median(t.rows.map((r, i) => reference[i].timeMs - r.timeMs)) >= 0)
    winner = t;
}
const a = await run(base.plan, fresh),
  b = await run(winner.plan, fresh);
const paired = a.map((previous, i) => ({ previous, candidate: b[i] }));
atomicJson(
  path.join(
    dir,
    'bridge-slope-' + stage + (mode ? '-' + mode : '') + '-' + base.id + '-' + winner.id + '.json',
  ),
  {
    version: source.version,
    sourceGeneration: source.sourceGeneration ?? source.generation,
    parent: base.id,
    key,
    reference,
    trials: trials.map(({ plan, ...t }) => t),
    edit: winner.edit,
    paired,
    runs: cache.size + 1,
    candidate: { id: winner.id, plan: winner.plan, sample: await raceHighway(winner.plan, 0) },
  },
);
console.log(stage, winner.id, winner.edit, cache.size + 1);
