import { raceRank as rank, compareRanks as compare } from '../../core/scoring.mjs';
import { planId as digest } from '../../core/scoring.mjs';
// Compare a bridge drift and the release point of the bottle it earns on complete two-lap races.
import assert from 'node:assert/strict';
import path from 'node:path';
import { readJson, atomicJson } from '../../../../apps/training-lab/src/storage.mjs';
import { corners, raceHighway } from '../../core/highway-driving.mjs';

const [lab, file] = process.argv.slice(2);
const source = readJson(file),
  base = source.candidate ?? source;
const offsets = [
  0, -0.26, 0.54, 1.3415, -1.6175, -0.61234128, 0.16873789, 1.89, -0.133, 1.037, 0.87, -1.31, -1.54,
  -0.1722956, -1.87954895, 1.43185738,
];
const donor = base.plan[corners.length + 5];
const drift = Object.fromEntries(
  ['technique', 'hold', 'lead', 'triggerCurve', 'linkHold', 'counter']
    .filter((field) => Object.hasOwn(donor, field))
    .map((field) => [field, donor[field]]),
);
const trials = [],
  plans = new Map();
const median = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
};
async function run(plan, offset) {
  const { row, replay } = await raceHighway(plan, offset, true);
  const releases = replay.stockEvents.releases.map((ms) => ms - 16);
  return {
    offset,
    completed: row.completed,
    timeMs: row.timeMs,
    collisions: row.collisions,
    lapMs: row.lapEnds[0],
    contacts: row.sectors.filter((s) => s.contacts).map((s) => s.key),
    bridge: row.sectors
      .slice(5, 10)
      .map((s) => ({
        key: s.key,
        ms: s.ms,
        speed: s.speed,
        duration: s.duration,
        sprays: s.sprays,
        releases: releases.filter((ms) => ms >= s.ms && ms < s.ms + s.duration),
      })),
  };
}
function makePlan(useDrift, release) {
  const plan = structuredClone(base.plan);
  if (useDrift) Object.assign(plan[5], drift);
  if (release) {
    // Keep all charged bottles until the chosen station on the first lap.
    for (let key = 6; key < release.key; key++)
      plan[key].nitroAfter = corners[key + 1].start - corners[key].start + 1;
    plan[release.key].nitroAfter = release.after;
  }
  return plan;
}
const releases = [
  null,
  ...[0, 30, 60, 90, 120].map((after) => ({ key: 7, after })),
  ...[0, 40, 80, 120, 160, 200, 240, 280, 320].map((after) => ({ key: 8, after })),
];
for (const useDrift of [false, true]) {
  for (const release of releases) {
    const plan = makePlan(useDrift, release),
      id = digest(plan);
    if (plans.has(id)) continue;
    plans.set(id, plan);
    const rows = [];
    for (const offset of offsets.slice(0, 5)) rows.push(await run(plan, offset));
    trials.push({ id, useDrift, release, rows, rank: rank(rows) });
  }
}
const signatures = new Set();
const finalists = trials
  .toSorted((a, b) => compare(a.rank, b.rank))
  .filter((t) => {
    const signature = JSON.stringify(t.rows.map((r) => [r.timeMs, r.collisions]));
    if (signatures.has(signature)) return false;
    signatures.add(signature);
    return true;
  })
  .slice(0, 8);
const baseline = trials.find((t) => t.id === base.id);
assert.ok(baseline);
for (const t of new Set([baseline, ...finalists])) {
  for (const offset of offsets.slice(5)) t.rows.push(await run(plans.get(t.id), offset));
  t.rank = rank(t.rows);
}
let best = baseline;
for (const t of finalists) {
  for (const [i, r] of t.rows.entries()) assert.equal(r.bridge[0].ms, baseline.rows[i].bridge[0].ms);
  if (
    t.rows.every((r, i) => r.completed && r.collisions <= baseline.rows[i].collisions) &&
    median(t.rows.map((r, i) => baseline.rows[i].timeMs - r.timeMs)) >= 0 &&
    compare(t.rank, best.rank) < 0
  )
    best = t;
}
const plan = plans.get(best.id),
  candidate = { id: best.id, plan, sample: await raceHighway(plan, 0) };
const out = path.join(lab, 'bridge-drift-stock-' + base.id + '-' + best.id + '.json');
atomicJson(out, {
  parent: base.id,
  sourceGeneration: source.generation ?? source.sourceGeneration,
  version: source.version,
  offsets,
  trials,
  finalists: finalists.map((t) => t.id),
  candidate,
});
console.log(out, best.useDrift, best.release, best.rank);
