import { planId } from '../core/scoring.mjs';
// Run a native steering pulse at bridge entry while the car is still sliding from the previous left.
// Arguments: offsets file, group, shard index, shard count, signed pulse durations in milliseconds (left is negative).
import assert from 'node:assert/strict';
import path from 'node:path';
import { readJson, atomicJson } from '../../../apps/training-lab/src/storage.mjs';
import { raceHighway } from '../core/highway-driving.mjs';

const [offsetFile, group, part, count, ...pulses] = process.argv.slice(2);
const { parent, [group]: cases } = readJson(offsetFile);
const dir = path.dirname(offsetFile), shard = Number(part), shards = Number(count);
assert(cases?.length && pulses.length && Number.isInteger(shards) && shards > 0);
assert(Number.isInteger(shard) && shard >= 0 && shard < shards);
const plan = readJson(path.join(dir, 'verified', 'duels', parent + '.json')).plan;
const key = 26, bridge = plan[key];
assert(bridge.fastLine && !bridge.wallSteer && !bridge.fastLine.wallSteer);
const base = new Map(), summary = [];
for (const label of pulses) {
  const pulse = Number(label);
  assert(Number.isInteger(pulse) && pulse !== 0 && pulse % 16 === 0 && Math.abs(pulse) <= 192);
  const wallSteer = { after: 0, within: 45, minLateralSpeed: 20,
    side: 1, steer: Math.sign(pulse), hold: Math.abs(pulse) };
  const candidate = plan.with(key, { ...bridge, wallSteer, fastLine: { ...bridge.fastLine, wallSteer: null } });
  const id = planId(candidate);
  const data = { id, ids: [label], plan: candidate, rows: [] };
  summary.push(data);
  for (const [i, test] of cases.entries()) {
    if (i % shards !== shard) continue;
    if (!base.has(test.o)) base.set(test.o, await raceHighway(plan, test.o));
    const previous = base.get(test.o), {row, wallChecks} = await raceHighway(candidate, test.o, true);
    assert(previous.completed && row.completed);
    const a = [previous.timeMs, previous.collisions], b = [row.timeMs, row.collisions];
    if (test.a) assert.deepEqual(a, test.a);
    const check = wallChecks.find(w => w.key === key);
    assert.equal(!check, row.sectors[key].fastLine.applied);
    if (!check?.applied) assert.deepEqual(a, b);
    data.rows.push({ o: test.o, a, b, applied: check?.applied ?? false,
      exitKmh: [previous.sectors[key].exitSpeed, row.sectors[key].exitSpeed],
      contacts: row.sectors.filter(s => s.contacts).map(s => [s.key, s.contacts]) });
  }
  const name = 'bridge-countersteer-' + group + '-' + part + '-of-' + count + '-' + pulses.join('_') + '-' + parent + '.json';
  atomicJson(path.join(dir, name), { parent, summary });
}
