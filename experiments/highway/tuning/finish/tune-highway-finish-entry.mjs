import { planId } from '../../core/scoring.mjs';
// Tune the line into the penultimate right using failures and clean controls from a previous paired run.
import assert from 'node:assert/strict';
import path from 'node:path';
import { raceHighway, corners } from '../../core/highway-driving.mjs';
import { readJson, atomicJson } from '../../../../apps/training-lab/src/storage.mjs';

const [lab, sourceFile, pairedFile] = process.argv.slice(2);
const base = readJson(sourceFile), evidence = readJson(pairedFile);
assert.equal(evidence.previous, base.id);
const key = base.plan.length - 2, gene = base.plan[key];
assert.ok(!gene.fastLine && gene.entryLine === 0);
const incidents = evidence.rows.filter(r => r.previous.contacts.includes(key + 1));
const losses = evidence.rows.filter(r => r.candidate.timeMs > r.previous.timeMs);
const offsets = [...new Set([0, ...incidents.slice(0, 3).map(r => r.offset),
  ...losses.slice(0, 5).map(r => r.offset), -0.01219294, -1.49343986, 0.54, 1.3415])];
const brief = r => ({
  offset: r.offset, timeMs: r.timeMs, completed: r.completed, collisions: r.collisions,
  entryKmh: r.sectors[key].speed, entryMs: r.sectors[key].ms,
});
const baseline = [];
for (const offset of offsets) baseline.push(brief(await raceHighway(base.plan, offset)));
const score = rows => {
  const delta = rows.map((r, i) => r.timeMs - baseline[i].timeMs);
  return [rows.filter(r => !r.completed).length, rows.filter((r,i) => r.collisions > baseline[i].collisions).length,
    rows.reduce((n,r) => n + r.collisions, 0), delta.filter(v => v > 0).length,
    Math.max(0, ...delta), delta.reduce((a, b) => a + b, 0)];
};
const compare = (a,b) => {
  for (let i=0; i<a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
};
const uniform = [], alternatives = [];
for (const entryLine of [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1, 1.125, 1.25, 1.375, 1.5, 1.75, 2]) {
  const plan = base.plan.with(key, { ...gene, entryLine });
  const rows = [];
  for (const [i,offset] of offsets.entries()) {
    const r = entryLine === 0 ? baseline[i] : brief(await raceHighway(plan,offset));
    assert.equal(r.entryKmh,baseline[i].entryKmh);
    assert.equal(r.entryMs,baseline[i].entryMs);
    rows.push(r);
  }
  uniform.push({ entryLine, rows });
  alternatives.push({ entryLine, rank: score(rows) });
  if (entryLine === 0) continue;
  const speeds = [...new Set(rows.filter((r,i) =>
    r.timeMs !== baseline[i].timeMs || r.collisions !== baseline[i].collisions || r.completed !== baseline[i].completed
  ).map(r => r.entryKmh))].sort((a,b) => a-b);
  const thresholds = [...new Set(speeds.slice(1).map((v,i) => Math.round(v + speeds[i]) / 2))];
  for (const minKmh of thresholds) {
    const active = baseline.map(r => r.entryKmh >= minKmh);
    if (active.every(Boolean) || !active.some(Boolean)) continue;
    for (const high of [true,false]) {
      const selected = rows.map((r,i) => active[i] === high ? r : baseline[i]);
      const margin = Math.min(...speeds.map(speed => Math.abs(speed - minKmh)));
      alternatives.push({ entryLine,minKmh,high,margin,rank:score(selected) });
    }
  }
}
const best = alternatives.toSorted((a,b) => compare(a.rank,b.rank) ||
  Number(a.minKmh !== undefined) - Number(b.minKmh !== undefined) ||
  (b.margin ?? 0) - (a.margin ?? 0) || a.entryLine - b.entryLine)[0];
const changed = { ...gene, entryLine: best.entryLine };
if (best.minKmh !== undefined) {
  changed.entryLine = best.high ? 0 : best.entryLine;
  changed.fastLine = {
    fromCorner: key % corners.length,
    minKmh: best.minKmh,
    entryLine: best.high ? best.entryLine : 0,
  };
}
const plan = base.plan.with(key, changed);
const id = planId(plan);
const rows = [];
const setting = uniform.find(trial => trial.entryLine === best.entryLine);
for (const [i, offset] of offsets.entries()) {
  const actual = brief(await raceHighway(plan, offset));
  const applied = best.minKmh === undefined || (baseline[i].entryKmh >= best.minKmh) === best.high;
  assert.deepEqual(actual, applied ? setting.rows[i] : baseline[i]);
  rows.push(actual);
}
const candidate = { id, plan, sample: await raceHighway(plan, 0) };
const out = path.join(lab, 'finish-entry-fine-' + base.id + '-' + id + '.json');
atomicJson(out, {
  parent: base.id, sourceGeneration: base.generation, version: base.version,
  key, offsets, baseline, uniform, alternatives, best, rows, candidate,
});
console.log(out, best);
