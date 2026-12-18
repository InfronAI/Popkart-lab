import { raceRank as rank, compareRanks as cmp } from '../../core/scoring.mjs';
import { planId as hash } from '../../core/scoring.mjs';
// Compare late drift and small-boost inputs separately for fast and slow arrivals at the landing right.
import assert from 'node:assert/strict';
import path from 'node:path';
import { atomicJson, readJson } from '../../../../apps/training-lab/src/storage.mjs';
import { raceHighway, corners } from '../../core/highway-driving.mjs';

const [lab, file, caseFile] = process.argv.slice(2);
const source = readJson(file),
  base = source.candidate ?? source,
  bank = readJson(caseFile);
assert.equal(bank.id, base.id);
const landing = corners.length + 16,
  following = landing + 1,
  threshold = 200;
const starts = [
  ...new Set([
    0,
    0.07572295,
    ...bank.rows
      .filter((r) => r.sectors[landing].ms >= 4800)
      .sort((a, b) => b.sectors[landing].ms - a.sectors[landing].ms)
      .slice(0, 15)
      .map((r) => r.offset),
    0.54,
    -0.26,
    1.3415,
    -1.6175,
    -1.31,
    1.89,
    0.87,
    1.037,
    -0.133,
    -1.54,
  ]),
];
assert.equal(hash(base.plan), base.id);
const cache = new Map();
async function run(plan, offset) {
  const key = hash(plan) + '/' + offset;
  if (!cache.has(key)) {
    const { row, replay } = await raceHighway(plan, offset, true),
      s = row.sectors[landing],
      end = row.timeMs;
    const frame = replay.frames.at(-1);
    cache.set(key, {
      offset,
      timeMs: end,
      completed: row.completed,
      collisions: row.collisions,
      contacts: row.sectors.filter((r) => r.contacts).map((r) => r.key),
      ms: s.ms,
      entry: s.speed,
      split: s.duration,
      endGauge: frame[replay.columns.indexOf('gauge')],
      gains: replay.stockEvents.gains.filter((t) => t >= s.ms),
      releases: replay.stockEvents.releases.map((t) => t - 16).filter((t) => t >= s.ms),
      sprays: replay.shortBoostActivations.filter((t) => t >= s.ms),
      drifts: row.sectors.slice(landing).map((r) => r.drifts),
    });
  }
  return cache.get(key);
}
const baseline = [];
for (const o of starts) baseline.push(await run(base.plan, o));
const groups = [baseline.filter((r) => r.entry < threshold), baseline.filter((r) => r.entry >= threshold)];
assert.ok(groups.every((g) => g.length >= 3));
const edits = [
  {},
  ...['single', 'drag'].flatMap((technique) =>
    [64, 128, 192].flatMap((hold) => [0, 36].map((lead) => ({ technique, hold, lead, triggerCurve: 0.004 }))),
  ),
];
const nextEdits = [
  {},
  ...[48, 96, 160].map((hold) => ({ technique: 'single', hold, lead: 10, triggerCurve: 0.004 })),
];
const options = [],
  plans = new Map();
for (const first of edits)
  for (const next of nextEdits) {
    if (Object.keys(first).length && Object.keys(next).length && first.lead !== 0) continue;
    const plan = base.plan
      .with(landing, { ...base.plan[landing], ...first })
      .with(following, { ...base.plan[following], ...next });
    const id = hash(plan);
    plans.set(id, plan);
    options.push({ id, first, next });
  }
const median = (v) => {
  const s = v.toSorted((a, b) => a - b);
  return (s[Math.floor((s.length - 1) / 2)] + s[Math.floor(s.length / 2)]) / 2;
};
const winners = [],
  studies = [];
for (const group of groups) {
  const pilot = group.slice(0, 3),
    trials = [];
  for (const option of options) {
    const rows = [];
    for (const ref of pilot) rows.push(await run(plans.get(option.id), ref.offset));
    trials.push({ ...option, rows, rank: rank(rows) });
  }
  const seen = new Set();
  const finalists = trials
    .toSorted((a, b) => cmp(a.rank, b.rank))
    .filter((t) => {
      const s = JSON.stringify(t.rows.map((r) => [r.timeMs, r.collisions]));
      if (seen.has(s)) return false;
      seen.add(s);
      return true;
    })
    .slice(0, 6);
  let best = trials[0];
  for (const t of new Set([best, ...finalists])) {
    for (const ref of group.slice(3)) t.rows.push(await run(plans.get(t.id), ref.offset));
    t.rank = rank(t.rows);
  }
  for (const t of finalists) {
    if (
      t.rows.every((r, i) => r.completed && r.collisions <= group[i].collisions) &&
      median(t.rows.map((r, i) => group[i].timeMs - r.timeMs)) >= 0 &&
      cmp(t.rank, best.rank) < 0
    )
      best = t;
  }
  winners.push(best);
  studies.push({ offsets: group.map((r) => r.offset), trials, winner: best.id });
}
const [low, high] = winners,
  plan = structuredClone(base.plan);
for (const [key, which] of [
  [landing, 'first'],
  [following, 'next'],
]) {
  assert.ok(!plan[key].fastLine);
  const lowGene = plans.get(low.id)[key],
    highGene = plans.get(high.id)[key],
    override = {};
  for (const f of new Set([...Object.keys(low[which]), ...Object.keys(high[which])])) {
    if (lowGene[f] !== highGene[f]) override[f] = highGene[f] ?? { triggerCurve: 0.009 }[f];
  }
  plan[key] = Object.keys(override).length
    ? { ...lowGene, fastLine: { fromCorner: landing % corners.length, minKmh: threshold, ...override } }
    : lowGene;
}
const rows = [];
for (const r of baseline) {
  const actual = await run(plan, r.offset),
    expected = await run(plans.get((r.entry < threshold ? low : high).id), r.offset);
  assert.deepEqual(actual, expected);
  rows.push(actual);
}
const candidate = { id: hash(plan), plan, sample: await raceHighway(plan, 0) };
const out = path.join(lab, 'finish-charge-study-' + base.id + '-' + candidate.id + '.json');
atomicJson(out, {
  parent: base.id,
  version: source.version,
  sourceGeneration: source.generation ?? source.sourceGeneration,
  threshold,
  starts,
  baseline,
  studies,
  rows,
  candidate,
  runs: cache.size + 1,
});
console.log(
  out,
  groups.map((g) => g.length),
  winners.map((t) => [t.first, t.next]),
  candidate.sample.timeMs,
);
