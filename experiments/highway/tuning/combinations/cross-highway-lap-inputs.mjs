import { raceRank as score, compareRanks as cmp } from '../../core/scoring.mjs';
import { planId as hash } from '../../core/scoring.mjs';
// Test which parts of the other lap's corner setup carry over to the receiving lap.
import assert from 'node:assert/strict';
import path from 'node:path';
import { atomicJson, readJson } from '../../../../apps/training-lab/src/storage.mjs';
import { corners, raceHighway } from '../../core/highway-driving.mjs';

const [file, lab, target, mode = 'cross', ...caseArgs] = process.argv.slice(2);
const source = readJson(file),
  base = source.candidate ?? source,
  key = Number(target);
assert.ok(Number.isSafeInteger(key) && key >= 0 && key < base.plan.length);
assert.equal(base.plan.length, 2 * corners.length);
assert.ok(['cross', 'timing', 'donor-drift', 'hold-lead', 'pedals', 'line', 'fine-line', 'blend-line', 'fine-grip', 'release'].includes(mode));
const opposite = (key + corners.length) % base.plan.length;
const donor = base.plan[opposite],
  original = base.plan[key];
const fields = [
  ['technique', 'hold', 'lead', 'triggerCurve', 'linkHold', 'counter'],
  ['look', 'line', 'entryLine', 'deadband'],
  ['grip', 'brake', 'coastBand', 'boost', 'ex', 'nitroAfter'],
];
const extraOffsets = caseArgs.map(Number);
assert.ok(extraOffsets.every(Number.isFinite));
const offsets = [...new Set([
  0, -1.84714904, -1.18645548, -1.69629467, 0.54, -0.437698, 1.12989448, -0.163769, -1.77967889,
  -0.65898291, -1.87954895, -0.26, 1.89, -1.31, 0.87, -1.6175, 1.3415, 1.037, -0.133, -1.54, 0.40160526,
  ...extraOffsets,
])];
function candidateEdits() {
  switch (mode) {
    case 'donor-drift':
      assert.ok(['single', 'drag', 'link'].includes(donor.technique));
      return [{}, ...[-96, -48, 0, 48].flatMap(holdShift =>
        [-24, 0, 24].map(leadShift => ({
          ...Object.fromEntries(fields[0].map(field => [field, donor[field]])),
          hold: Math.max(16, donor.hold + holdShift),
          lead: donor.lead + leadShift,
        })),
      )];
    case 'hold-lead':
      return [{}, ...[-32,-16,0,16,32,48].flatMap(delta =>
        [-8,-4,0,4,8].map(shift => ({
          hold: Math.max(16, original.hold + delta),
          lead: original.lead + shift,
        })),
      )];
    case 'blend-line': {
      const axes = ['look', 'line', 'entryLine'].filter(field => donor[field] !== original[field]);
      const groups = [...axes.map(field => [field]), axes];
      return [{}, ...groups.flatMap(group => [0.125, 0.25, 0.5, 0.75, 1].map(fraction =>
        Object.fromEntries(group.map(field => [
          field, original[field] + fraction * (donor[field] - original[field]),
        ])),
      ))];
    }
    case 'cross':
      return Array.from({ length: 8 }, (_, mask) =>
        Object.fromEntries(
          fields
            .filter((_, j) => mask & (1 << j))
            .flat()
            .map((field) => [field, donor[field]]),
        ),
      );
    case 'release':
      return [
        {},
        ...[0, 10, 20, 30, 50, 75, 100, 150, 300].flatMap((nitroAfter) =>
          [true, false].map((ex) => ({ nitroAfter, ex })),
        ),
      ];
    case 'fine-grip':
      return [
        {},
        ...[0.96, 1.025, 1.05, 1.075, 1.1, 1.125, 1.15, 1.175, 1.2].flatMap((factor) =>
          [0.9, 1, 1.1].map((brakeFactor) => ({
            grip: original.grip * factor,
            brake: original.brake * brakeFactor,
          })),
        ),
      ];
    case 'line': {
      const lines = [
        ...new Set([original.line - 2, original.line - 1, original.line, donor.line, original.line + 2]),
      ];
      return [
        {},
        ...lines.flatMap((line) => [0.003, 0.008, 0.016, 0.023].map((deadband) => ({ line, deadband }))),
      ];
    }
    case 'fine-line':
      return [{}, ...[-1.5, -1, -0.5, -0.25, 0, 0.25, 0.5, 1, 1.5].flatMap(shift =>
        [-0.5, 0, 0.5].map(entryShift => ({
          line: original.line + shift,
          entryLine: (original.entryLine ?? 0) + entryShift,
        })),
      )];
    case 'pedals':
      return [
        {},
        ...[true, false].flatMap((ex) =>
          [0, 4, 9].flatMap((coastBand) =>
            [0.88, 1, 1.2].map((factor) => ({ ex, coastBand, grip: original.grip * factor })),
          ),
        ),
      ];
    case 'timing':
      return [
        {},
        ...['drag', 'single'].flatMap((technique) =>
          [64, 96, 128, 160, 192].flatMap((hold) =>
            [-25, 0].map((lead) => ({ lead, triggerCurve: donor.triggerCurve ?? 0.009, technique, hold })),
          ),
        ),
      ];
  }
}
const edits = candidateEdits();
assert.equal(base.id, hash(base.plan));
const cache = new Map();
async function sample(plan, starts) {
  const id = hash(plan),
    rows = [];
  for (const offset of starts) {
    const k = id + '/' + offset;
    if (!cache.has(k)) {
      const r = await raceHighway(plan, offset),
        s = r.sectors[key];
      cache.set(k, {
        offset,
        completed: r.completed,
        timeMs: r.timeMs,
        collisions: r.collisions,
        lapMs: r.lapEnds[0],
        entryMs: s.ms,
        entryKmh: s.speed,
        sectorMs: s.duration,
        exitKmh: s.exitSpeed,
        sprays: s.sprays,
        nextMs: r.sectors[key + 1]?.duration,
        contacts: r.sectors.filter((x) => x.contacts).map((x) => x.key),
      });
    }
    rows.push(cache.get(k));
  }
  return rows;
}
const median = (a) => a.toSorted((x, y) => x - y)[Math.floor(a.length / 2)];
const baseline = await sample(base.plan, offsets),
  trials = [],
  plans = new Map();
