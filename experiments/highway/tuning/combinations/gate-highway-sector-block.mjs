import { planId } from '../../core/scoring.mjs';
// Choose a contiguous maneuver from one upstream speed reading shared by every changed bend.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { atomicJson, readJson } from '../../../../apps/training-lab/src/storage.mjs';
import { raceHighway, corners } from '../../core/highway-driving.mjs';
const [dir, referenceFile, donorFile] = process.argv.slice(2);
const ref = readJson(path.join(dir, referenceFile)),
  src = readJson(path.join(dir, donorFile)),
  base = ref.candidate ?? ref,
  donor = src.candidate ?? src;
assert.equal(ref.version, src.version);
const keys = base.plan.flatMap((g, k) => (JSON.stringify(g) !== JSON.stringify(donor.plan[k]) ? [k] : []));
assert.ok(
  keys.length &&
    keys.every(
      (k) =>
        Math.floor(k / corners.length) === Math.floor(keys[0] / corners.length) &&
        !base.plan[k].fastLine &&
        !donor.plan[k].fastLine,
    ),
);
const first = keys[0],
  begin = Math.floor(first / corners.length) * corners.length;
const fixed = [0, 0.54, -0.26, 1.89, -0.133, 1.037, 0.87, -1.31, -1.54, -1.6175, 1.3415];
const seed = 'block-gate-v1/' + base.id + '/' + donor.id;
const dev = [
  ...fixed,
  0.550391,
  -0.163769,
  -1.69629467,
  ...Array.from({ length: 17 }, (_, i) => {
    const u =
      createHash('sha256')
        .update(seed + '/' + i)
        .digest()
        .readUInt32BE() /
      2 ** 32;
    return Number((-2 + (4 * (i + u)) / 17).toFixed(8));
  }),
];
const summary = (r) => ({
  offset: r.offset,
  timeMs: r.timeMs,
  completed: r.completed,
  collisions: r.collisions,
  entry: r.sectors.slice(begin, first + 1).map(({ speed, ms }) => ({ speed, ms })),
  splits: r.sectors
    .slice(first, keys.at(-1) + 1)
    .map(({ duration, contacts, drifts, sprays }) => ({ duration, contacts, drifts, sprays })),
});
const arms = [];
for (const p of [base.plan, donor.plan]) {
  const rows = [];
  for (const offset of dev) rows.push(summary(await raceHighway(p, offset)));
  arms.push(rows);
}
const [a, b] = arms;
for (const [i, r] of a.entries()) assert.deepEqual(r.entry, b[i].entry);
const med = (v) => {
  const s = v.toSorted((x, y) => x - y);
  return (s[Math.floor((s.length - 1) / 2)] + s[Math.floor(s.length / 2)]) / 2;
};
const maxTime = (rows) => Math.max(...rows.map((r) => r.timeMs)),
  options = [];
for (let from = begin; from <= first; from++) {
  const speeds = a.map((r) => r.entry[from - begin].speed);
  // Whole km/h thresholds keep the operating range visible in the replay.
  for (let minKmh = Math.ceil(Math.min(...speeds)); minKmh <= Math.floor(Math.max(...speeds)); minKmh++)
    for (const high of [true, false]) {
      const active = speeds.map((v) => v >= minKmh === high);
      if (active.filter(Boolean).length < 3 || active.filter((x) => !x).length < 3) continue;
      const rows = a.map((r, i) => (active[i] ? b[i] : r));
      if (rows.some((r, i) => !r.completed || r.collisions > a[i].collisions)) continue;
      const delta = rows.map((r, i) => a[i].timeMs - r.timeMs),
        fixedRows = rows.slice(0, fixed.length);
      if (med(delta.slice(0, fixed.length)) < 0 || maxTime(fixedRows) > maxTime(a.slice(0, fixed.length)))
        continue;
      if (med(delta) <= 0 || maxTime(rows) > maxTime(a)) continue;
      options.push({
        from,
        minKmh,
        high,
        medianMs: med(delta),
        meanMs: delta.reduce((s, v) => s + v, 0) / delta.length,
        worstMs: maxTime(rows),
        active: active.filter(Boolean).length,
      });
    }
}
options.sort((x, y) => y.medianMs - x.medianMs || x.worstMs - y.worstMs || y.meanMs - x.meanMs);
const best = options[0];
let candidate;
if (best) {
  const plan = structuredClone(base.plan);
  for (const k of keys) {
    const regular = best.high ? base.plan[k] : donor.plan[k],
      other = best.high ? donor.plan[k] : base.plan[k],
      override = {};
    for (const f of new Set([...Object.keys(regular), ...Object.keys(other)])) {
      if (regular[f] === other[f]) continue;
      const value = other[f] ?? { triggerCurve: 0.009, deadband: 0.023, coastBand: 0, nitroAfter: 0 }[f];
      assert.notEqual(value, undefined);
      override[f] = value;
    }
    plan[k] = { ...regular, fastLine: { fromCorner: best.from - begin, minKmh: best.minKmh, ...override } };
  }
  for (const [i, offset] of dev.entries()) {
    const r = await raceHighway(plan, offset),
      above = a[i].entry[best.from - begin].speed >= best.minKmh;
    assert.ok(keys.every((k) => r.sectors[k].fastLine.applied === above));
    assert.deepEqual(summary(r), above === best.high ? b[i] : a[i]);
  }
  candidate = {
    id: planId(plan),
    plan,
    sample: await raceHighway(plan, 0),
  };
}
const filename = path.join(
  dir,
  'block-gate-' + base.id + '-' + donor.id + '-' + (candidate?.id ?? 'none') + '.json',
);
atomicJson(filename, {
  version: ref.version,
  parent: base.id,
  sourceGeneration: ref.generation ?? ref.sourceGeneration,
  donor: donor.id,
  keys,
  dev,
  arms,
  options,
  ...(candidate && { candidate }),
});
console.log(filename, best);
