import { compareRanks, raceRank } from '../core/scoring.mjs';
// Matched single-corner interventions. Search uses only the three development starts.
import path from 'node:path';
import { atomicJson, readJson } from '../../../apps/training-lab/src/storage.mjs';
import { raceHighway, corners } from '../core/highway-driving.mjs';

const dir = path.resolve(process.argv[2] ?? 'results/highway-evolution/live');
const source = readJson(process.argv[3] ?? path.join(dir, 'search.json'));
const champion = source.candidate ?? source.elites[0],
  base = champion.plan;

const rows = [],
  alternatives = [];
for (const [i, corner] of corners.entries()) {
  const options = [
    { technique: 'grip' },
    ...['single', 'drag', 'link'].flatMap((technique) =>
      [96, 224].map((hold) => ({ technique, hold, triggerCurve: 0.001 })),
    ),
  ];
  if ([3, 5, 9, 10, 16].includes(i)) options.push({ technique: 'landing', hold: 160 });
  const control = champion.sample;
  const observations = [];
  for (const edit of options) {
    const candidate = structuredClone(base);
    for (let j = i; j < candidate.length; j += corners.length) Object.assign(candidate[j], edit);
    const r = JSON.stringify(candidate) === JSON.stringify(base) ? control : await raceHighway(candidate, 0);
    const visits = r.sectors.filter((s) => s.key % corners.length === i);
    observations.push({
      edit,
      completed: r.completed,
      timeMs: r.timeMs,
      collisions: r.collisions,
      score: raceRank([r]),
      deltaMs: r.timeMs - control.timeMs,
      visits,
    });
  }
  const fastest = observations.toSorted((a, b) => compareRanks(a.score,b.score))[0];
  if (compareRanks(fastest.score, raceRank([control])) < 0) alternatives.push({ i, ...fastest });
  rows.push({ i, ...corner, observations });
  console.log(i, corner.name, fastest.edit.technique, fastest.deltaMs);
}
const combined = [];
for (const n of [
  ...new Set([0, 1, 3, 6, alternatives.length].map((n) => Math.min(n, alternatives.length))),
]) {
  const plan = structuredClone(base);
  for (const e of alternatives.toSorted((a, b) => compareRanks(a.score,b.score)).slice(0, n))
    for (let j = e.i; j < plan.length; j += corners.length) Object.assign(plan[j], e.edit);
  const cases = [];
  for (const offset of [0, -0.65, 0.65]) {
    const { sectors, ...r } = await raceHighway(plan, offset);
    cases.push(r);
  }
  combined.push({ plan, cases, n });
}
const result = path.join(dir, 'techniques-' + champion.id + '.json');
atomicJson(result, { source: champion.id, sourcePlan: base, control: champion.sample, rows, combined });
console.log(result);
