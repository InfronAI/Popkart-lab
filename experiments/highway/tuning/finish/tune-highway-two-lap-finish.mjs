import { planId as hash } from '../../core/scoring.mjs';
// Compare the same entry-line change on either lap or both, keeping the lap transition in the simulation.
import assert from 'node:assert/strict';
import path from 'node:path';
import { corners, raceHighway } from '../../core/highway-driving.mjs';
import { atomicJson, readJson } from '../../../../apps/training-lab/src/storage.mjs';

const [lab, file, firstArg, secondArg] = process.argv.slice(2);
const ref = readJson(file);
const offsets = [...new Set([Number(firstArg), Number(secondArg), 0, -1.6175, 1.89, 0.54, -0.26,
  -0.133, 1.037, 0.87, -1.31, -1.54, 1.3415, -0.01219294, -1.49343986, -0.37902914])];
assert.ok(offsets.every(Number.isFinite));
const keys = [corners.length - 2, 2 * corners.length - 2];
assert.equal(hash(ref.plan), ref.id);
assert.ok(keys.every(key => ref.plan[key].entryLine === 0 && !ref.plan[key].fastLine));
const brief = r => ({
  offset: r.offset, completed: r.completed, timeMs: r.timeMs, collisions: r.collisions,
  lapMs: r.lapEnds[0], contacts: r.sectors.filter(s => s.contacts).map(s => s.key),
  entryKmh: keys.map(key => r.sectors[key].speed),
});
const baseline = [];
for (const offset of offsets) baseline.push(brief(await raceHighway(ref.plan, offset)));
assert.ok(baseline[0].contacts.includes(keys[0] + 1) && baseline[1].contacts.includes(keys[1] + 1));
function rank(rows) {
  const delta = rows.map((r, i) => r.timeMs - baseline[i].timeMs);
  return [
    rows.filter(r => !r.completed).length,
    rows.filter((r,i) => r.collisions > baseline[i].collisions).length,
    rows.reduce((n,r) => n + r.collisions, 0),
    delta.toSorted((a,b) => a-b)[Math.floor(delta.length / 2)],
    Math.max(...rows.map(r => r.timeMs)),
    delta.reduce((a,b) => a+b, 0),
  ];
}
function order(a,b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}
const trials = [], plans = new Map();
for (const entryLine of [0.5, 1, 1.125, 1.25, 1.5, 2, 2.5]) {
  for (const minKmh of [0, 185, 185.5, 189]) {
    for (const laps of [[1], [2], [1,2]]) {
      const plan = structuredClone(ref.plan);
      for (const lap of laps) {
        const key = keys[lap - 1];
        if (minKmh) plan[key].fastLine = { fromCorner: key % corners.length, minKmh, entryLine };
        else plan[key].entryLine = entryLine;
      }
      const id = hash(plan), rows = [];
      plans.set(id, plan);
      for (const offset of offsets.slice(0,3)) rows.push(brief(await raceHighway(plan,offset)));
      trials.push({ id, laps, entryLine, minKmh, rows, rank: rank(rows) });
    }
  }
}
const finalists = [];
for (const laps of [[1,2], [1], [2]]) {
  const signatures = new Set();
  for (const trial of trials.filter(t => String(t.laps) === String(laps)).sort((a,b) => order(a.rank,b.rank))) {
    const sig = JSON.stringify(trial.rows.map(r => [r.timeMs,r.contacts,r.lapMs]));
    if (signatures.has(sig)) continue;
    signatures.add(sig);
    finalists.push(trial);
    if (signatures.size === 4) break;
  }
}
for (const t of finalists) {
  for (const offset of offsets.slice(3)) t.rows.push(brief(await raceHighway(plans.get(t.id),offset)));
  t.rank = rank(t.rows);
}
const best = finalists.toSorted((a,b) => order(a.rank,b.rank))[0];
let candidate;
if (order(best.rank, rank(baseline)) < 0) {
  const plan = plans.get(best.id);
  candidate = { id: best.id, plan, sample: await raceHighway(plan,0) };
}
const out = path.join(lab, 'two-lap-finish-' + ref.id + '.json');
atomicJson(out, { parent: ref.id, version: ref.version, sourceGeneration: ref.generation,
  offsets, baseline, trials, finalists: finalists.map(t => t.id), candidate });
console.log(out, candidate?.id, best.laps, best.entryLine, best.minKmh, best.rank);
