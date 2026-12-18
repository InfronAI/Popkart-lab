import { planId } from '../../core/scoring.mjs';
// Restore the reference first lap while retaining all of a candidate's second-lap inputs.
import assert from 'node:assert/strict';
import path from 'node:path';
import { readJson, atomicJson } from '../../../../apps/training-lab/src/storage.mjs';
import { corners, raceHighway } from '../../core/highway-driving.mjs';

const [firstFile, secondFile, gridFile, duelFile] = process.argv.slice(2);
const first = readJson(firstFile),
  second = readJson(secondFile);
const plan = [...first.plan.slice(0, corners.length), ...second.candidate.plan.slice(corners.length)];
const id = planId(plan);
const grid = readJson(gridFile),
  duel = readJson(duelFile);
const offsets = [
  ...new Set([
    0,
    ...grid.rows.filter((r) => r.collisions).map((r) => r.offset),
    ...duel.fresh.rows.filter((r) => r.candidate.collisions).map((r) => r.offset),
    -0.65898291,
    -1.87954895,
    0.54,
    -0.26,
    1.89,
    0.87,
  ]),
];
const rows = [];
let sample;
for (const offset of offsets) {
  const a = await raceHighway(first.plan, offset);
  const b = await raceHighway(second.candidate.plan, offset);
  const c = await raceHighway(plan, offset);
  assert.equal(a.lapEnds[0], c.lapEnds[0]);
  assert.deepEqual(a.sectors.slice(0, corners.length), c.sectors.slice(0, corners.length));
  const brief = (r) => ({
    timeMs: r.timeMs,
    collisions: r.collisions,
    completed: r.completed,
    contacts: r.sectors.filter((s) => s.contacts).map((s) => s.key),
  });
  rows.push({ offset, reference: brief(a), before: brief(b), candidate: brief(c) });
  if (offset === 0) sample = c;
}
atomicJson(path.join(path.dirname(secondFile), 'lap-cross-' + id + '.json'), {
  version: second.version,
  sourceGeneration: second.donorGeneration ?? second.sourceGeneration,
  parent: second.candidate.id,
  firstLap: first.id,
  rows,
  candidate: { id, plan, sample },
});
console.log(id, rows.length, sample.timeMs);
