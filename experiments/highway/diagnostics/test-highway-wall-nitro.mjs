// Replay a near-wall release and two different reasons to keep the original inputs.
import assert from 'node:assert/strict';
import { readJson } from '../../../apps/training-lab/src/storage.mjs';
import { corners, raceHighway } from '../core/highway-driving.mjs';
import { traceWallApproach } from '../core/highway-wall-approach.mjs';

const { plan } = readJson('results/highway-evolution/live/verified/duels/72cdf2dca1b3c8946a45.json');
const key = corners.length + 7;
const incident = -0.45447224;
const trace = await traceWallApproach(plan, incident, key);
const rule = trace.wallNitro;
assert.deepEqual(rule, { side: 1, within: 11, after: 26 });
const gene = plan[key];
const candidate = plan.with(key, { ...gene, wallNitro: rule, fastLine: { ...gene.fastLine, wallNitro: null } });

const before = await raceHighway(plan, incident, true);
const after = await raceHighway(candidate, incident, true);
const firstChange = before.keys.findIndex((value, i) => JSON.stringify(value) !== JSON.stringify(after.keys[i]));
assert(firstChange >= 0);
assert.equal(before.keys[firstChange], 1 | 8 | 32 | 64);
assert.equal(after.keys[firstChange], 1 | 8 | 64);
const pulseMs = firstChange * 16;
const release = run => run.replay.stockEvents.releases.find(ms => ms >= pulseMs + 16);
assert.equal(release(before), pulseMs + 16);
assert(release(after) > release(before));
assert(after.row.completed && before.row.completed);
assert.equal(before.row.sectors[key].contacts, 1);
assert.equal(after.row.collisions, 0);
assert(after.row.timeMs < before.row.timeMs);

for (const [offset, reason] of [[-1.9810308, 'clearance'], [1.79135373, 'station']]) {
  const original = await raceHighway(plan, offset, true);
  const local = await traceWallApproach(plan, offset, key);
  const station = local.nitroStations[0];
  const frame = local.frames.find(f => f.station - corners[key % corners.length].start === station);
  assert.equal(original.row.sectors[key].fastLine.applied, false);
  if (reason === 'clearance') assert(station < rule.after && frame.walls[6] > rule.within);
  else assert(station >= rule.after && frame.walls[6] <= rule.within);
  const next = await raceHighway(candidate, offset, true);
  assert.deepEqual(next.keys, original.keys);
  assert.deepEqual(next.row, original.row);
}

const reference = readJson('results/highway-evolution/live/verified/duels/e130a5717855a1b7cacd.json').plan;
const bridge = reference[key];
const armed = reference.with(key, {
  ...bridge,
  wallNitro: { side: 1, within: 11, after: 36, armBefore: 26 },
  fastLine: { ...bridge.fastLine, wallNitro: null },
});
for (const [offset, early] of [[-1.67023954, true], [-0.47424159, false]]) {
  const original = await raceHighway(reference, offset, true);
  const next = await raceHighway(armed, offset, true);
  const local = await traceWallApproach(armed, offset, key);
  if (early) {
    assert.equal(original.row.sectors[key].contacts, 1);
    assert.equal(next.row.collisions, 0);
    assert(next.row.timeMs < original.row.timeMs);
    assert(local.nitroStations[0] >= 36 && local.nitroStations[0] < 37);
  } else {
    assert(local.nitroStations[0] >= 26 && local.nitroStations[0] < 27);
    assert.deepEqual(next.keys, original.keys);
  }
}
