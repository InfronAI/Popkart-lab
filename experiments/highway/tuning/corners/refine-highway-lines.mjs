import { raceRank as score, compareRanks, compareRaces } from '../../core/scoring.mjs';
import { planId as id } from '../../core/scoring.mjs';
// Coordinate search with matched full-race exits and a frozen, separate test grid.
import assert from 'node:assert/strict';
import path from 'node:path';
import { readJson, atomicJson } from '../../../../apps/training-lab/src/storage.mjs';
import { raceHighway, corners } from '../../core/highway-driving.mjs';

const dir = path.resolve(process.argv[2] ?? 'results/highway-evolution/live');
const source = readJson(process.argv[3] ?? path.join(dir, 'search.json'));
const mode = process.argv[4] ?? 'line';
const direction = process.argv[5] ?? 'forward';
assert.ok(['line', 'look-limit'].includes(mode));
assert.ok(['forward', 'reverse'].includes(direction));
const parent = source.candidate ??
  source.elites?.[0] ?? { id: source.id, plan: source.plan, sample: source.row };
assert.equal(parent.plan.length, 2 * corners.length);
const train = [0, -1.5, -0.85, 0.85, 1.5],
  test = [-1.58, -1.2, -0.78, -0.26, 0.33, 0.72, 1.12, 1.58, 1.82];
const median = (xs) => xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)];
const total = (xs) => xs.reduce((a, b) => a + b, 0);
const brief = (r) => ({
  offset: r.offset,
  timeMs: r.timeMs,
  completed: r.completed,
  collisions: r.collisions,
});
async function run(plan, starts) {
  const rows = [];
  for (const offset of starts) rows.push(await raceHighway(plan, offset));
  return rows;
}
let plan = parent.plan,
  rows = await run(plan, train);
const initial = rows;
assert.deepEqual(rows[0], parent.sample);
const trials = [];
const clip = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
function edits(g) {
  if (mode === 'look-limit') {
    const start = g.lookMax ?? 60;
    const limits = new Set([-6, -2, 2, 6].map(delta => clip(start + delta, 40, 80)));
    limits.delete(start);
    return [...limits].map(lookMax => ({ lookMax }));
  }
  return [
    { line: clip(g.line + 2, -4, 10) },
    { line: clip(g.line - 2, -4, 10) },
    { entryLine: clip(g.entryLine + 2, -4, 9) },
    { entryLine: clip(g.entryLine - 2, -4, 9) },
    { look: clip(g.look * 0.88, 0.22, 1.2) },
    { look: clip(g.look * 1.12, 0.22, 1.2) },
    { grip: clip(g.grip * 1.12, 15, 115), brake: clip(g.brake * 1.12, 8, 100) },
    { grip: clip(g.grip * 0.88, 15, 115), brake: clip(g.brake * 0.88, 8, 100) },
  ].filter((edit) => Object.entries(edit).some(([k, v]) => g[k] !== v));
}
const keys = [...plan.keys()];
if (direction === 'reverse') keys.reverse();
for (const key of keys) {
  const options = [],
    gene = plan[key];
  const before = rows[0].sectors[key];
  for (const edit of edits(gene)) {
    const proposal = plan.map((g, i) => (i === key ? { ...g, ...edit } : g));
    const sample = await raceHighway(proposal, 0);
    const sector = sample.sectors.find((s) => s.key === key);
    assert.ok(
      sector &&
        sector.ms === before.ms &&
        sector.speed === before.speed &&
        sector.collisions === before.collisions,
    );
    options.push({ proposal, edit, sample, sector });
  }
  // Test the fastest central-grid candidate and the best local exit of the remainder.
  const ranked = options.toSorted((a, b) => compareRaces(a.sample, b.sample));
  const sectorCost = (p) => p.sector.duration + 180 * p.sector.contacts - 4 * p.sector.exitSpeed;
  const finalists = [ranked[0], ranked.slice(1).toSorted((a, b) => sectorCost(a) - sectorCost(b))[0]];
  let selected;
  for (const e of finalists) {
    e.rows = [e.sample, ...(await run(e.proposal, train.slice(1)))];
    const delta = e.rows.map((r, i) => r.timeMs - rows[i].timeMs);
    if (
      e.rows.every((r) => r.completed) &&
      median(delta) < 0 &&
      compareRanks(score(e.rows), score(selected?.rows ?? rows)) < 0 &&
      total(e.rows.map((r) => r.collisions)) <= total(rows.map((r) => r.collisions))
    )
      selected = e;
  }
  trials[key] = {
    key,
    name: corners[key % corners.length].name,
    lap: Math.floor(key / corners.length) + 1,
    before: rows.map(brief),
    screen: options.map((e) => ({ edit: e.edit, central: brief(e.sample), sector: e.sector })),
    finalists: finalists.map((e) => ({ edit: e.edit, rows: e.rows.map(brief) })),
    selected: selected?.edit ?? null,
  };
  if (selected) {
    plan = selected.proposal;
    rows = selected.rows;
  }
  console.log(key, selected?.edit ?? 'keep', rows[0].timeMs, score(rows));
}
const paired = [];
for (const offset of test) {
  const a = await raceHighway(parent.plan, offset),
    b = await raceHighway(plan, offset);
  paired.push({ parent: a, refined: b });
}
const result = {
  id: id(plan),
  parent: parent.id,
  version: source.version,
  sourceGeneration: source.validation?.generation ?? source.sourceGeneration ?? source.generation,
  train,
  test,
  mode,
  direction,
  initial: initial.map(brief),
  trials,
  candidate: { id: id(plan), plan, sample: rows[0], rows: rows.map(brief), score: score(rows) },
  paired,
};
const prefix = mode === 'line' ? 'lines' : 'look-limit';
const file = path.join(dir, prefix + '-' + parent.id + (direction === 'reverse' ? '-reverse' : '') + '.json');
atomicJson(file, result);
console.log(file);
