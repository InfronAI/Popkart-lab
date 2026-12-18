import { raceRank as score, compareRanks as compare } from '../../core/scoring.mjs';
import { planId as digest } from '../../core/scoring.mjs';
// Pair the post-hill left entry with the timing of the next right drift. Score both laps.
import assert from 'node:assert/strict';
import path from 'node:path';
import { atomicJson, readJson } from '../../../../apps/training-lab/src/storage.mjs';
import { corners, raceHighway } from '../../core/highway-driving.mjs';
const [dir, referenceFile, donorFile, mode = 'drift'] = process.argv.slice(2);
assert.ok(['drift', 'entry'].includes(mode));
const ref = readJson(path.join(dir, referenceFile)),
  donor = readJson(path.join(dir, donorFile));
const parent = ref.candidate ?? ref,
  from = donor.candidate.plan,
  base = parent.plan;
assert.equal(ref.version, donor.version);
const right = corners.length + 4,
  left = right - 1;
const dev = [
  0, -1.6175, 1.3415, 0.54, -0.26, 1.89, -0.133, 1.037, 0.87, -1.31, -1.54, 0.550391, -0.163769, 0.3153,
  -1.69629467, 0.40160526, -0.65898291,
];
const brief = (r) => ({
  offset: r.offset,
  timeMs: r.timeMs,
  completed: r.completed,
  collisions: r.collisions,
  lap1: r.lapEnds[0],
  sectors: r.sectors
    .slice(left, right + 3)
    .map(({ key, ms, speed, exitSpeed, duration, contacts, sprays, drifts }) => ({
      key,
      ms,
      speed,
      exitSpeed,
      duration,
      contacts,
      sprays,
      drifts,
    })),
  contactKeys: r.sectors.filter((s) => s.contacts).map((s) => s.key),
});
const cache = new Map();
async function run(p, offsets) {
  const id = digest(p);
  if (!cache.has(id)) cache.set(id, new Map());
  const stored = cache.get(id);
  const rows = [];
  for (const offset of offsets) {
    if (!stored.has(offset)) stored.set(offset, brief(await raceHighway(p, offset)));
    rows.push(stored.get(offset));
  }
  return rows;
}
const median = (xs) => xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)];
const original = await run(base, dev);
const options = [],
  plans = new Map();
const leftOptions =
  mode === 'drift'
    ? [{}, { line: from[left].line, grip: from[left].grip }]
    : [
        {},
        { line: from[left].line },
        { grip: from[left].grip },
        ...[0.25, 0.5, 0.75, 1].map((f) => ({
          line: base[left].line + f * (from[left].line - base[left].line),
          grip: base[left].grip + f * (from[left].grip - base[left].grip),
        })),
      ];
const rightOptions =
  mode === 'drift'
    ? [
        {},
        ...['single', 'drag'].flatMap((technique) =>
          [64, 96, 128, 160, 192, 224].flatMap((hold) =>
            [0, 10, 20].map((lead) => ({ technique, hold, lead })),
          ),
        ),
      ]
    : [
        {},
        ...['single', 'drag'].flatMap((technique) => [96, 160, 192].map((hold) => ({ technique, hold }))),
      ];
for (const approach of leftOptions)
  for (const drift of rightOptions) {
    const plan = base.with(left, { ...base[left], ...approach }).with(right, { ...base[right], ...drift });
    const id = digest(plan);
    if (plans.has(id)) continue;
    plans.set(id, plan);
    const rows = await run(plan, dev.slice(0, 3));
    options.push({ id, approach, drift, rank: score(rows), rows });
  }
const sorted = options.toSorted((a, b) => compare(a.rank, b.rank));
const chosen = new Set();
for (const group of [
  sorted,
  ...leftOptions.map((edit) => sorted.filter((t) => JSON.stringify(t.approach) === JSON.stringify(edit))),
]) {
  const signatures = new Set();
  for (const t of group) {
    const sig = JSON.stringify(t.rows.map((r) => [r.collisions, r.timeMs, r.sectors[1].sprays]));
    if (signatures.has(sig)) continue;
    signatures.add(sig);
    chosen.add(t);
    if (signatures.size >= (group === sorted ? 8 : 3)) break;
  }
}
let best = { id: parent.id, rank: score(original) };
for (const t of chosen) {
  t.rows = await run(plans.get(t.id), dev);
  t.rank = score(t.rows);
  for (const [i, r] of t.rows.entries()) {
    assert.equal(r.sectors[0].ms, original[i].sectors[0].ms);
    assert.equal(r.sectors[0].speed, original[i].sectors[0].speed);
  }
  if (compare(t.rank, best.rank) < 0 && median(t.rows.map((r, i) => original[i].timeMs - r.timeMs)) >= 0)
    best = t;
}
const plan = plans.get(best.id) ?? base;
atomicJson(path.join(dir, 'slope-' + mode + '-' + parent.id + '-' + best.id + '.json'), {
  version: ref.version,
  parent: parent.id,
  sourceGeneration: ref.sourceGeneration ?? ref.generation,
  donor: donor.candidate.id,
  left,
  right,
  dev,
  original,
  options,
  selected: best.id,
  runs: [...cache.values()].reduce((n, m) => n + m.size, 0) + 1,
  candidate: { id: best.id, plan, sample: await raceHighway(plan, 0) },
});
console.log(best.id, best.approach, best.drift, best.rank);
