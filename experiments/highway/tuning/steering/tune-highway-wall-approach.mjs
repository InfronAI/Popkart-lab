import { planId as digest } from '../../core/scoring.mjs';
// Isolate the approach or the bend on a reproduced contact, then score two-lap finishes.
import assert from 'node:assert/strict';
import path from 'node:path';
import { atomicJson, readJson } from '../../../../apps/training-lab/src/storage.mjs';
import { raceHighway } from '../../core/highway-driving.mjs';

const [lab, input, contactArg, keyArg, mode, ...neighborArgs] = process.argv.slice(2);
const source = readJson(input),
  contact = Number(contactArg),
  key = Number(keyArg);
assert.ok(Number.isSafeInteger(key) && key >= 1 && Number.isFinite(contact));
assert.ok(['entry', 'corner', 'timing', 'entry-pedals', 'corner-pedals'].includes(mode));
const target = mode.startsWith('corner') ? key : key - 1,
  gene = source.plan[target];
const neighbors = neighborArgs.length ? neighborArgs.map(Number) : [0.549, 0.552];
assert.ok(neighbors.every(Number.isFinite));
const probe = [contact, ...neighbors, 0];
const train = [
  ...new Set([
    ...probe,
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
    0.56,
    -1.69629467,
  ]),
];
const edits = [{}];
if (mode.endsWith('-pedals')) {
  for (const gripFactor of [0.55, 0.75, 0.9, 1.1])
    for (const brakeFactor of [0.75, 1, 1.25])
      edits.push({ grip: gene.grip * gripFactor, brake: gene.brake * brakeFactor });
  for (const coastBand of [0, 3, 7]) edits.push({ coastBand });
  for (const nitroAfter of [20, 60, 120]) edits.push({ nitroAfter });
  edits.push({ ex: false });
} else if (mode === 'timing') {
  for (const hold of [-64, -32, -16, 0, 16, 32, 64])
    for (const lead of [-4, 0, 4])
      edits.push({ hold: Math.max(0, gene.hold + hold), lead: gene.lead + lead });
  for (const triggerCurve of [0.003, 0.006, 0.012, 0.015]) edits.push({ triggerCurve });
  for (const technique of ['grip', 'drag']) edits.push({ technique });
} else {
  for (const field of ['line', 'entryLine'])
    for (const d of [-1, -0.5, -0.25, 0.25, 0.5, 1]) edits.push({ [field]: gene[field] + d });
  for (const factor of [0.95, 0.975, 0.99, 1.01, 1.025, 1.05]) edits.push({ look: gene.look * factor });
  for (const deadband of [0.014, 0.017, 0.02, 0.022, 0.024, 0.026, 0.029, 0.032]) edits.push({ deadband });
  for (const factor of [0.9, 0.97, 1.03, 1.1]) edits.push({ grip: gene.grip * factor });
}
const attempts = [],
  plans = new Map();
assert.equal(digest(source.plan), source.id);
async function run(plan, offset) {
  const r = await raceHighway(plan, offset),
    s = r.sectors[target];
  return {
    offset,
    completed: r.completed,
    collisions: r.collisions,
    timeMs: r.timeMs,
    entryMs: s.ms,
    entryKmh: s.speed,
    contacts: r.sectors.filter((s) => s.contacts).map((s) => s.key),
  };
}
const baseline = await Promise.all(train.map((offset) => run(source.plan, offset)));
assert.ok(baseline[0].contacts.includes(key));
for (const edit of edits.slice(1)) {
  const plan = source.plan.with(target, { ...gene, ...edit }),
    id = digest(plan);
  if (plans.has(id) || id === source.id) continue;
  plans.set(id, plan);
  const rows = [];
  for (const [i, offset] of train.entries()) {
    const r = await run(plan, offset);
    assert.equal(r.entryMs, baseline[i].entryMs);
    assert.equal(r.entryKmh, baseline[i].entryKmh);
    rows.push(r);
    if (!r.completed || r.collisions > baseline[i].collisions || (i === 0 && r.collisions)) break;
  }
  attempts.push({ id, edit, rows });
}
const median = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
};
const finalists = attempts.filter(
  (t) =>
    t.rows.length === train.length &&
    t.rows.every((r, i) => r.completed && r.collisions <= baseline[i].collisions),
);
for (const t of finalists) {
  const savings = t.rows.map((r, i) => baseline[i].timeMs - r.timeMs);
  t.medianMs = median(savings);
  t.worstMs = Math.max(...t.rows.map((r) => r.timeMs));
  t.slowestLossMs = -Math.min(...savings);
}
finalists.sort(
  (a, b) => b.medianMs - a.medianMs || a.worstMs - b.worstMs || a.slowestLossMs - b.slowestLossMs,
);
const best = finalists[0];
const candidate = best && {
  id: best.id,
  plan: plans.get(best.id),
  sample: await raceHighway(plans.get(best.id), 0),
};
const file = path.join(lab, 'wall-' + mode + '-' + source.id + '-' + (candidate?.id ?? 'none') + '.json');
atomicJson(file, {
  version: source.version,
  parent: source.id,
  sourceGeneration: source.generation,
  key,
  target,
  mode,
  train,
  baseline,
  attempts,
  finalists: finalists.map((t) => t.id),
  ...(candidate && { candidate }),
});
console.log(file, best?.edit, best?.medianMs);
