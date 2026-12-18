// Replay native keys and align road position, wall sensors and inputs at the physics tick.
import assert from 'node:assert/strict';
import path from 'node:path';
import { readJson, atomicJson } from '../../../apps/training-lab/src/storage.mjs';
import { traceWallApproach } from '../core/highway-wall-approach.mjs';

const [directory, sourcePath, candidatePath, keyArg, ...offsetArgs] = process.argv.slice(2);
const source = readJson(sourcePath);
const other = readJson(candidatePath);
const key = Number(keyArg);
assert.ok(Number.isInteger(key) && key >= 0 && key < source.plan.length);
assert.equal(other.parent, source.id);
const offsets = offsetArgs.map(Number);
assert.ok(offsets.length && offsets.every(Number.isFinite));
const runs = [];
for (const offset of offsets) {
  for (const { id, plan } of [source, other.candidate]) {
    runs.push({ offset, id, ...(await traceWallApproach(plan, offset, key)) });
  }
}
const file = path.join(
  directory,
  'wall-trace-' + source.id + '-' + other.candidate.id + '-' + key + '.json',
);
atomicJson(file, { reference: source.id, candidate: other.candidate.id, key, offsets, runs });
console.log(file);
