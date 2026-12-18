import { raceRank as score, compareRanks as cmp } from '../../core/scoring.mjs';
import { planId as id } from '../../core/scoring.mjs';
// Tune the penultimate and last turn together under each turn's lookahead limit.
import assert from 'node:assert/strict';
import path from 'node:path';
import { readJson, atomicJson } from '../../../../apps/training-lab/src/storage.mjs';
import { raceHighway } from '../../core/highway-driving.mjs';

const [dir, file, mode = 'look', ...caseArgs] = process.argv.slice(2);
assert.ok(['look', 'lookMax', 'line', 'entryLine'].includes(mode));
const reference = readJson(path.join(dir, file)),
  base = reference.candidate ?? reference;
const last = base.plan.length - 1,
  prior = last - 1;
const cases = caseArgs.map(Number);
assert.ok(cases.every(Number.isFinite));
const offsets = [...new Set([
  ...cases,
  0, 1.3415, -0.133, -1.6175, -0.26, 0.54, 1.89, 1.037, 0.87, -1.31, -1.54, 0.550391, -1.69629467,
  -0.163769, 0.3153,
])];
const median = (a) => a.toSorted((x, y) => x - y)[Math.floor(a.length / 2)];
const cache = new Map();
async function sample(plan, starts) {
  const key = id(plan);
  if (!cache.has(key)) cache.set(key, new Map());
  const m = cache.get(key),
    rows = [];
  for (const offset of starts) {
    if (!m.has(offset)) {
      const r = await raceHighway(plan, offset);
      m.set(offset, {
        offset,
        timeMs: r.timeMs,
        completed: r.completed,
        collisions: r.collisions,
        tail: r.sectors
          .slice(prior)
          .map(({ ms, speed, duration, exitSpeed, contacts }) => ({
            ms,
            speed,
            duration,
            exitSpeed,
            contacts,
          })),
      });
    }
    rows.push(m.get(offset));
  }
  return rows;
}
function settings(key) {
  const start = base.plan[key][mode] ?? (mode === 'lookMax' ? 60 : 0);
  if (mode === 'lookMax') return [...new Set([start, 54, 57, 59, 62, 64, 68])];
  return [
    ...new Set(
      mode === 'look'
        ? [start, 0.83, 0.94, 1.02, 1.1, 1.2]
        : [start, start - 3, start - 1.5, start + 1.5, start + 3],
    ),
  ];
}
const baseline = await sample(base.plan, offsets),
  trials = [];
for (const right of settings(prior))
  for (const left of settings(last)) {
    const plan = base.plan.slice();
    for (const [key, value] of [[prior, right], [last, left]]) {
      const current = plan[key][mode] ?? (mode === 'lookMax' ? 60 : 0);
      if (value !== current) plan[key] = { ...plan[key], [mode]: value };
    }
    const rows = await sample(plan, offsets.slice(0, 4));
    trials.push({ id: id(plan), right, left, plan, rank: score(rows), rows });
  }
const signatures = new Set(),
  best = trials.find((t) => t.id === base.id);
assert.ok(best);
let winner = { ...best, rows: baseline, rank: score(baseline) };
for (const t of trials.toSorted((a, b) => cmp(a.rank, b.rank))) {
  const sig = JSON.stringify(t.rows.map((r) => [r.timeMs, r.collisions, r.tail[0].duration]));
  if (signatures.has(sig)) continue;
  signatures.add(sig);
  if (signatures.size > 10) break;
  t.rows = await sample(t.plan, offsets);
  t.rank = score(t.rows);
  for (const [i, r] of t.rows.entries()) {
    assert.equal(r.tail[0].ms, baseline[i].tail[0].ms);
    assert.equal(r.tail[0].speed, baseline[i].tail[0].speed);
  }
  if (cmp(t.rank, winner.rank) < 0 && median(t.rows.map((r, i) => baseline[i].timeMs - r.timeMs)) >= 0)
    winner = t;
}
const output = path.join(dir, 'finish-look-' + mode + '-' + base.id + '-' + winner.id + '.json');
atomicJson(output, {
  version: reference.version,
  parent: base.id,
  sourceGeneration: reference.sourceGeneration ?? reference.generation,
  mode,
  offsets,
  baseline,
  trials: trials.map(({ plan, ...rest }) => rest),
  chosen: { right: winner.right, left: winner.left },
  candidate: { id: winner.id, plan: winner.plan, sample: await raceHighway(winner.plan, 0) },
});
console.log(output, winner.right, winner.left);
