// Replay a longer steering pulse only on close approaches to the outer wall in the final left bend.
import assert from 'node:assert/strict';
import path from 'node:path';
import { atomicJson, readJson } from '../../../apps/training-lab/src/storage.mjs';
import { raceHighway } from '../core/highway-driving.mjs';

const [bankFile, group, part, count, distanceArg, durationArg] = process.argv.slice(2);
const { parent, [group]: cases } = readJson(bankFile);
const directory = path.dirname(bankFile);
const plan = readJson(path.join(directory, 'verified', 'duels', parent + '.json')).plan;
const key = 37, gene = plan[key], fast = gene.fastLine, rule = fast.wallSteer;
const within = Number(distanceArg), hold = Number(durationArg);
const shard = Number(part), shards = Number(count);
assert(cases.length && !gene.wallSteer && rule.side === 1 && rule.steer === 1);
assert(within >= 0 && within <= rule.within && Number.isSafeInteger(hold) && hold > rule.hold && hold % 16 === 0);
assert(Number.isInteger(shards) && Number.isInteger(shard) && shard >= 0 && shard < shards);
const longer = plan.with(key, { ...gene, fastLine: { ...fast, wallSteer: { ...rule, hold } } });
const rows = [];
for (const [i, test] of cases.entries()) {
  if (i % shards !== shard) continue;
  const offset = test.o ?? test;
  const base = await raceHighway(plan, offset, true);
  const check = base.wallChecks.find(w => w.key === key);
  assert.equal(Boolean(check), base.row.sectors[key].fastLine.applied);
  const changed = Boolean(check?.applied && check.clearance <= within);
  let next = base;
  if (changed) {
    next = await raceHighway(longer, offset, true);
    const repeated = next.wallChecks.find(w => w.key === key);
    assert.equal(repeated.clearance, check.clearance);
    assert.equal(repeated.ms, check.ms);
    // Both plans prescribe the same keys throughout the original pulse.
    const until = (check.ms + rule.hold) / 16;
    assert.deepEqual(base.keys.slice(0, until), next.keys.slice(0, until));
  }
  assert(base.row.completed && next.row.completed);
  const a = [base.row.timeMs, base.row.collisions], b = [next.row.timeMs, next.row.collisions];
  if (test.a) assert.deepEqual(a, test.a);
  rows.push({ o: offset, a, b, changed, clearance: check?.clearance, entry: base.row.sectors[key].speed,
    finish: [base, next].map(run => {
      const s = run.row.sectors[key];
      return [s.duration, s.exitSpeed, s.contacts];
    }) });
}
const name = ['finish-close-pulse', group, part, 'of', count, within, hold, parent].join('-') + '.json';
atomicJson(path.join(directory, name), { parent, group, within, hold, rows });