for (const [index, edit] of edits.entries()) {
  const gene = { ...original };
  for (const [k, v] of Object.entries(edit)) {
    if (v === undefined) delete gene[k];
    else gene[k] = v;
  }
  const plan = base.plan.with(key, gene),
    id = hash(plan);
  if (plans.has(id)) continue;
  plans.set(id, plan);
  const rows = await sample(plan, mode === 'cross' ? offsets : offsets.slice(0, 6));
  trials.push({ index, edit, id, rows, score: score(rows) });
}
const sig = new Set();
const finalists =
  mode === 'cross'
    ? trials
    : trials
        .toSorted((a, b) => cmp(a.score, b.score))
        .filter((t) => {
          const s = JSON.stringify(t.rows.map((r) => [r.timeMs, r.collisions]));
          if (sig.has(s)) return false;
          sig.add(s);
          return true;
        })
        .slice(0, 6);
let winner = { id: base.id, score: score(baseline) };
for (const t of finalists) {
  t.rows = await sample(plans.get(t.id), offsets);
  t.score = score(t.rows);
  for (const [i, r] of t.rows.entries()) {
    assert.equal(r.entryMs, baseline[i].entryMs);
    assert.equal(r.entryKmh, baseline[i].entryKmh);
  }
  if (cmp(t.score, winner.score) < 0 && median(t.rows.map((r, i) => baseline[i].timeMs - r.timeMs)) >= 0)
    winner = t;
}
const plan = plans.get(winner.id),
  candidate = { id: winner.id, plan, sample: await raceHighway(plan, 0) };
const caseTag = extraOffsets.length ? '-' + hash(extraOffsets).slice(0, 8) : '';
const out = path.join(lab, 'lap-inputs-' + mode + '-' + key + '-' + base.id + '-' + candidate.id + caseTag + '.json');
atomicJson(out, {
  parent: base.id,
  sourceGeneration: source.generation ?? source.sourceGeneration,
  version: source.version,
  key,
  opposite,
  fields,
  offsets,
  baseline,
  trials,
  selected: winner.id,
  runs: cache.size + 1,
  candidate,
});
console.log(out, candidate.sample.timeMs, cache.size + 1);
