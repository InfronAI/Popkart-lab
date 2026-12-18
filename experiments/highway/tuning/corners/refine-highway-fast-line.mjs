import { planId as digest } from '../../core/scoring.mjs';
// Fit only the high-speed steering branch. Normal entries retain the original controls.
import assert from 'node:assert/strict';
import path from 'node:path';
import { atomicJson, readJson } from '../../../../apps/training-lab/src/storage.mjs';
import { raceHighway, corners } from '../../core/highway-driving.mjs';
const dir = path.resolve('results/highway-evolution/live');
const source = readJson(path.join(dir, 'entry-speed-ef58b5812b89d3194650.json'));
const reference = readJson(path.join(dir, 'reviews', source.parent, 'report.json'));
const parent = source.candidate,
  left = corners.length + 12,
  ring = left + 1;
const hot = source.trainingRows.filter((r) => r.applied).map((r) => r.offset);
const remaining = source.trainingRows.filter((r) => r.applied && r.collisions).map((r) => r.offset);
const probe = [...new Set([...remaining, hot[0]])];
assert.ok(probe.length >= 2);
const makePlan = (look, deadband) =>
  parent.plan.map((g, i) => {
    if (i === left) return { ...g, fastLine: { ...g.fastLine, look } };
    if (i === ring) return { ...g, fastLine: { ...g.fastLine, deadband } };
    return g;
  });
const trials = [];
const cache = new Map();
async function run(plan, offsets) {
  const id = digest(plan),
    rows = [];
  for (const offset of offsets) {
    const key = id + '/' + offset;
    if (!cache.has(key)) {
      const r = await raceHighway(plan, offset);
      assert.ok(r.sectors[ring].fastLine.applied);
      cache.set(key, {
        offset,
        timeMs: r.timeMs,
        collisions: r.collisions,
        completed: r.completed,
        contacts: r.sectors.filter((s) => s.contacts).map((s) => s.key),
      });
    }
    rows.push(cache.get(key));
  }
  return rows;
}
function score(rows) {
  const t = rows.map((r) => r.timeMs).sort((a, b) => a - b);
  return [
    rows.filter((r) => !r.completed).length,
    rows.reduce((n, r) => n + r.collisions, 0),
    t.at(-1),
    t.reduce((a, b) => a + b, 0),
  ];
}
function order(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}
for (const factor of [0.55, 0.7, 0.85, 1, 1.15]) {
  for (const deadband of [0.003, 0.008, 0.016, 0.032, 0.06]) {
    const look = reference.plan[left].look * factor,
      plan = makePlan(look, deadband);
    const rows = await run(plan, probe);
    trials.push({ look, deadband, id: digest(plan), probe: rows, score: score(rows) });
  }
}
const diverse = new Set();
const finalists = trials
  .toSorted((a, b) => order(a.score, b.score))
  .filter((t) => {
    const sig = JSON.stringify(t.probe.map((r) => [r.timeMs, r.collisions]));
    if (diverse.has(sig)) return false;
    diverse.add(sig);
    return true;
  })
  .slice(0, 6);
const incumbent = trials.find((t) => t.id === parent.id);
assert.ok(incumbent);
if (!finalists.includes(incumbent)) finalists.push(incumbent);
for (const f of finalists) {
  f.rows = await run(makePlan(f.look, f.deadband), hot);
  f.fullScore = score(f.rows);
}
const winner = finalists.toSorted((a, b) => order(a.fullScore, b.fullScore))[0];
const plan = makePlan(winner.look, winner.deadband);
const central = await raceHighway(plan, 0);
assert.equal(central.timeMs, reference.row.timeMs);
const result = {
  version: source.version,
  parent: parent.id,
  sourceGeneration: source.sourceGeneration,
  cut: source.cut,
  hot,
  probe,
  trials,
  runs: cache.size + 1,
  candidate: { id: digest(plan), plan, sample: central },
  winner: { look: winner.look, deadband: winner.deadband, fullScore: winner.fullScore },
};
atomicJson(path.join(dir, 'fast-line-' + result.candidate.id + '.json'), result);
console.log(result.candidate.id, result.winner, result.runs);
