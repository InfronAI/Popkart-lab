import { planId } from '../../core/scoring.mjs';
// Pair the collision-tested hot ring branch with faster native pedal inputs at the finish.
import assert from 'node:assert/strict';
import path from 'node:path';
import { readJson, atomicJson } from '../../../../apps/training-lab/src/storage.mjs';
import { raceHighway, corners } from '../../core/highway-driving.mjs';
const dir = path.resolve('results/highway-evolution/live');
const finish = readJson(process.argv[2] ?? path.join(dir, 'finish-pedals-7fdec659cf6b4f1dec24.json'));
const ring = readJson(path.join(dir, 'ring-branch-1ad6a1e3db65fb69fbc0.json'));
const root = readJson(path.join(dir, 'reviews/8b5f99b9127b73966857/report.json'));
const key = corners.length + 13;
const plan = finish.candidate.plan.map((g, i) => (i === key ? ring.candidate.plan[i] : g));
assert.deepEqual(finish.candidate.plan.slice(0, key + 1), root.plan.slice(0, key + 1));
assert.deepEqual(ring.candidate.plan.slice(key + 1), root.plan.slice(key + 1));
const digest = planId(plan);
const groups = ['range', 'nearby'].map((name) => ({
  name,
  offsets: ring.paired.filter((p) => p.group === name).map((p) => p.offset),
}));
groups.push({
  name: 'fresh',
  offsets: Array.from({ length: 53 }, (_, i) => (-194328 + 7526 * i) / 100000),
});
const rows = [];
for (const group of groups) {
  for (const offset of group.offsets) {
    const prev = await raceHighway(finish.candidate.plan, offset),
      next = await raceHighway(plan, offset);
    assert.deepEqual(prev.sectors.slice(0, key), next.sectors.slice(0, key));
    const active = next.sectors[key].fastLine.applied;
    if (!active) assert.deepEqual(next, prev);
    rows.push({
      group: group.name,
      offset,
      active,
      entryKmh: next.sectors[key].fastLine.measured,
      previous: { timeMs: prev.timeMs, completed: prev.completed, collisions: prev.collisions },
      candidate: {
        timeMs: next.timeMs,
        completed: next.completed,
        collisions: next.collisions,
        contacts: next.sectors.filter((s) => s.contacts).map((s) => s.key),
      },
    });
  }
}
const sample = await raceHighway(plan, 0);
atomicJson(path.join(dir, 'ring-finish-' + digest + '.json'), {
  version: ring.version,
  sourceGeneration: finish.sourceGeneration,
  parent: finish.candidate.id,
  ring: ring.candidate.id,
  rows,
  candidate: { id: digest, plan, sample },
});
console.log(digest, sample.timeMs);
