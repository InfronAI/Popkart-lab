import { planId as id } from '../../core/scoring.mjs';
// Try adjacent donor sectors together. Subdivide rejected changes and keep complete race results.
import assert from 'node:assert/strict';
import path from 'node:path';
import { atomicJson, readJson } from '../../../../apps/training-lab/src/storage.mjs';
import { corners, raceHighway } from '../../core/highway-driving.mjs';

const [referencePath, donorPath] = process.argv.slice(2);
const reference = readJson(referencePath),
  donor = readJson(donorPath);
assert.equal(reference.version, donor.version);
const original = reference.plan,
  faster = donor.candidate.plan;
assert.equal(id(original), reference.id);
assert.equal(id(faster), donor.candidate.id);
assert.equal(original.length, 2 * corners.length);
assert.equal(faster.length, original.length);
const development = [0, 0.54, -0.133, 1.037, -1.6175, 1.3415, -1.31, -0.26, 0.87];
const fresh = Array.from({ length: 37 }, (_, i) => (-194321 + 10775 * i) / 100000);
assert.ok(fresh.every((x) => !development.includes(x)));
const memo = new Map();
async function sample(plan, offsets) {
  const digest = id(plan);
  const rows = [];
  for (const offset of offsets) {
    const key = digest + '/' + offset;
    if (!memo.has(key)) {
      const r = await raceHighway(plan, offset);
      memo.set(key, {
        offset,
        completed: r.completed,
        timeMs: r.timeMs,
        collisions: r.collisions,
        lapEnds: r.lapEnds,
        contacts: r.sectors.filter((s) => s.contacts).map((s) => [s.key, s.contacts]),
      });
    }
    rows.push(memo.get(key));
  }
  return rows;
}
const median = (xs) => xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)];
function stats(rows) {
  return {
    done: rows.filter((r) => r.completed).length,
    contacts: rows.reduce((n, r) => n + r.collisions, 0),
    medianMs: median(rows.map((r) => r.timeMs)),
    worstMs: Math.max(...rows.map((r) => r.timeMs)),
  };
}
let current = original,
  incumbent = await sample(current, development);
const originalRows = incumbent;
const trials = [];
async function attempt(keys) {
  if (!keys.length) return;
  const proposal = current.map((g, k) => (keys.includes(k) ? faster[k] : g));
  const rows = await sample(proposal, development);
  const before = stats(incumbent),
    after = stats(rows);
  const saving = median(rows.map((r, i) => incumbent[i].timeMs - r.timeMs));
  const accepted =
    after.done === rows.length &&
    after.contacts <= before.contacts &&
    saving >= 0 &&
    after.worstMs <= before.worstMs &&
    (saving > 0 || after.contacts < before.contacts || after.worstMs < before.worstMs);
  trials.push({ base: id(current), candidate: id(proposal), keys, rows, before, after, saving, accepted });
  if (accepted) {
    current = proposal;
    incumbent = rows;
    console.log('using', keys, after, saving);
    return;
  }
  if (keys.length > 1) {
    const split = Math.floor(keys.length / 2);
    await attempt(keys.slice(split));
    await attempt(keys.slice(0, split));
  }
}
for (let lap = 1; lap >= 0; lap--) {
  for (const [left, right] of [
    [14, 19],
    [9, 14],
    [4, 9],
    [0, 4],
  ]) {
    const keys = Array.from({ length: right - left }, (_, i) => lap * corners.length + left + i).filter(
      (i) => JSON.stringify(current[i]) !== JSON.stringify(faster[i]),
    );
    await attempt(keys);
  }
}
const paired = [];
for (const offset of fresh) {
  const [base] = await sample(original, [offset]),
    [selected] = await sample(current, [offset]),
    [raw] = await sample(faster, [offset]);
  paired.push({ offset, base, selected, raw });
}
const report = {
  version: reference.version,
  parent: reference.id,
  sourceGeneration: reference.generation,
  donor: donor.candidate.id,
  donorGeneration: donor.sourceGeneration,
  development,
  fresh,
  originalRows,
  trials,
  rows: incumbent,
  paired,
  runs: memo.size + 1,
  candidate: { id: id(current), plan: current, sample: await raceHighway(current, 0) },
};
const out = path.join(
  path.dirname(donorPath),
  'splice-' + reference.id + '-' + donor.candidate.id + '.json',
);
atomicJson(out, report);
console.log(out, report.runs);
