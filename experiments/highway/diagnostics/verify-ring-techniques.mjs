import { planId } from '../core/scoring.mjs';
// Verify both collision-free development choices on speed-selected and ordinary grids.
import assert from 'node:assert/strict';
import path from 'node:path';
import { readJson, atomicJson } from '../../../apps/training-lab/src/storage.mjs';
import { raceHighway, corners } from '../core/highway-driving.mjs';

const dir = path.resolve('results/highway-evolution/live');
const ref = readJson(path.join(dir, 'reviews/8b5f99b9127b73966857/report.json'));
const train = readJson(path.join(dir, 'ring-techniques-' + ref.id + '.json'));
const ring = corners.length + 13;
const edits = [train.best, { technique: 'grip' }];
const version = readJson(new URL('../search/highway-checkpoint-upgrades.json', import.meta.url))[ref.version];
assert.ok(version);
const ordinary = Array.from({ length: 27 }, (_, i) => (-196726 + 15051 * i) / 100000);
const groups = ['range', 'nearby'].map((name) =>
  readJson(path.join(dir, 'ring-entries-' + name + '-' + ref.id + '.json')),
);
const cache = new Map();
const baseline = async (offset) => {
  if (!cache.has(offset)) cache.set(offset, await raceHighway(ref.plan, offset));
  return cache.get(offset);
};
const brief = (r) => ({
  timeMs: r.timeMs,
  completed: r.completed,
  collisions: r.collisions,
  ring: r.sectors[ring],
  contacts: r.sectors.filter((s) => s.contacts).map((s) => s.key),
});
for (const edit of edits) {
  const plan = ref.plan.map((g, i) => (i === ring ? { ...g, fastLine: { ...g.fastLine, ...edit } } : g));
  const id = planId(plan);
  const paired = [];
  for (const group of [...groups, { mode: 'ordinary', rows: ordinary.map((offset) => ({ offset })) }]) {
    for (const entry of group.rows) {
      const original = await baseline(entry.offset),
        candidate = await raceHighway(plan, entry.offset);
      if (entry.stamp)
        assert.equal(
          entry.stamp,
          [candidate.sectors[ring - 1].ms, candidate.sectors[ring - 1].speed.toFixed(5)].join('/'),
        );
      assert.deepEqual(candidate.sectors.slice(0, ring), original.sectors.slice(0, ring));
      if (!candidate.sectors[ring].fastLine.applied) assert.deepEqual(candidate, original);
      paired.push({
        group: group.mode,
        offset: entry.offset,
        previous: brief(original),
        candidate: brief(candidate),
      });
    }
  }
  const proofs = [];
  for (const applied of [false, true]) {
    const offset = paired.find((p) => p.candidate.ring.fastLine.applied === applied).offset;
    const a = await raceHighway(plan, offset, true);
    const expected = applied ? ref.plan.map((g, i) => (i === ring ? { ...g, ...edit } : g)) : ref.plan;
    const b = await raceHighway(expected, offset, true);
    assert.deepEqual(a.keys, b.keys);
    for (const k of ['poses', 'controls', 'result', 'collisionSounds', 'stockEvents'])
      assert.deepEqual(a.replay[k], b.replay[k]);
    proofs.push({ applied, offset, frames: a.replay.poses.length });
  }
  const sample = await raceHighway(plan, 0);
  atomicJson(path.join(dir, 'ring-branch-' + id + '.json'), {
    version,
    sourceGeneration: ref.generation,
    parent: ref.id,
    edit,
    groups: groups.map((x) => ({ name: x.mode, screened: x.screened, duplicate: x.duplicate })),
    proofs,
    paired,
    candidate: { id, plan, sample },
  });
  console.log(id, edit, proofs);
}
