// Use the current vehicle position to verify the measured clearance before a one-shot correction.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { readJson, atomicJson } from '../../../apps/training-lab/src/storage.mjs';
import { raceHighway } from '../core/highway-driving.mjs';

const [dir, candidateFile, seed, countArg, minArg, maxArg] = process.argv.slice(2);
const source = readJson(candidateFile),
  before = readJson(path.join(dir, 'reviews', source.parent, 'report.json'));
const { candidate, key } = source,
  rule = candidate.plan[key].wallSteer;
const count = Number(countArg),
  min = Number(minArg),
  max = Number(maxArg);
assert.ok(Number.isSafeInteger(count) && count > 0 && min < max);
const rows = [];
for (let i = 0; i < count; i++) {
  const u =
    createHash('sha256')
      .update(seed + '/' + i)
      .digest()
      .readUInt32BE() /
    2 ** 32;
  const offset = Number((min + ((max - min) * (i + u)) / count).toFixed(8));
  const old = await raceHighway(before.plan, offset, true),
    next = await raceHighway(candidate.plan, offset, true);
  const sector = old.row.sectors[key];
  assert.equal(next.row.sectors[key].ms, sector.ms);
  const checks = next.wallChecks.filter((c) => c.key === key);
  assert.equal(checks.length, 1);
  const { ms, clearance, applied, lateralSpeed } = checks[0];
  assert.ok(ms >= sector.ms && ms < sector.ms + sector.duration);
  assert.equal(applied, clearance <= rule.within &&
    (rule.minLateralSpeed === undefined || lateralSpeed >= rule.minLateralSpeed));
  if (!applied) {
    assert.deepEqual(old.keys, next.keys);
    assert.deepEqual(old.replay.poses, next.replay.poses);
    assert.deepEqual(old.row, next.row);
  }
  const brief = (r) => ({
    timeMs: r.timeMs,
    completed: r.completed,
    collisions: r.collisions,
    sectorMs: r.sectors[key].duration,
    contacts: r.sectors.filter((s) => s.contacts).map((s) => s.key),
  });
  rows.push({
    offset,
    entryKmh: sector.speed,
    clearance,
    ...(lateralSpeed !== undefined && { lateralSpeed }),
    ms,
    applied,
    previous: brief(old.row),
    candidate: brief(next.row),
  });
}
const output = path.join(dir, 'wall-audit-' + candidate.id + '-' + seed + '.json');
atomicJson(output, {
  previous: before.id,
  candidate: candidate.id,
  rule,
  key,
  seed,
  count,
  min,
  max,
  rows,
});
console.log(output, rows.filter((r) => r.applied).length);
