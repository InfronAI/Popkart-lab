import { planId } from '../../core/scoring.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readJson, atomicJson } from '../../../../apps/training-lab/src/storage.mjs';
import { corners, raceHighway } from '../../core/highway-driving.mjs';
import { wallCheckpoints } from '../../core/highway-wall-approach.mjs';

const [lab, tracePath, sourcePath] = process.argv.slice(2);
const trace = readJson(tracePath),
  source = readJson(sourcePath),
  key = trace.key;
assert.equal(trace.reference, source.id);
const runs = trace.runs.filter((r) => r.id === source.id);
const hit = runs.find((r) => r.frames.some((f, i) => i && f.collisions > r.frames[i - 1].collisions));
assert.ok(hit, 'Corrective corners require a reproducible collision');
const offsets = [
  ...new Set([
    hit.offset,
    ...trace.offsets,
    -0.26,
    1.89,
    -0.133,
    1.037,
    0.87,
    -1.31,
    -1.54,
    -1.6175,
    1.3415,
    0.56,
  ]),
];
const original = [];
for (const offset of offsets) {
  const r = await raceHighway(source.plan, offset);
  original.push(r);
}
const trials = [];
const plans = new Map();
for (const { after, within, side } of wallCheckpoints(hit.frames, key, [48, 36, 24, 16, 12, 8, 4])) {
  const station = corners[key % corners.length].start + after,
    ray = side > 0 ? 6 : 0;
  for (const steer of [-side, side])
    for (const hold of [16, 32, 48, 64, 96, 128]) {
      const edit = { after, within, hold, side, steer };
      const plan = source.plan.with(key, { ...source.plan[key], wallSteer: edit });
      const id = planId(plan);
      plans.set(id, plan);
      const rows = [];
      for (const [i, offset] of offsets.entries()) {
        const r = await raceHighway(plan, offset);
        assert.equal(r.sectors[key].ms, original[i].sectors[key].ms);
        assert.equal(r.sectors[key].speed, original[i].sectors[key].speed);
        const known = runs.find((x) => x.offset === offset);
        const observed = known?.frames.find((f) => (f.station ?? f.distance) >= station);
        if (observed && observed.walls[ray] > within) assert.deepEqual(r, original[i]);
        rows.push({
          offset,
          timeMs: r.timeMs,
          completed: r.completed,
          collisions: r.collisions,
          savedMs: original[i].timeMs - r.timeMs,
          sectorMs: r.sectors[key].duration,
          ...(observed && { wallDistance: observed.walls[ray] }),
        });
        if (!r.completed || r.collisions > original[i].collisions || (i === 0 && r.collisions)) break;
      }
      trials.push({ id, edit, station, rows });
    }
}
const clean = trials.filter(
  (t) =>
    t.rows.length === offsets.length &&
    t.rows.every((r, i) => r.completed && r.collisions <= original[i].collisions),
);
const worstSaving = (t) => Math.min(...t.rows.map((r) => r.savedMs));
clean.sort(
  (a, b) =>
    worstSaving(b) - worstSaving(a) || b.rows[0].savedMs - a.rows[0].savedMs || a.edit.hold - b.edit.hold,
);
const best = clean[0];
const candidate = best && {
  id: best.id,
  plan: plans.get(best.id),
  sample: await raceHighway(plans.get(best.id), 0),
};
const file = path.join(lab, 'wall-steering-' + source.id + '-' + (candidate?.id ?? 'none-' + key) + '.json');
atomicJson(file, {
  version: readJson(path.join(lab, 'search.json')).version,
  parent: source.id,
  sourceGeneration: source.generation,
  key,
  offsets,
  baseline: original.map((r) => ({
    offset: r.offset,
    timeMs: r.timeMs,
    completed: r.completed,
    collisions: r.collisions,
  })),
  trials,
  finalists: clean.map((t) => t.id),
  ...(candidate && { candidate }),
});
console.log(file, best?.edit, clean.length, best?.rows[0]);
