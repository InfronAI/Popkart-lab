// Estimate how often the conditional ring input helps on starts stratified across the full grid.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { atomicJson, readJson } from '../../../apps/training-lab/src/storage.mjs';
import { corners, raceHighway } from '../core/highway-driving.mjs';

const [referenceFile, candidateFile, seed] = process.argv.slice(2);
assert.ok(seed && /^[a-z0-9-]+$/.test(seed));
const readPlan = (file) => {
  const d = readJson(file);
  return d.candidate ?? d;
};
const reference = readPlan(referenceFile),
  candidate = readPlan(candidateFile);
const index = corners.length + 13;
const inactive = (plan) =>
  plan.map((gene, i) => {
    if (i < index || i > index + 2) return gene;
    const { fastLine, ...base } = gene;
    return base;
  });
assert.deepEqual(inactive(reference.plan), inactive(candidate.plan));
const gate = reference.plan[index].fastLine;
for (const plan of [reference.plan, candidate.plan]) {
  assert.ok(plan[index].fastLine);
  for (const gene of plan.slice(index, index + 3)) {
    if (!gene.fastLine) continue;
    for (const field of ['fromCorner', 'minKmh']) assert.equal(gene.fastLine[field], gate[field]);
  }
}
// Additional conditional stages add metadata even when their inputs are identical.
const physical = (r) => ({ ...r, sectors: r.sectors.map(({ fastLine, ...rest }) => rest) });
const describe = (r) => ({
  completed: r.completed,
  collisions: r.collisions,
  timeMs: r.timeMs,
  ringContacts: r.sectors[index].contacts,
  exitKmh: r.sectors[index].exitSpeed,
});
const rows = [];
const count = 160;
for (let i = 0; i < count; i++) {
  const jitter =
    createHash('sha256')
      .update(seed + '/' + i)
      .digest()
      .readUInt32BE() /
    2 ** 32;
  const offset = Number((-2 + (4 * (i + jitter)) / count).toFixed(8));
  const old = await raceHighway(reference.plan, offset);
  const ring = old.sectors[index],
    active = ring.fastLine.applied;
  // Record every start. Replay all active starts plus one ordinary control per 16 bins.
  const row = {
    offset,
    active,
    upstreamKmh: ring.fastLine.measured,
    entryKmh: ring.speed,
    previous: describe(old),
  };
  if (active || i % 16 === 0) {
    const next = await raceHighway(candidate.plan, offset);
    assert.equal(next.sectors[index].fastLine.applied, active);
    assert.equal(next.sectors[index].speed, ring.speed);
    assert.deepEqual(next.sectors.slice(0, index), old.sectors.slice(0, index));
    if (!active) assert.deepEqual(physical(next), physical(old));
    row.candidate = describe(next);
  }
  rows.push(row);
}
const output = path.join(path.dirname(candidateFile), 'ring-audit-' + candidate.id + '-' + seed + '.json');
atomicJson(output, { seed, reference: reference.id, candidate: candidate.id, rows });
console.log(output, rows.filter((r) => r.active).length, 'active of', count);
