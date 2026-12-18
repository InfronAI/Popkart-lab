import { raceRank as score, compareRanks as cmp } from '../../core/scoring.mjs';
import { planId as hash } from '../../core/scoring.mjs';
// At the lap line the controller can select a maneuver using the measured crossing speed.
import assert from 'node:assert/strict';
import path from 'node:path';
import { readJson, atomicJson } from '../../../../apps/training-lab/src/storage.mjs';
import { corners, raceHighway } from '../../core/highway-driving.mjs';
const [dir, rootName, approachName, donorName] = process.argv.slice(2);
const source = readJson(path.join(dir, rootName)),
  root = source.candidate ?? source;
const approach = readJson(path.join(dir, approachName)).candidate,
  donor = readJson(path.join(dir, donorName)).candidate;
const key = corners.length,
  gene = approach.plan[key],
  donated = donor.plan[key];
assert.ok(!gene.fastLine);
const dev = [
  0, 0.54, -0.26, 1.89, -0.133, 1.037, 0.87, -1.31, -1.54, -1.6175, 1.3415, 0.550391, -0.163769,
  -0.65898291, -1.69629467, 0.3153, 0.40160526,
];
const brief = (r) => ({
  offset: r.offset,
  timeMs: r.timeMs,
  collisions: r.collisions,
  completed: r.completed,
  entryKmh: r.sectors[key].speed,
  entryMs: r.sectors[key].ms,
  lapEnds: r.lapEnds,
  drifts: r.sectors[key].drifts,
  sprays: r.sectors[key].sprays,
  contacts: r.sectors.filter((s) => s.contacts).map((s) => s.key),
});
async function run(p) {
  const rows = [];
  for (const offset of dev) rows.push(brief(await raceHighway(p, offset)));
  return rows;
}
const orig = await run(root.plan),
  ordinary = await run(approach.plan),
  arms = [],
  options = [];
const med = (v) => v.toSorted((a, b) => a - b)[Math.floor(v.length / 2)];
const edits = [
  { brake: donated.brake },
  {
    brake: donated.brake,
    triggerCurve: donated.triggerCurve,
    hold: donated.hold,
    linkHold: donated.linkHold,
    technique: donated.technique,
  },
];
for (const technique of ['single', 'drag', 'link'])
  for (const hold of [64, 96, 128, 160]) edits.push({ technique, hold, triggerCurve: 0.005 });
const make = (edit, threshold, high) => {
  const originalFields = Object.fromEntries(
    Object.keys(edit).map((k) => [k, gene[k] ?? { triggerCurve: 0.009 }[k]]),
  );
  assert.ok(Object.values(originalFields).every((v) => v !== undefined));
  return approach.plan.with(key, {
    ...gene,
    ...(high ? {} : edit),
    fastLine: { fromCorner: 0, minKmh: threshold, ...(high ? edit : originalFields) },
  });
};
for (const edit of edits) {
  const rows = await run(approach.plan.with(key, { ...gene, ...edit }));
  arms.push({ edit, rows });
  for (const [i, r] of rows.entries()) {
    assert.equal(r.entryKmh, ordinary[i].entryKmh);
    assert.equal(r.entryMs, ordinary[i].entryMs);
  }
  const speeds = rows.map((r) => r.entryKmh),
    lo = Math.floor(Math.min(...speeds) / 5) * 5,
    hi = Math.ceil(Math.max(...speeds) / 5) * 5;
  for (let threshold = lo; threshold <= hi; threshold += 5)
    for (const high of [true, false]) {
      const take = rows.map((r) => r.entryKmh >= threshold === high);
      if (take.every(Boolean) || take.every((x) => !x)) continue;
      const predicted = rows.map((r, i) => (take[i] ? r : ordinary[i]));
      if (predicted.some((r, i) => !r.completed || r.collisions > orig[i].collisions)) continue;
      const rank = score(predicted),
        saved = med(predicted.map((r, i) => orig[i].timeMs - r.timeMs));
      const fixed = predicted.slice(0, 11),
        fixedSaved = med(fixed.map((r, i) => orig[i].timeMs - r.timeMs));
      if (
        fixedSaved < 0 ||
        Math.max(...fixed.map((r) => r.timeMs)) > Math.max(...orig.slice(0, 11).map((r) => r.timeMs))
      )
        continue;
      if (saved >= 0 && cmp(rank, score(orig)) < 0)
        options.push({
          edit,
          threshold,
          high,
          rank,
          saved,
          fixedSaved,
          triggered: take.filter(Boolean).length,
          predicted,
        });
    }
}
options.sort((a, b) => cmp(a.rank, b.rank) || b.fixedSaved - a.fixedSaved || b.saved - a.saved);
const best = options[0];
let candidate;
if (best) {
  const plan = make(best.edit, best.threshold, best.high);
  assert.deepEqual(await run(plan), best.predicted);
  candidate = { id: hash(plan), plan, sample: await raceHighway(plan, 0) };
}
const out = path.join(
  dir,
  'lap-start-' + root.id + '-' + approach.id + '-' + (candidate?.id ?? 'none') + '.json',
);
atomicJson(out, {
  parent: root.id,
  sourceGeneration: source.generation ?? source.sourceGeneration,
  version: source.version,
  approach: approach.id,
  donor: donor.id,
  key,
  dev,
  orig,
  ordinary,
  arms,
  options: options.map(({ predicted, ...o }) => o),
  ...(candidate && { candidate }),
});
console.log(out, best?.threshold, best?.high, best?.edit);
