// Compare bridge entry and exit changes on complete two-lap drives.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { atomicJson, readJson } from '../../../../apps/training-lab/src/storage.mjs';
import { corners, raceHighway } from '../../core/highway-driving.mjs';

const [sourcePath, benchmarkPath, mode] = process.argv.slice(2);
assert.ok(!mode || ['approach', 'rollback'].includes(mode));
const source = readJson(sourcePath);
const benchmark = readJson(benchmarkPath);
assert.equal(source.version, benchmark.version);
const parent = source.candidate;
const benchmarkPlan = benchmark.elites?.[0] ?? benchmark;
const collisionCase = source.paired.find((p) =>
  p.selected.sectors.some((s) => s.contacts && s.key === corners.length + 10),
);
assert.ok(collisionCase, 'This trial requires a second lap downhill right turn collision');
const train = [...new Set([...source.train, collisionCase.offset])];
const test = mode === 'rollback'
  ? [-1.88, -1.61, -1.34, -1.01, -0.76, -0.52, -0.31, 0.04, 0.28, 0.57, 0.93, 1.16, 1.36, 1.64, 1.86]
  : mode === 'approach'
  ? [-1.79, -1.49, -1.27, -0.97, -0.59, -0.19, 0.07, 0.42, 0.79, 1.21, 1.47, 1.71, 1.89]
  : [-1.83, -1.41, -1.09, -0.48, -0.08, 0.17, 0.64, 1.03, 1.52, 1.77, 1.91];
assert.ok(test.every((x) => ![...train, ...source.test].includes(x)));
const bridge = corners.length + 10;
const upstream = bridge - 1;
const entry = parent.plan[upstream], turn = parent.plan[bridge];
const actions = [
  ['original combination', bridge, {}],
  ['Bridge small right turn grip adjustment', upstream, { technique: 'grip' }],
  ['Bridge small right turn drift initiation shortening', upstream, { hold: 96 }],
  ['Bridge small right turn throttle release early', upstream, { coastBand: 4 }],
  ['Bridge small right turn line narrowing', upstream, { line: entry.line - 2 }],
  ['Long right turn line narrowing', bridge, { line: turn.line - 2 }],
  ['Long right turn line widening', bridge, { line: turn.line + 2 }],
  ['Long right turn entry horizontal shift adjustment -2', bridge, { entryLine: turn.entryLine - 2 }],
  ['Long right turn entry horizontal shift adjustment +2', bridge, { entryLine: turn.entryLine + 2 }],
  ['Long right turn forward view shortening', bridge, { look: turn.look * 0.85 }],
  ['Long right turn cornering speed reduction', bridge, { grip: 0.85 * turn.grip }],
  ['Long right turn braking early', bridge, { brake: 0.8 * turn.brake }],
  ['Long right turn EX off', bridge, { ex: false }],
];
if (mode === 'approach') {
  actions.splice(1);
  for (const key of [bridge - 2, bridge - 1]) {
    const gene = parent.plan[key];
    const name = corners[key % corners.length].name;
    for (const delta of [-4, -2, 2, 4]) {
      actions.push([name + 'horizontal shift ' + delta, key, { line: gene.line + delta }]);
      actions.push([name + 'entry horizontal shift ' + delta, key, { entryLine: gene.entryLine + delta }]);
    }
    for (const factor of [0.7, 0.85, 1.15]) {
      actions.push([name + 'forward view ×' + factor, key, { look: gene.look * factor }]);
      actions.push([name + 'braking ×' + factor, key, { brake: gene.brake * factor }]);
    }
    actions.push([name + 'grip', key, { technique: 'grip' }]);
    actions.push([name + 'off EX', key, { ex: false }]);
  }
}
// Remove transferred sectors before the point of contact, preserving all later upgrades.
// Replacing the full upstream sequence also supplies a known clean approach for this grid.
if (mode === 'rollback') {
  actions.splice(1);
  const donor = readJson(path.join(path.dirname(sourcePath), 'reviews', source.comparedAgainst, 'report.json'));
  assert.equal(donor.version, source.version);
  const changed = parent.plan.flatMap((g, i) =>
    i <= bridge && JSON.stringify(g) !== JSON.stringify(donor.plan[i]) ? [i] : [],
  );
  for (const key of changed) {
    const name = 'restore generation' + (1 + Math.floor(key / corners.length)) + ', side-by-side review' + corners[key % corners.length].name;
    actions.push([name, key, donor.plan[key]]);
  }
  actions.push(['restore all upstream ported corners', changed, donor.plan]);
}
const median = (v) => {
  const a = v.toSorted((x, y) => x - y);
  return (a[Math.floor((a.length - 1) / 2)] + a[Math.floor(a.length / 2)]) / 2;
};
const brief = ({ offset, completed, timeMs, collisions, sectors }) => ({
  offset, completed, timeMs, collisions, bridge: sectors.find((s) => s.key === bridge),
});
const trials = [];
const rejected = [];
for (const [name, key, edit] of actions) {
  const plan = parent.plan.map((g, i) => {
    if (Array.isArray(key)) return key.includes(i) ? edit[i] : g;
    if (i !== key) return g;
    return mode === 'rollback' && name !== 'original combination' ? edit : { ...g, ...edit };
  });
  if (mode && trials.length) {
    const probe = brief(await raceHighway(plan, collisionCase.offset));
    if (!probe.completed || probe.collisions) {
      rejected.push({ name, key, edit, probe });
      continue;
    }
  }
  const rows = [];
  for (const offset of train) rows.push(brief(await raceHighway(plan, offset)));
  const times = rows.map((r) => r.timeMs);
  const failed = rows.filter((r) => !r.completed).length;
  const collisions = rows.reduce((n, r) => n + r.collisions, 0);
  const score = median(times);
  trials.push({ name, key, edit, plan, failed, collisions, score, worstMs: Math.max(...times), rows });
}
assert.equal(trials[0].rows.at(-1).bridge.contacts, collisionCase.selected.sectors[bridge].contacts);
const best = trials.toSorted((a, b) =>
  a.failed - b.failed || a.collisions - b.collisions || a.score - b.score || a.worstMs - b.worstMs,
)[0];
const paired = [];
for (const offset of test) {
  const original = brief(await raceHighway(parent.plan, offset));
  const selected = best === trials[0] ? original : brief(await raceHighway(best.plan, offset));
  const live = brief(await raceHighway(benchmarkPlan.plan, offset));
  paired.push({ offset, original, selected, live });
}
const id = createHash('sha256').update(JSON.stringify(best.plan)).digest('hex').slice(0, 20);
const report = {
  version: source.version, sourceGeneration: source.sourceGeneration, parent: parent.id,
  benchmark: benchmarkPlan.id, train, test, rejected,
  trials: trials.map(({ plan, ...trial }) => trial),
  candidate: { id, name: best.name, plan: best.plan, sample: await raceHighway(best.plan, 0) },
  paired,
};
const out = path.join(path.dirname(sourcePath), (mode ?? 'bridge') + '-' + parent.id + '-' + benchmarkPlan.id + '.json');
atomicJson(out, report);
console.log(best.name, id, out);
