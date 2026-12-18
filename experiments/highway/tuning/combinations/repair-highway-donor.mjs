import { planId as digest } from '../../core/scoring.mjs';
// Start from the faster donor and restore the reference inputs around its recurring contacts.
import assert from 'node:assert/strict';
import path from 'node:path';
import { readJson, atomicJson } from '../../../../apps/training-lab/src/storage.mjs';
import { corners, raceHighway } from '../../core/highway-driving.mjs';

const [referenceFile, donorFile] = process.argv.slice(2);
const reference = readJson(referenceFile), donor = readJson(donorFile);
const dir = path.dirname(donorFile), fast = donor.candidate;
assert.equal(reference.version, donor.version);
assert.equal(reference.id, digest(reference.plan));
assert.equal(fast.id, digest(fast.plan));
const count = corners.length;
assert.equal(reference.plan.length, 2 * count);
assert.equal(fast.plan.length, 2 * count);

const duel = readJson(path.join(dir, 'verified', 'duels', fast.id + '.json'));
const collisions = new Map();
for (const group of [duel.first, duel.fresh].filter(Boolean)) {
  for (const row of group.rows) {
    for (const [key, hits] of row.candidate.contacts ?? []) {
      if (!collisions.has(key)) collisions.set(key, { key, hits: 0, offsets: [] });
      const incident = collisions.get(key);
      incident.hits += hits;
      incident.offsets.push(row.offset);
    }
  }
}
const incidents = [...collisions.values()].sort((a,b) => b.hits - a.hits).slice(0,2);
assert.ok(incidents.length, 'Donor re-evaluation has no locatable contact');
const pilot = [...new Set([0, ...incidents.flatMap(s => s.offsets.slice(0,2)), -.133, 1.037, -.92, 1.63])];
const extra = [...new Set([...duel.first.rows.map(r => r.offset), -.423, 1.238, .415, -1.817,
  .30729819, .59047948, -1.559866])].filter(o => !pilot.includes(o));
const cache = new Map();
async function evaluate(plan, offsets) {
  const id = digest(plan);
  if (!cache.has(id)) cache.set(id, new Map());
  const results = cache.get(id);
  for (const offset of offsets) {
    if (results.has(offset)) continue;
    const r = await raceHighway(plan, offset);
    results.set(offset, { offset, timeMs: r.timeMs, completed: r.completed, collisions: r.collisions,
      lapEnds: r.lapEnds, contacts: r.sectors.filter(s => s.contacts).map(s => [s.key, s.contacts]) });
  }
  return offsets.map(o => results.get(o));
}
const offsets = [...pilot, ...extra];
const original = await evaluate(reference.plan, offsets);
const fastRows = await evaluate(fast.plan, offsets);
for (const incident of incidents) {
  for (const o of incident.offsets.filter(o => offsets.includes(o)))
    assert.ok(fastRows.find(r => r.offset === o).contacts.some(([key]) => key === incident.key));
}
function score(rows) {
  const times = rows.map(r => r.timeMs).sort((a,b) => a-b);
  return [rows.filter(r => !r.completed).length, rows.reduce((n,r) => n+r.collisions,0),
    0.5 * times.at(-1) + 0.5 * times[times.length >> 1]];
}
const order = (a,b) => a.rank[0]-b.rank[0] || a.rank[1]-b.rank[1] || a.rank[2]-b.rank[2];
let options = [{ plan: fast.plan, windows: [] }];
for (const {key} of incidents) {
  const start = Math.floor(key/count)*count, end = start+count;
  const windows = [[], [key,key+1], [Math.max(start,key-1),key+1], [Math.max(start,key-2),Math.min(end,key+2)],
    [start,Math.min(end,key+1)], [key,end], [start,end]];
  options = options.flatMap(o => windows.map(w => ({
    windows: [...o.windows,w], plan: o.plan.map((g,i) => w.length && i>=w[0] && i<w[1] ? reference.plan[i] : g),
  })));
}
const trials = new Map();
for (const o of options) {
  const id = digest(o.plan);
  if (trials.has(id)) continue;
  const rows = await evaluate(o.plan,pilot);
  trials.set(id, { ...o,id,rows,rank:score(rows) });
}
const signatures = new Set();
const finalists = [...trials.values()].filter(t => ![reference.id,fast.id].includes(t.id))
  .sort(order).filter(t => {
    const signature = JSON.stringify(t.rows.map(r => [r.timeMs,r.collisions]));
    if (signatures.has(signature)) return false;
    signatures.add(signature);
    return true;
  }).slice(0,6);
for (const t of finalists) {
  t.rows = await evaluate(t.plan,offsets);
  t.rank = score(t.rows);
}
finalists.sort(order);
const top = finalists.slice(0,3);
for (const t of top) {
  atomicJson(path.join(dir, 'donor-repair-' + t.id + '.json'), {
    parent:reference.id, sourceGeneration:donor.sourceGeneration, version:reference.version,
    windows:t.windows, candidate:{id:t.id,plan:t.plan,sample:await raceHighway(t.plan,0)},
  });
}
atomicJson(path.join(dir,'donor-repair-study-'+reference.id+'-'+fast.id+'.json'), {
  parent:reference.id,donor:fast.id,incidents,pilot,extra,original,fastRows,
  trials:[...trials.values()].map(({plan,...t}) => t),finalists:top.map(t=>t.id),
});
console.log(incidents, top.map(t=>[t.id,t.windows,t.rank,t.rows[0].timeMs]));
