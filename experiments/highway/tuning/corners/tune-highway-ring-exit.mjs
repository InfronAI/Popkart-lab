import { planId as digest, raceRank as score, compareRanks as order } from '../../core/scoring.mjs';
// Tune the ring exit together with the following left hairpin, gated by the upstream entry speed.
import assert from 'node:assert/strict';
import path from 'node:path';
import { atomicJson, readJson } from '../../../../apps/training-lab/src/storage.mjs';
import { corners, raceHighway } from '../../core/highway-driving.mjs';

const file = process.argv[2],
  dir = path.dirname(file),
  source = readJson(file);
const root = source.candidate;
const whole = process.argv[3] === 'whole';
assert.ok(!process.argv[3] || whole);
const ring = corners.length + 13;
const upstream = root.plan[ring].fastLine;
const gate = { fromCorner: upstream.fromCorner, minKmh: upstream.minKmh };
const offsets = whole ? [...source.offsets] : readJson(path.join(dir, 'ring-regressions-93b8cf9942034a1695b8.json'))
  .rows.filter((r) => r.name === 'reference')
  .map((r) => r.offset);
for (const seed of whole ? [] : ['ring-a5', 'ring-b5']) {
  const pilot = readJson(path.join(dir, 'ring-audit-' + root.id + '-' + seed + '.json'));
  offsets.push(...pilot.rows.filter((r) => r.active).map((r) => r.offset));
}
assert.equal(new Set(offsets).size, offsets.length);
const median = (xs) => {
  const a = xs.toSorted((x, y) => x - y);
  return (a[Math.floor((a.length - 1) / 2)] + a[Math.floor(a.length / 2)]) / 2;
};
const cache = new Map();
async function run(plan, subset) {
  const rows = [];
  for (const offset of subset) {
    const k = digest(plan) + '/' + offset;
    if (!cache.has(k)) {
      const r = await raceHighway(plan, offset);
      if (!whole) assert.ok(r.sectors[ring].fastLine.applied);
      cache.set(k, {
        offset,
        timeMs: r.timeMs,
        completed: r.completed,
        collisions: r.collisions,
        sectors: r.sectors.slice(ring, ring + 3).map((s) => [s.ms, s.speed, s.exitSpeed, s.contacts]),
      });
    }
    rows.push(cache.get(k));
  }
  return rows;
}
let plan = root.plan;
const stages = [];
for (const key of [ring + 1, ring + 2]) {
  const g = plan[key];
  const baseline = await run(plan, offsets);
  const edits = [
    { grip: g.grip * 1.3 },
    { grip: g.grip * 1.65, brake: g.brake * 0.8 },
    { grip: g.grip * 0.8, coastBand: 6 },
    { line: g.line - 3, look: g.look * 0.8 },
    { line: g.line + 3, look: g.look * 1.15 },
    { technique: 'single', hold: 64, lead: 30 },
    { technique: 'drag', hold: 96, lead: -10 },
    { nitroAfter: 70, ex: false },
  ];
  if (whole) {
    edits.push(
      { entryLine: g.entryLine - 2 },
      { entryLine: g.entryLine + 2 },
      { deadband: 0.012 },
      { grip: g.grip * 1.15, coastBand: 3 },
    );
  }
  const trials = [];
  for (const edit of edits) {
    const changed = whole ? {...g,...edit} : {...g,fastLine:{...gate,...edit}};
    const p = plan.with(key,changed);
    const rows = await run(p, offsets.slice(0, 5));
    trials.push({ plan: p, id: digest(p), edit, rows, rank: score(rows) });
  }
  const seen = new Set();
  const finalists = trials
    .toSorted((a, b) => order(a.rank, b.rank))
    .filter((t) => {
      const sig = JSON.stringify(t.rows.map((r) => [r.timeMs, r.collisions]));
      if (seen.has(sig)) return false;
      seen.add(sig);
      return true;
    })
    .slice(0, 3);
  let selected,
    best = score(baseline);
  for (const t of finalists) {
    t.rows = await run(t.plan, offsets);
    for (const [i, r] of t.rows.entries())
      assert.deepEqual(r.sectors[key - ring].slice(0, 2), baseline[i].sectors[key - ring].slice(0, 2));
    t.rank = score(t.rows);
    if (order(t.rank, best) < 0 && median(t.rows.map((r, i) => baseline[i].timeMs - r.timeMs)) >= 0) {
      selected = t;
      best = t.rank;
    }
  }
  if (selected) plan = selected.plan;
  stages.push({ key, baseline, selected: selected?.id, trials: trials.map(({ plan, ...x }) => x) });
  console.log(key, selected?.edit, best);
}
const id = digest(plan);
atomicJson(path.join(dir, (whole ? 'ring-exit-whole-'+root.id+'-' : 'ring-exit-') + id + '.json'), {
  version: source.version,
  sourceGeneration: source.sourceGeneration,
  parent: root.id,
  offsets,
  stages,
  candidate: { id, plan, sample: await raceHighway(plan, 0) },
  runs: cache.size + 1,
});
console.log(id, cache.size + 1);
