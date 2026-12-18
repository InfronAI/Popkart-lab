import { planId } from '../../core/scoring.mjs';
// Carry the approach-speed measurement from the post-hill drift through the bridge.
import assert from 'node:assert/strict';
import path from 'node:path';
import { readJson, atomicJson } from '../../../../apps/training-lab/src/storage.mjs';
import { corners, raceHighway } from '../../core/highway-driving.mjs';
const [dir, refFile, mode = 'drift', ...caseArgs] = process.argv.slice(2),
  ref = readJson(path.join(dir, refFile)),
  base = ref.candidate ?? ref;
assert.ok(['drift', 'stock', 'bridge'].includes(mode));
const key = corners.length + 5,
  lowLimit = 225;
const incidents = caseArgs.length ? caseArgs.map(Number) : [0.5185007, 0.7629771];
assert.ok(incidents.length === 2 && new Set(incidents).size === 2 && incidents.every(Number.isFinite));
const offsets = [...new Set([
  ...incidents, 0, 0.54, -0.26, 1.89, -0.133, 1.037, 0.87, -1.31, -1.54, -1.6175, 1.3415, 0.550391,
  -0.163769, -1.69629467, 0.3153,
])];
const baseline = [];
const brief = (r) => ({
  offset: r.offset,
  timeMs: r.timeMs,
  collisions: r.collisions,
  completed: r.completed,
  entrySpeed: r.sectors[key].speed,
  entryMs: r.sectors[key].ms,
  tail: r.sectors
    .slice(key, key + 7)
    .map(({ key, ms, duration, speed, exitSpeed, drifts, sprays, contacts }) => ({
      key,
      ms,
      duration,
      speed,
      exitSpeed,
      drifts,
      sprays,
      contacts,
    })),
  contactKeys: r.sectors.filter((s) => s.contacts).map((s) => s.key),
});
for (const offset of offsets) baseline.push(brief(await raceHighway(base.plan, offset)));
assert.ok(baseline.slice(0, 2).every((r) => r.entrySpeed < lowLimit && r.collisions));
const candidates = [];
if (mode === 'drift') {
  for (const technique of ['grip', 'single', 'drag'])
    for (const hold of technique === 'grip' ? [0] : [64, 96, 128, 160, 192])
      for (const lead of technique === 'grip' ? [10] : [-10, 10])
        candidates.push([[key, { technique, hold, lead }]]);
  for (const grip of [0.85, 1.15, 1.4])
    candidates.push([[key, { technique: 'grip', grip: base.plan[key].grip * grip }]]);
} else if (mode === 'stock') {
  for (let mask = 1; mask < 16; mask++) {
    const edits = [];
    for (const [i, k] of [key, key + 1, key + 2, key + 4].entries())
      if (mask & (1 << i))
        edits.push([
          k,
          { nitroAfter: corners[(k + 1) % corners.length].start - corners[k % corners.length].start + 5 },
        ]);
    candidates.push(edits);
  }
  for (const nitroAfter of [8, 20, 32, 50])
    for (const k of [key + 1, key + 4]) candidates.push([[k, { nitroAfter }]]);
} else {
  for (const k of [key + 1, key + 4, key + 5])
    for (const technique of ['grip', 'single', 'drag']) candidates.push([[k, { technique, hold: 96 }]]);
  for (const k of [key, key + 1, key + 5])
    for (const factor of [0.8, 0.9, 1.1, 1.2]) candidates.push([[k, { look: base.plan[k].look * factor }]]);
  for (const k of [key + 1, key + 5])
    for (const dx of [-2, 2]) candidates.push([[k, { line: base.plan[k].line + dx }]]);
}
function build(edits) {
  const p = structuredClone(base.plan);
  for (const [k, edit] of edits) {
    const g = base.plan[k];
    assert.ok(!g.fastLine);
    const override = {};
    for (const field of Object.keys(edit)) {
      override[field] = g[field] ?? { nitroAfter: 0 }[field];
      assert.notEqual(override[field], undefined);
    }
    p[k] = { ...g, ...edit, fastLine: { fromCorner: key % corners.length, minKmh: lowLimit, ...override } };
  }
  return p;
}
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
function rank(rows) {
  return [
    rows.reduce((n, r) => n + r.collisions, 0),
    Math.max(...rows.map((r) => r.timeMs)),
    rows.reduce((s, r) => s + r.timeMs, 0) / rows.length,
  ];
}
const ids = new Set(),
  trials = [];
for (const edits of candidates) {
  const p = build(edits),
    id = planId(p);
  if (ids.has(id)) continue;
  ids.add(id);
  const rows = [];
  for (const [i, offset] of offsets.entries()) {
    const r = await raceHighway(p, offset),
      b = baseline[i],
      s = brief(r);
    assert.equal(s.entrySpeed, b.entrySpeed);
    assert.equal(s.entryMs, b.entryMs);
    const high = s.entrySpeed >= lowLimit;
    assert.ok(edits.every(([k]) => r.sectors[k].fastLine.applied === high));
    if (high) assert.deepEqual(s, b);
    rows.push(s);
    if (
      !s.completed ||
      s.collisions > b.collisions ||
      (i === 1 && rank(rows)[0] >= rank(baseline.slice(0, 2))[0])
    )
      break;
  }
  trials.push({ id, edits, rows, rank: rank(rows) });
}
const viable = trials.filter(
  (t) =>
    t.rows.length === offsets.length &&
    t.rows.every((r, i) => r.completed && r.collisions <= baseline[i].collisions),
);
viable.sort((a, b) => compare(a.rank, b.rank));
const best = viable[0];
let candidate;
if (best && compare(best.rank, rank(baseline)) < 0) {
  const plan = build(best.edits);
  candidate = { id: best.id, plan, sample: await raceHighway(plan, 0) };
}
const out = path.join(
  dir,
  'slow-bridge-' + mode + '-' + base.id + '-' + (candidate?.id ?? 'none') + '.json',
);
atomicJson(out, {
  version: ref.version,
  parent: base.id,
  sourceGeneration: ref.generation ?? ref.sourceGeneration,
  mode,
  lowLimit,
  key,
  offsets,
  baseline,
  trials,
  ...(candidate && { candidate }),
});
console.log(out, best?.edits, best?.rank);
