import { raceRank as rank } from '../../core/scoring.mjs';
import { planId as digest } from '../../core/scoring.mjs';
// Optimize the hot grip branch without changing inputs on normal approaches.
import assert from 'node:assert/strict';
import path from 'node:path';
import { readJson, atomicJson } from '../../../../apps/training-lab/src/storage.mjs';
import { raceHighway, corners } from '../../core/highway-driving.mjs';
const dir = path.resolve('results/highway-evolution/live');
const source = readJson(path.join(dir, 'ring-finish-a7f50f2916805ec4d087.json'));
const training = readJson(path.join(dir, 'ring-techniques-8b5f99b9127b73966857.json')).hot;
const key = corners.length + 13;
const median = (v) => v.toSorted((a, b) => a - b)[Math.floor(v.length / 2)];
const cache = new Map();
async function run(plan, offsets) {
  const id = digest(plan),
    rows = [];
  for (const offset of offsets) {
    const k = id + '/' + offset;
    if (!cache.has(k)) {
      const r = await raceHighway(plan, offset),
        e = r.sectors[key];
      cache.set(k, {
        offset,
        timeMs: r.timeMs,
        completed: r.completed,
        collisions: r.collisions,
        entryMs: e.ms,
        entryKmh: e.speed,
        active: e.fastLine.applied,
        contacts: r.sectors.filter((s) => s.contacts).map((s) => s.key),
      });
    }
    rows.push(cache.get(k));
  }
  return rows;
}
function compare(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}
let plan = source.candidate.plan;
const g = plan[key],
  stages = [];
const options = [
  [
    { line: g.line - 3 },
    { line: g.line - 1.5 },
    { line: g.line + 1.5 },
    { entryLine: -2 },
    { entryLine: 2 },
    { entryLine: 4 },
  ],
  [
    { look: g.look * 0.65 },
    { look: g.look * 0.85 },
    { look: g.look * 1.15 },
    { deadband: 0.003 },
    { deadband: 0.04 },
  ],
  [
    { grip: g.grip * 0.8, brake: g.brake * 0.7 },
    { grip: g.grip * 1.3, brake: g.brake * 0.8 },
    { grip: g.grip * 1.6 },
    { brake: g.brake * 1.5 },
    { nitroAfter: 80 },
    { coastBand: 6 },
  ],
];
for (const edits of options) {
  const initial = await run(plan, training);
  const trials = [];
  for (const edit of edits) {
    const p = plan.map((gene, i) =>
      i === key ? { ...gene, fastLine: { ...gene.fastLine, ...edit } } : gene,
    );
    const rows = await run(p, training.slice(0, 5));
    assert.ok(
      rows.every(
        (r, i) => r.active && r.entryMs === initial[i].entryMs && r.entryKmh === initial[i].entryKmh,
      ),
    );
    trials.push({ p, edit, probe: rows, score: rank(rows) });
  }
  const seen = new Set();
  const finalists = trials
    .toSorted((a, b) => compare(a.score, b.score))
    .filter((t) => {
      const sig = JSON.stringify(t.probe.map((r) => [r.timeMs, r.collisions]));
      if (seen.has(sig)) return false;
      seen.add(sig);
      return true;
    })
    .slice(0, 3);
  let best = { p: plan, edit: null, score: rank(initial) };
  for (const t of finalists) {
    t.rows = await run(t.p, training);
    t.score = rank(t.rows);
    if (compare(t.score, best.score) < 0) best = t;
  }
  stages.push({ initial, selected: best.edit, trials: trials.map(({ p, ...x }) => x) });
  plan = best.p;
}
const paired = [];
for (const group of ['range', 'nearby']) {
  const offsets = readJson(path.join(dir, 'ring-entries-' + group + '-8b5f99b9127b73966857.json')).rows.map(
    (r) => r.offset,
  );
  const old = await run(source.candidate.plan, offsets),
    fresh = await run(plan, offsets);
  for (let i = 0; i < offsets.length; i++)
    paired.push({ group, offset: offsets[i], previous: old[i], candidate: fresh[i] });
}
const sample = await raceHighway(plan, 0);
assert.deepEqual(sample, source.candidate.sample);
const id = digest(plan);
atomicJson(path.join(dir, 'ring-grip-' + id + '.json'), {
  version: source.version,
  parent: source.candidate.id,
  sourceGeneration: source.sourceGeneration,
  training,
  stages,
  runs: cache.size + 1,
  paired,
  candidate: { id, plan, sample },
});
console.log(
  id,
  stages.map((s) => s.selected),
  cache.size + 1,
);
