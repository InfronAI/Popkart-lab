import { planId as digest } from '../../core/scoring.mjs';
// Tune release distance in the downhill right bend without moving the EX or steering thresholds.
import assert from 'node:assert/strict';
import path from 'node:path';
import { corners, raceHighway } from '../../core/highway-driving.mjs';
import { readJson, atomicJson } from '../../../../apps/training-lab/src/storage.mjs';

const dir = path.resolve('results/highway-evolution/live');
const base = readJson(path.join(dir, 'reviews/90c7777810de65c2ff4e/report.json'));
const upgrades = readJson(new URL('../../search/highway-checkpoint-upgrades.json', import.meta.url));
const bridge = corners.length + 10;
const train = [0.54, -0.26, 1.89, 0.87, -1.54, 0, 1.44, -0.91, -1.31, 1.16, -0.12];
const test = Array.from({ length: 31 }, (_, i) => (i * 130 - 1953) / 1000);
assert.ok(test.every((x) => !train.includes(x)));
const distances = [0, 40, 60, 80, 100, 120, 140, 160, 180, 200, 220];
const median = (v) => v.toSorted((a, b) => a - b)[Math.floor(v.length / 2)];
const makePlan = (d) => base.plan.map((g, i) => (d && i === bridge ? { ...g, nitroAfter: d } : g));
function brief(row) {
  return {
    offset: row.offset,
    completed: row.completed,
    timeMs: row.timeMs,
    collisions: row.collisions,
    nitro: row.nitro,
    exceed: row.exceed,
    bridge: row.sectors.find((s) => s.key === bridge),
  };
}
async function trace(plan, offset) {
  const { row, replay } = await raceHighway(plan, offset, true);
  const sector = row.sectors[bridge];
  const inside = (ms) => ms >= sector.ms && ms < sector.ms + sector.duration;
  return {
    ...brief(row),
    releases: replay.stockEvents.releases.filter((t) => inside(t - 16)),
    exceedTimes: replay.controls.exceedAttempts
      .filter((e) => e.outcome === 'activated' && inside(e.timeMs))
      .map((e) => e.timeMs),
    impacts: replay.collisionSounds.filter(([t]) => inside(t)),
  };
}
const trials = [];
for (const distance of distances) {
  const plan = makePlan(distance);
  const example = await trace(plan, train[0]);
  assert.deepEqual(
    example.bridge.ms,
    base.paired.find((p) => p.row.offset === train[0]).row.sectors[bridge].ms,
  );
  const rows = [example];
  for (const offset of train.slice(1)) rows.push(brief(await raceHighway(plan, offset)));
  const times = rows.map((r) => r.timeMs);
  const failed = rows.filter((r) => !r.completed).length;
  const collisions = rows.reduce((n, r) => n + r.collisions, 0);
  const score = median(times);
  trials.push({ distance, rows, failed, collisions, score, worstMs: Math.max(...times) });
  console.log(distance, failed, collisions, score);
}
const best = trials.toSorted(
  (a, b) => a.failed - b.failed || a.collisions - b.collisions || a.score - b.score || a.worstMs - b.worstMs,
)[0];
const plan = makePlan(best.distance);
const paired = [];
for (const offset of test) {
  const original = brief(await raceHighway(base.plan, offset));
  const selected = best.distance ? brief(await raceHighway(plan, offset)) : original;
  assert.equal(original.bridge.ms, selected.bridge.ms);
  assert.equal(original.bridge.speed, selected.bridge.speed);
  paired.push({ offset, original, selected });
}
const sample = await raceHighway(plan, 0);
assert.deepEqual(await raceHighway(base.plan, 0), base.row);
const id = digest(plan);
const report = {
  version: upgrades[base.version],
  parent: base.id,
  sourceGeneration: base.generation,
  train,
  test,
  trials,
  distance: best.distance,
  candidate: { id, plan, sample },
  paired,
};
assert.ok(report.version);
const out = path.join(dir, 'nitro-window-' + base.id + '.json');
atomicJson(out, report);
console.log(id, out);
