// Record native release and pedal ordering for two frozen plans on an untouched stratified grid.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { atomicJson, readJson } from '../../../apps/training-lab/src/storage.mjs';
import { corners, raceHighway } from '../core/highway-driving.mjs';

const [beforeFile, afterFile, seed] = process.argv.slice(2);
assert.match(seed, /^[a-z0-9-]+$/);
const load = (file) => {
  const d = readJson(file);
  return d.candidate ?? d;
};
const before = load(beforeFile),
  after = load(afterFile),
  key = corners.length + 7;
assert.deepEqual(before.plan.with(key, after.plan[key]), after.plan);
async function run(plan, offset) {
  const { row, replay } = await raceHighway(plan, offset, true);
  const s = row.sectors[key],
    end = s.ms + s.duration;
  const releases = replay.stockEvents.releases.map((t) => t - 16).filter((t) => t >= s.ms && t < end);
  const brakes = replay.controls.samples
    .filter(([start, stop, mask]) => stop > s.ms && start < end && mask & 2)
    .map(([start, stop]) => [Math.max(s.ms, start) - s.ms, Math.min(stop, end) - s.ms]);
  return {
    timeMs: row.timeMs,
    completed: row.completed,
    collisions: row.collisions,
    entryMs: s.ms,
    entryKmh: s.speed,
    exitKmh: s.exitSpeed,
    bridgeMs: s.duration,
    slopeMs: row.sectors[key + 1].duration,
    releases: releases.map((t) => t - s.ms),
    brakes,
    ex: replay.controls.exceedAttempts
      .filter((e) => e.outcome === 'activated' && e.timeMs >= s.ms && e.timeMs < end)
      .map((e) => e.timeMs - s.ms),
  };
}
const count = 101,
  rows = [];
for (let i = 0; i < count; i++) {
  const draw =
    createHash('sha256')
      .update(seed + '/' + i)
      .digest()
      .readUInt32BE() /
    2 ** 32;
  const offset = Number((-2 + (4 * (i + draw)) / count).toFixed(8));
  const previous = await run(before.plan, offset),
    candidate = await run(after.plan, offset);
  assert.equal(previous.entryMs, candidate.entryMs);
  assert.equal(previous.entryKmh, candidate.entryKmh);
  rows.push({ offset, previous, candidate });
}
const out = path.join(path.dirname(afterFile), 'bridge-release-audit-' + after.id + '-' + seed + '.json');
atomicJson(out, { seed, before: before.id, after: after.id, rows });
console.log(out, rows.length);
