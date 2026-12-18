import { raceRank as score, compareRanks as order } from '../../core/scoring.mjs';
import { planId as hash } from '../../core/scoring.mjs';
// Carry a bottle across two corners and score the entire race.
import assert from 'node:assert/strict';
import path from 'node:path';
import { readJson, atomicJson } from '../../../../apps/training-lab/src/storage.mjs';
import { corners, raceHighway } from '../../core/highway-driving.mjs';

const [lab, sourceFile, approach = 'ring', lapArg = '1'] = process.argv.slice(2);
const approachCorners = {ring: 14, 'left-hairpin': 1, 'left-hairpin-fine': 1, 'landing-right': 15, 'viaduct-left': 11};
assert.ok(Object.hasOwn(approachCorners, approach));
const lap = Number(lapArg);
assert.ok(lap === 1 || lap === 2);
const source = readJson(sourceFile), base = source.candidate ?? source;
const corner = approachCorners[approach];
const exit = corner + (lap - 1) * corners.length;
const turn = exit + 1, gap = corners[corner + 1].start - corners[corner].start;
const donorHandling = lap === 1 ? 'second-lap' : 'first-lap';
const fine = approach === 'left-hairpin-fine';
const delays = fine ? Array.from({length: 25}, (_, i) => 176 + 2 * i) :
  approach === 'viaduct-left' ? [0, 20, 40, 60, 80, 100, 125] :
  approach === 'ring' ? [0, 24, 48, 72, 96, 120, 144] : [0, 40, 80, 120, 150, 175, 200, 225, 250];
const offsets = [0, -0.01219294, -1.49343986, -0.37902914, 0.54, 1.3415, -0.26, 1.89, -0.133, 1.037, 0.87, -1.31, -1.54, -1.6175, 0.550391, -1.60907628];
const brief = r => ({
  offset: r.offset, completed: r.completed, timeMs: r.timeMs, collisions: r.collisions, lapMs: r.lapEnds[0],
  entryMs: r.sectors[exit].ms, nextKmh: r.sectors[turn + 1].speed,
  hairpinMs: r.sectors[turn].duration, landingMs: r.sectors[turn + 1].duration,
  contacts: r.sectors.filter(s => s.contacts).map(s => s.key),
});
const baseline = [];
for (const offset of offsets) baseline.push(brief(await raceHighway(base.plan, offset)));
const plans = new Map(), trials = [], pilotCount = 5;
for (const reserve of fine ? [true] : [false, true]) {
  for (const handling of fine ? ['original'] : ['original', 'grip', donorHandling]) {
    for (const delay of delays) {
      const plan = structuredClone(base.plan);
      if (reserve) plan[exit].nitroAfter = gap + 1;
      if (handling === 'grip') plan[turn].technique = 'grip';
      if (handling === donorHandling) plan[turn] = { ...plan[(turn + corners.length) % plan.length] };
      if (delay || plan[turn].nitroAfter !== undefined) plan[turn].nitroAfter = delay;
      const id = hash(plan);
      if (plans.has(id)) continue;
      plans.set(id, plan);
      const rows = [];
      for (const [i,offset] of offsets.slice(0,pilotCount).entries()) {
        const row = id === base.id ? baseline[i] : brief(await raceHighway(plan, offset));
        assert.equal(row.entryMs, baseline[i].entryMs);
        rows.push(row);
      }
      trials.push({ id, reserve, handling, delay, rows, rank: score(rows) });
    }
  }
}
const seen = new Set();
const finalists = trials.toSorted((a,b) => order(a.rank,b.rank)).filter(t => {
  const signature = JSON.stringify(t.rows.map(r => [r.timeMs,r.collisions,r.lapMs]));
  if (seen.has(signature)) return false;
  seen.add(signature);
  return true;
}).slice(0,8);
let best = { id: base.id, rank: score(baseline) };
for (const t of finalists) {
  for (const offset of offsets.slice(pilotCount)) t.rows.push(brief(await raceHighway(plans.get(t.id), offset)));
  t.rank = score(t.rows);
  if (t.rows.every((r,i) => r.completed && r.collisions <= baseline[i].collisions) && order(t.rank,best.rank) < 0) best=t;
}
const plan = plans.get(best.id) ?? base.plan, candidate = { id: best.id, plan, sample: await raceHighway(plan,0) };
const prefix = ['landing-right', 'viaduct-left'].includes(approach) ? approach + '-stock-' : fine ? 'fine-hairpin-stock-' : approach === 'ring' ? 'first-hairpin-stock-' : 'left-right-hairpin-stock-';
const out = path.join(lab, (lap === 2 ? 'lap2-' : '') + prefix + base.id + '-' + best.id + '.json');
atomicJson(out, { parent: base.id, sourceGeneration: source.generation ?? source.sourceGeneration,
  version: source.version, approach, lap, exit, turn, offsets, baseline, trials, finalists: finalists.map(t => t.id), candidate });
console.log(out, candidate.sample.timeMs, best.reserve, best.handling, best.delay);
