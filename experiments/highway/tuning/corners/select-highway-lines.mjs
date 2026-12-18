import { raceRank as score, compareRanks } from '../../core/scoring.mjs';
import { planId as digest } from '../../core/scoring.mjs';
// Test complete two-lap combinations on development grids before opening the test grid.
import assert from 'node:assert/strict';
import path from 'node:path';
import { atomicJson, readJson } from '../../../../apps/training-lab/src/storage.mjs';
import { raceHighway, corners } from '../../core/highway-driving.mjs';

const [refinementPath, livePath] = process.argv.slice(2);
if (!refinementPath) throw Error('Requires per-corner fine-tuning result file');
const dir = path.dirname(refinementPath),
  refinement = readJson(refinementPath);
const live = readJson(livePath ?? path.join(dir, 'search.json'));
const original = live.candidate ?? live.elites?.[0] ?? { id: live.id, plan: live.plan, sample: live.row };
const other = refinement.candidate;
assert.equal(live.version, refinement.version);
assert.equal(digest(original.plan), original.id);
assert.equal(digest(other.plan), other.id);
assert.equal(original.plan.length, 2 * corners.length);
const selections = new Map();
function register(name, plan) {
  const id = digest(plan);
  if (!selections.has(id)) selections.set(id, { name, id, plan });
}
register('Continuous search', original.plan);
register('per-corner fine-tuning', other.plan);
register(
  'replace selected parameters only',
  original.plan.map((g, i) => ({ ...g, ...refinement.trials[i].selected })),
);
register(
  'replace selected corners',
  original.plan.map((g, i) => (refinement.trials[i].selected ? other.plan[i] : g)),
);
register(
  'first lap fine-tuning',
  original.plan.map((g, i) => (i < corners.length ? other.plan[i] : g)),
);
register(
  'second lap fine-tuning',
  original.plan.map((g, i) => (i >= corners.length ? other.plan[i] : g)),
);
const median = (xs) => xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)];
const brief = (r) => ({
  offset: r.offset,
  completed: r.completed,
  progress: r.progress,
  timeMs: r.timeMs,
  collisions: r.collisions,
});
for (const choice of selections.values()) {
  choice.rows = [];
  for (const offset of refinement.train) {
    const r = await raceHighway(choice.plan, offset);
    if (offset === 0) choice.sample = r;
    choice.rows.push(brief(r));
  }
  choice.score = score(choice.rows);
  console.log(choice.name, choice.score);
}
const winner = [...selections.values()].toSorted((a, b) => compareRanks(a.score, b.score))[0];
const paired = [];
for (const entry of refinement.paired) {
  const offset = entry.parent.offset;
  const current = await raceHighway(original.plan, offset);
  const selected =
    winner.id === original.id
      ? current
      : winner.id === other.id
        ? entry.refined
        : await raceHighway(winner.plan, offset);
  paired.push({ offset, original: current, selected });
}
const output = path.join(dir, 'mix-' + refinement.id + '-' + original.id + '.json');
atomicJson(output, {
  version: live.version,
  sourceGeneration: winner.id === other.id ? refinement.sourceGeneration : (live.validation?.generation ?? live.sourceGeneration ?? live.generation),
  parent: winner.id === other.id ? refinement.parent : original.id,
  comparedAgainst: original.id,
  refinement: refinement.id,
  train: refinement.train,
  test: refinement.test,
  candidates: [...selections.values()].map(({ sample, ...c }) => c),
  candidate: winner,
  paired,
});
console.log(output);
