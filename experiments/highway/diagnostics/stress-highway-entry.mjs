// Recruit rare high-speed entries using only speed measured upstream of the change.
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readJson, atomicJson } from '../../../apps/training-lab/src/storage.mjs';
import { raceHighway, corners } from '../core/highway-driving.mjs';
const dir = path.resolve('results/highway-evolution/live');
const conditional = readJson(path.join(dir, 'entry-speed-ef58b5812b89d3194650.json'));
const base = readJson(path.join(dir, 'reviews', conditional.parent, 'report.json'));
const group = process.argv[2];
assert.ok(['range', 'nearby'].includes(group));
const rand = (i) =>
  createHash('sha256')
    .update('highway-entry-v1/' + group + '/' + i)
    .digest()
    .readUInt32BE(0) /
  2 ** 32;
const anchors = conditional.trainingRows.filter((r) => r.applied).map((r) => r.offset);
const previous = new Set([
  ...conditional.trainingRows.map((r) => r.offset),
  ...conditional.paired.map((p) => p.offset),
]);
const rows = [];
let triggered = 0;
const key = corners.length + 12;
for (let i = 0; i < 192 && triggered < 12; i++) {
  const offset = Number(
    (group === 'range' ? 4 * rand(i) - 2 : anchors[i % anchors.length] + (rand(i) * 2 - 1) * 0.008).toFixed(
      7,
    ),
  );
  if (previous.has(offset)) continue;
  previous.add(offset);
  const original = await raceHighway(base.plan, offset),
    s = original.sectors[key];
  const brief = (r) => ({
    timeMs: r.timeMs,
    completed: r.completed,
    collisions: r.collisions,
    contactKeys: r.sectors.filter((g) => g.contacts).map((g) => g.key),
  });
  const row = { offset, entryKmh: s.speed, original: brief(original) };
  if (s.speed >= conditional.cut) {
    const b = await raceHighway(conditional.candidate.plan, offset);
    assert.equal(b.sectors[key].fastLine.applied, true);
    assert.equal(b.sectors[key].speed, s.speed);
    row.conditional = brief(b);
    triggered++;
  }
  rows.push(row);
}
atomicJson(path.join(dir, 'entry-stress-' + group + '-' + conditional.candidate.id + '.json'), {
  id: conditional.candidate.id,
  parent: base.id,
  cut: conditional.cut,
  group,
  anchors: group === 'nearby' ? anchors : [],
  limit: 192,
  target: 12,
  triggered,
  rows,
});
console.log(group, triggered, rows.length);
