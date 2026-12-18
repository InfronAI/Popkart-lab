import { planId } from '../../core/scoring.mjs';
// Recover a slow crossing of the lap line before the second-lap hairpins.
import assert from 'node:assert/strict';
import path from 'node:path';
import { readJson, atomicJson } from '../../../../apps/training-lab/src/storage.mjs';
import { raceHighway, corners } from '../../core/highway-driving.mjs';
const [dir, file, offsetArg] = process.argv.slice(2),
  source = readJson(path.join(dir, file)),
  base = source.candidate ?? source;
const known = Number(offsetArg),
  key = corners.length,
  limit = 220;
const offsets = [
  known,
  0,
  0.550391,
  0.5185007,
  0.7629771,
  -1.67234766,
  1.77015674,
  -1.29281631,
  1.97284396,
  known - 0.001,
  known + 0.001,
];
const brief = (r) => ({
  offset: r.offset,
  timeMs: r.timeMs,
  collisions: r.collisions,
  completed: r.completed,
  lap1: r.lapEnds[0],
  entryKmh: r.sectors[key].speed,
  contacts: r.sectors.filter((s) => s.contacts).map((s) => s.key),
  segmentSpeeds: r.sectors.slice(key, key + 6).map((s) => s.speed),
});
const baseline = [];
for (const offset of offsets) baseline.push(brief(await raceHighway(base.plan, offset)));
assert.ok(baseline[0].collisions && baseline[0].entryKmh < limit);
const proposals = [];
for (const k of [key, key + 1, key + 2, key + 3]) {
  const gene = base.plan[k],
    length = corners[(k % corners.length) + 1].start - corners[k % corners.length].start;
  for (const share of [0.25, 0.5, 0.75, 1]) proposals.push([k, { nitroAfter: length * share + 1 }]);
  for (const f of [0.7, 0.85, 1.15]) proposals.push([k, { grip: gene.grip * f, brake: gene.brake * 0.9 }]);
  for (const dx of [-2, 2]) proposals.push([k, { line: gene.line + dx }]);
  for (const tech of ['grip', 'single']) proposals.push([k, { technique: tech, hold: 96 }]);
}
const candidates = [],
  plans = new Map();
for (const [k, edit] of proposals) {
  const gene = base.plan[k];
  assert.ok(!gene.fastLine);
  const high = Object.fromEntries(Object.keys(edit).map((field) => [field, gene[field] ?? 0]));
  const plan = base.plan.with(k, { ...gene, ...edit, fastLine: { fromCorner: 0, minKmh: limit, ...high } });
  const id = planId(plan);
  if (plans.has(id)) continue;
  plans.set(id, plan);
  const row = brief(await raceHighway(plan, known));
  candidates.push({ id, k, edit, row });
}
const unique = new Set();
const ordered = candidates
  .filter((t) => t.row.completed && t.row.collisions < baseline[0].collisions)
  .toSorted((a, b) => a.row.collisions - b.row.collisions || a.row.timeMs - b.row.timeMs);
let best;
for (const t of ordered) {
  const sig = [t.row.timeMs, t.row.collisions].join('/');
  if (unique.has(sig)) continue;
  unique.add(sig);
  if (unique.size > 5) break;
  t.rows = [t.row];
  for (const [n, offset] of offsets.slice(1).entries()) {
    const r = brief(await raceHighway(plans.get(t.id), offset)),
      old = baseline[n + 1];
    assert.equal(r.entryKmh, old.entryKmh);
    if (old.entryKmh >= limit) assert.deepEqual(r, old);
    t.rows.push(r);
  }
  if (!best && t.rows.every((r, i) => r.completed && r.collisions <= baseline[i].collisions)) best = t;
}
const plan = best && plans.get(best.id);
const candidate = best && { id: best.id, plan, sample: await raceHighway(plan, 0) };
const out = path.join(dir, 'slow-crossing-' + base.id + '-' + (candidate?.id ?? 'none') + '.json');
atomicJson(out, {
  version: source.version,
  parent: base.id,
  sourceGeneration: source.generation ?? source.sourceGeneration,
  limit,
  offsets,
  baseline,
  candidates,
  ...(candidate && { candidate }),
});
console.log(out, best?.k, best?.edit, best?.row);
