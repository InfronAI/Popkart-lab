import { planId } from '../../core/scoring.mjs';
// Cross the donor's line, drift timing, and pedal settings only on ordinary ring entries.
import assert from 'node:assert/strict';
import path from 'node:path';
import { readJson, atomicJson } from '../../../../apps/training-lab/src/storage.mjs';
import { corners, raceHighway } from '../../core/highway-driving.mjs';

const [sourceFile, donorFile, mode] = process.argv.slice(2),
  source = readJson(sourceFile),
  donorSource = readJson(donorFile),
  donor = donorSource.candidate;
const base = source.candidate ?? source,
  key = corners.length + 13,
  original = base.plan[key];
assert.ok(original.fastLine);
assert.ok(!mode || mode === 'timing' || mode === 'neighbor');
const fields = [
  ['look', 'line', 'entryLine'],
  ['lead', 'hold', 'triggerCurve'],
  ['coastBand', 'boost'],
];
const defaults = { coastBand: 0, triggerCurve: 0.009 };
const offsets = [
  0, -1.84714904, -1.18645548, 1.12989448, -1.69629467, -0.163769, -0.437698, -0.65898291, -1.87954895,
  -0.26, 0.54, 1.89, -1.31, 0.87, -1.6175, 1.3415, 1.037,
];
const rows = [],
  plans = [];
const edits =
  mode === 'neighbor'
    ? [
        {},
        ...[-32, -16, 0, 16, 32].flatMap((holdDelta) =>
          [-4, 0, 4].map((leadDelta) => ({
            hold: Math.max(16, original.hold + holdDelta),
            lead: original.lead + leadDelta,
          })),
        ),
      ]
    : mode === 'timing'
      ? [
          {},
          ...[96, 128, 160, 192].flatMap((hold) =>
            [-25, donor.plan[key].lead, 0].flatMap((lead) =>
              [0.008, donor.plan[key].triggerCurve].map((triggerCurve) => ({ hold, lead, triggerCurve })),
            ),
          ),
        ]
      : Array.from({ length: 8 }, (_, mask) =>
          Object.fromEntries(
            fields
              .filter((_, i) => mask & (1 << i))
              .flat()
              .map((f) => [f, donor.plan[key][f] ?? defaults[f]]),
          ),
        );
for (const [mask, edit] of edits.entries()) {
  let gene = original;
  if (mask) {
    gene = { ...original, fastLine: { ...original.fastLine } };
    for (const [f, value] of Object.entries(edit)) {
      gene.fastLine[f] = original.fastLine[f] ?? original[f] ?? defaults[f];
      assert.notEqual(gene.fastLine[f], undefined);
      assert.notEqual(value, undefined);
      gene[f] = value;
    }
    const effective = ({ fastLine, ...ordinary }) => {
      const { fromCorner, minKmh, ...override } = fastLine;
      return { ...defaults, ...ordinary, ...override };
    };
    assert.deepEqual(effective(gene), effective(original));
  }
  const plan = base.plan.with(key, gene),
    rowsForPlan = [];
  plans.push(plan);
  for (const [i, offset] of offsets.entries()) {
    const r = await raceHighway(plan, offset),
      s = r.sectors[key];
    const row = {
      offset,
      completed: r.completed,
      timeMs: r.timeMs,
      collisions: r.collisions,
      approachMs: s.ms,
      entryKmh: s.speed,
      hot: s.fastLine.applied,
      ringMs: s.duration,
      exitKmh: s.exitSpeed,
      sprays: s.sprays,
      followingSprays: r.sectors[key + 1].sprays,
      ringContacts: s.contacts,
    };
    if (mask) {
      const old = rows[0].runs[i];
      assert.equal(old.approachMs, row.approachMs);
      assert.equal(old.entryKmh, row.entryKmh);
      assert.equal(old.hot, row.hot);
      if (row.hot) assert.deepEqual(row, old);
    }
    rowsForPlan.push(row);
  }
  const times = rowsForPlan.map((r) => r.timeMs).toSorted((a, b) => a - b);
  rows.push({
    mask,
    edit,
    runs: rowsForPlan,
    failed: rowsForPlan.filter((r) => !r.completed).length,
    contacts: rowsForPlan.reduce((s, r) => s + r.collisions, 0),
    score: times[Math.floor(times.length / 2)], worstMs: times.at(-1),
  });
}
const selected = rows.toSorted(
  (a, b) => a.failed - b.failed || a.contacts - b.contacts || a.score - b.score || a.worstMs - b.worstMs,
)[0];
const plan = plans[selected.mask],
  id = planId(plan);
const candidate = { id, plan, sample: await raceHighway(plan, 0) };
const output = path.join(
  path.dirname(donorFile),
  (mode ? 'ring-' + mode + '-' : 'ring-transfer-') + base.id + '-' + donor.id + '-' + id + '.json',
);
atomicJson(output, {
  version: source.version,
  sourceGeneration: donorSource.sourceGeneration,
  parent: base.id,
  donor: donor.id,
  fields,
  offsets,
  rows,
  selected: selected.mask,
  candidate,
});
console.log(output, selected.mask, candidate.sample.timeMs);
