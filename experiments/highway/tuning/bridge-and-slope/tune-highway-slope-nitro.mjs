import { planId } from '../../core/scoring.mjs';
// Test nitro release after the post-hill drift and whether a bottle should carry to the next bridge bend.
import assert from 'node:assert/strict';
import path from 'node:path';
import { atomicJson, readJson } from '../../../../apps/training-lab/src/storage.mjs';
import { raceHighway, corners } from '../../core/highway-driving.mjs';
import { createKeyboardDrive } from '../../../../apps/training-lab/src/human-drive.mjs';
import { config } from '../../../../apps/training-lab/src/bend-course.mjs';
import { course } from '../../core/highway-driving.mjs';
const [dir, refFile, ...args] = process.argv.slice(2),
  ref = readJson(path.join(dir, refFile)),
  base = ref.candidate ?? ref,
  key = corners.length + 4;
const fine = args[0] === '--fine';
const caseArgs = fine ? args.slice(1) : args;
const cases = caseArgs.length ? caseArgs.map(Number) : [0.5185007, 0.7629771, -1.67234766, 1.77015674],
  offsets = [
    ...cases,
    0,
    0.54,
    -0.26,
    1.89,
    -0.133,
    1.037,
    0.87,
    -1.31,
    -1.54,
    -1.6175,
    1.3415,
    0.550391,
    -1.69629467,
    -0.163769,
  ];
assert.ok(cases.length === 4 && cases.every(Number.isFinite) && new Set(offsets).size === offsets.length);
const brief = (r) => ({
  offset: r.offset,
  completed: r.completed,
  timeMs: r.timeMs,
  collisions: r.collisions,
  entryMs: r.sectors[key].ms,
  entryKmh: r.sectors[key].speed,
  sprays: r.sectors[key].sprays,
  bridgeEntryKmh: r.sectors[key + 1].speed,
  contacts: r.sectors.filter((s) => s.contacts).map((s) => s.key),
});
const old = [],
  journal = [];
for (const [i, offset] of offsets.entries()) {
  if (i > cases.length) {
    old.push(brief(await raceHighway(base.plan, offset)));
    continue;
  }
  const { row, replay, keys } = await raceHighway(base.plan, offset, true);
  old.push(brief(row));
  const drive = await createKeyboardDrive(config, {
      startOffset: offset,
      inputVersion: 5,
      startBoosterWindow: true,
    }),
    lap = course(drive.env.track.route).length,
    mask = new Set(replay.stockEvents.releases.map((t) => t - 16)),
    moments = [];
  for (const tick of keys) {
    const t = drive.env.elapsed;
    if (t >= row.sectors[key + 4].ms) break;
    if (t >= row.sectors[key].ms && mask.has(t)) {
      const k = row.sectors.findLast((s) => s.ms <= t).key;
      moments.push({
        key: k,
        ms: t,
        after: (drive.env.courseProgress() % lap) - corners[k % corners.length].start,
      });
    }
    drive.tick(tick);
  }
  journal.push({ offset, moments });
}
const trials = [],
  plans = new Map(),
  hash = (p) => planId(p);
const rank = (rs) => [
  rs.filter((r) => !r.completed).length,
  rs.reduce((s, r) => s + r.collisions, 0),
  Math.max(...rs.map((r) => r.timeMs)),
  rs.reduce((s, r) => s + r.timeMs, 0) / rs.length,
];
const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3];
const delays = fine ? [0, 88, 92, 96, 98, 100, 102, 104, 106, 108, 110, 112, 114, 116, 120] : [0, 48, 64, 72, 80, 88, 96, 104, 112, 120, 136];
for (const delay of delays)
  for (const reserve of [false, true]) {
    const plan = structuredClone(base.plan);
    if (delay) plan[key].nitroAfter = delay;
    if (reserve) plan[key + 2].nitroAfter = 95;
    const id = hash(plan);
    plans.set(id, plan);
    const rows = [];
    for (const [i, offset] of offsets.slice(0, 6).entries()) {
      const r = brief(await raceHighway(plan, offset));
      assert.equal(r.entryMs, old[i].entryMs);
      assert.equal(r.entryKmh, old[i].entryKmh);
      rows.push(r);
    }
    trials.push({ id, delay, reserve, rows, rank: rank(rows) });
  }
const signatures = new Set();
let best = { id: base.id, rows: old, rank: rank(old) };
for (const t of trials.toSorted((a, b) => cmp(a.rank, b.rank))) {
  const sig = JSON.stringify(t.rows.map((r) => [r.collisions, r.timeMs]));
  if (signatures.has(sig)) continue;
  signatures.add(sig);
  if (signatures.size > 8) break;
  const plan = plans.get(t.id);
  for (const offset of offsets.slice(6)) t.rows.push(brief(await raceHighway(plan, offset)));
  t.rank = rank(t.rows);
  if (t.rows.every((r, i) => r.collisions <= old[i].collisions) && cmp(t.rank, best.rank) < 0) best = t;
}
const plan = plans.get(best.id),
  sample = await raceHighway(plan, 0);
atomicJson(path.join(dir, 'slope-nitro-' + base.id + '-' + best.id + '.json'), {
  version: ref.version,
  parent: base.id,
  sourceGeneration: ref.generation ?? ref.sourceGeneration,
  key,
  offsets,
  journal,
  baseline: old,
  trials,
  candidate: { id: best.id, plan, sample },
});
console.log(best.id, best.delay, best.reserve, best.rank, journal);
