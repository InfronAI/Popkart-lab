import { planId as hash } from '../../core/scoring.mjs';
// Compare steering, speed control and drift on fast entries to the second-lap downhill right.
import assert from 'node:assert/strict';
import path from 'node:path';
import { atomicJson, readJson } from '../../../../apps/training-lab/src/storage.mjs';
import { corners, raceHighway } from '../../core/highway-driving.mjs';

const [lab, file] = process.argv.slice(2);
const source = readJson(file), base = source.candidate ?? source;
const key = corners.length + 10, gene = base.plan[key];
const minKmh = 215;
assert.ok(!gene.fastLine);
const offsets = [-0.01219294, -0.01219, -1.49343986, -0.37902914, -0.78396813, -0.0122, 0, 0.54, -0.26, 1.89, -0.133, 1.037, 0.87, -1.31, -1.54, -1.6175, 1.3415];
const brief = (r) => ({
  offset: r.offset, completed: r.completed, timeMs: r.timeMs, collisions: r.collisions,
  contacts: r.sectors.filter(s => s.contacts).map(s => s.key), entryKmh: r.sectors[key].speed,
  sectorMs: r.sectors[key].duration, exitKmh: r.sectors[key].exitSpeed, sprays: r.sectors[key].sprays,
});
const baseline = [];
for (const offset of offsets) baseline.push(brief(await raceHighway(base.plan, offset)));
assert.ok(baseline[0].contacts.includes(key) && baseline[0].entryKmh >= minKmh);
const edits = [];
for (const technique of ['single', 'drag', 'link'])
  for (const hold of [64, 96, 160, 224])
    for (const lead of [10, 35, 60]) edits.push({ technique, hold, lead });
for (const look of [0.6, 0.8, 1, 1.3])
  for (const line of [-6, -2, 2, 6, 10]) edits.push({ look, line });
for (const grip of [32, 38, 44, 50, 56])
  for (const coastBand of [0, 4, 8]) edits.push({ grip, coastBand });
for (const entryLine of [-8, 0, 8])
  for (const line of [-8, -4, 0, 4, 8]) edits.push({ entryLine, line });
const build = (edit) => base.plan.with(key, { ...gene, fastLine: { fromCorner: key % corners.length, minKmh, ...edit } });
const trials = [];
for (const edit of edits) {
  const plan = build(edit), rows = [];
  for (const [i, offset] of offsets.entries()) {
    const r = await raceHighway(plan, offset), row = brief(r);
    assert.equal(row.entryKmh, baseline[i].entryKmh);
    assert.equal(r.sectors[key].fastLine.applied, row.entryKmh >= minKmh);
    if (row.entryKmh < minKmh) assert.deepEqual(row, baseline[i]);
    rows.push(row);
    if (!row.completed || row.collisions > baseline[i].collisions || (i === 0 && row.collisions)) break;
  }
  trials.push({ id: hash(plan), edit, rows });
}
const clean = trials.filter(t => t.rows.length === offsets.length);
clean.sort((a, b) => Math.max(...a.rows.map(r => r.timeMs)) - Math.max(...b.rows.map(r => r.timeMs)) ||
  a.rows.reduce((sum, r, i) => sum + r.timeMs - b.rows[i].timeMs, 0));
const best = clean[0], plan = best && build(best.edit);
const candidate = best && { id: best.id, plan, sample: await raceHighway(plan, 0) };
const out = path.join(lab, 'downhill-entry-' + base.id + '-' + (best?.id ?? 'none') + '.json');
atomicJson(out, { parent: base.id, version: source.version, sourceGeneration: source.sourceGeneration ?? source.generation, key, minKmh, offsets, baseline, trials, ...(candidate && { candidate }) });
console.log(out, best?.edit, best?.rows[0]);
