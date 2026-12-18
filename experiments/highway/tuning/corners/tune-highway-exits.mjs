import { raceRank as rank } from '../../core/scoring.mjs';
import { planId as digest } from '../../core/scoring.mjs';
// Carry the exit speed and inventory through the bridge and the following ring entry.
import assert from 'node:assert/strict';
import path from 'node:path';
import { corners, raceHighway } from '../../core/highway-driving.mjs';
import { readJson, atomicJson } from '../../../../apps/training-lab/src/storage.mjs';

const dir = path.resolve('results/highway-evolution/live');
const previous = readJson(path.join(dir, 'nitro-window-90c7777810de65c2ff4e.json'));
const bridge = corners.length + 10;
const later = corners.length + 13;
const experiments = {
  bridge: {
    source: previous,
    problems: [1.037, -0.133, 0.54],
    stages: [bridge - 1, bridge, later - 1, later],
    start: -19485,
  },
  ring: {
    file: 'reviews/efa923577212bf98f57f/report.json',
    problems: [-1.6175, 1.3415, 0.54],
    stages: [later - 1, later],
    start: -19647,
  },
  splice: {
    file: 'splice-efa923577212bf98f57f-911558844a484b712544.json',
    problems: [-1.94321, -0.97346, -0.00371],
    stages: [12, 13, 25, 26],
    start: -19839,
    extra: [-1.6175, 1.3415],
  },
};
const mode = process.argv[2] ?? 'bridge';
const experiment = experiments[mode];
assert.ok(experiment, 'unknown corner trial');
const source = experiment.source ?? readJson(path.join(dir, experiment.file));
const parent = source.candidate ?? source;
assert.equal(digest(parent.plan), parent.id);
const problems = experiment.problems;
const dev = [...new Set([...problems, ...previous.train, -1.88, 0.28, 1.64, ...(experiment.extra ?? [])])];
const test = Array.from({ length: 35 }, (_, i) => (experiment.start + 1140 * i) / 10000);
assert.ok(test.every((x) => ![...previous.test, ...dev].includes(x)));
function brief(row) {
  return {
    offset: row.offset,
    completed: row.completed,
    timeMs: row.timeMs,
    collisions: row.collisions,
    sectors:
      mode === 'splice'
        ? row.sectors.filter((s) => experiment.stages.includes(s.key))
        : row.sectors.slice(bridge - 1, later + 1),
    contactKeys: row.sectors.filter((s) => s.contacts).map((s) => s.key),
  };
}
const cache = new Map();
let runs = 0;
async function results(plan, offsets) {
  const id = digest(plan);
  const rows = [];
  for (const offset of offsets) {
    const key = id + '/' + offset;
    if (!cache.has(key)) {
      cache.set(key, brief(await raceHighway(plan, offset)));
      runs++;
    }
    rows.push(cache.get(key));
  }
  return rows;
}
function compare(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}
let plan = parent.plan;
const stages = [];
for (const key of experiment.stages) {
  const g = plan[key];
  const edits =
    key === bridge - 1
      ? [
          { boost: 0 },
          { nitroAfter: 111 },
          { boost: 0.01 },
          { boost: 0.025 },
          { ex: true },
          { ex: true, nitroAfter: 111 },
        ]
      : [
          { nitroAfter: 0 },
          { nitroAfter: 96 },
          { nitroAfter: 110 },
          { nitroAfter: 130 },
          { nitroAfter: 175 },
          { look: g.look * 0.7 },
          { look: g.look * 0.85 },
          { look: g.look * 1.15 },
          { line: g.line - 2 },
          { line: g.line + 2 },
          { grip: g.grip * 0.7, brake: g.brake * 0.75 },
          { deadband: 0.008 },
          { entryLine: g.entryLine - 2 },
          { entryLine: g.entryLine + 2 },
          { ex: false },
        ];
  const baselineRows = await results(plan, dev);
  const proposals = [];
  for (const edit of edits) {
    const proposal = plan.map((gene, i) => (i === key ? { ...gene, ...edit } : gene));
    const probe = await results(proposal, problems);
    proposals.push({ edit, proposal, probe, probeRank: rank(probe) });
  }
  const signatures = new Set();
  const finalists = proposals
    .toSorted((a, b) => compare(a.probeRank, b.probeRank))
    .filter((p) => {
      const key = JSON.stringify(p.probe.map((r) => [r.completed, r.timeMs, r.collisions, r.contactKeys]));
      if (signatures.has(key)) return false;
      signatures.add(key);
      return true;
    })
    .slice(0, 4);
  let best = { proposal: plan, score: rank(baselineRows), edit: null };
  for (const item of finalists) {
    item.rows = await results(item.proposal, dev);
    item.score = rank(item.rows);
    if (compare(item.score, best.score) < 0) best = item;
  }
  stages.push({
    key,
    name: corners[key % corners.length].name,
    baseline: baselineRows,
    selected: best.edit,
    trials: proposals.map(({ proposal, ...record }) => record),
  });
  plan = best.proposal;
  console.log(key, best.edit, best.score);
}
const paired = [];
for (const offset of test) {
  const [original] = await results(parent.plan, [offset]);
  const [selected] = await results(plan, [offset]);
  paired.push({ offset, original, selected });
}
const candidate = { id: digest(plan), plan, sample: await raceHighway(plan, 0) };
atomicJson(path.join(dir, 'exits-' + parent.id + '.json'), {
  version: source.version,
  parent: parent.id,
  sourceGeneration: source.sourceGeneration ?? source.generation,
  dev,
  test,
  problems,
  stages,
  runs: runs + 1,
  candidate,
  paired,
});
console.log(candidate.id, runs + 1);
