import { planId as digest } from '../core/scoring.mjs';
// Compare native two-lap races with a steering correction at one distance into a bend.
// Arguments: offset bank, group, zero-based shard, shard count, then station/pulse[/clearance[/lateralSpeed]].
import assert from 'node:assert/strict';
import path from 'node:path';
import { atomicJson, readJson } from '../../../apps/training-lab/src/storage.mjs';
import { raceHighway } from '../core/highway-driving.mjs';

const [offsetFile, group, part, count, ...labels] = process.argv.slice(2);
const directory = path.dirname(offsetFile);
const { parent, bend = 4, side = -1, [group]: offsets } = readJson(offsetFile);
const plan = readJson(path.join(directory, 'verified', 'duels', parent + '.json')).plan;
const shard = Number(part), shards = Number(count);
assert(Number.isInteger(bend) && plan[bend] && !plan[bend].wallSteer && !plan[bend].fastLine?.wallSteer);
assert(side === 1 || side === -1);
assert(Array.isArray(offsets) && offsets.length > 0 && labels.length > 0);
assert(Number.isInteger(shards) && Number.isInteger(shard) && shard >= 0 && shard < shards);

const prefix = bend === 4 && side === -1 ? 'slope-release' : 'steering-pulse-' + bend + '-side' + side;
const output = path.join(directory, [prefix, group, part, 'of', count, digest(labels), parent].join('-') + '.json');
const baseline = new Map(), summary = [];

for (const label of labels) {
  // Negative pulse steers left, positive steers right. The wall sensor uses the separate side from the bank.
  const [after, pulse, within = 45, minLateralSpeed = 0] = label.split('/').map(Number);
  assert(Number.isFinite(after) && after >= 0 && Number.isSafeInteger(pulse) && pulse !== 0 && pulse % 16 === 0);
  assert(within >= 0 && within <= 45 && Number.isFinite(minLateralSpeed) && minLateralSpeed >= 0);
  const wallSteer = { after, within, minLateralSpeed, side, steer: Math.sign(pulse), hold: Math.abs(pulse) };
  const candidate = plan.with(bend, { ...plan[bend], wallSteer });
  const trial = { id: digest(candidate), ids: [label], plan: candidate, rows: [] };
  summary.push(trial);

  for (const [i, offset] of offsets.entries()) {
    if (i % shards !== shard) continue;
    if (!baseline.has(offset)) baseline.set(offset, await raceHighway(plan, offset));
    const previous = baseline.get(offset);
    const { row, wallChecks } = await raceHighway(candidate, offset, true);
    assert(previous.completed && row.completed);
    const check = wallChecks.find(w => w.key === bend);
    assert(check && check.distance >= after);
    const a = [previous.timeMs, previous.collisions], b = [row.timeMs, row.collisions];
    if (!check.applied) assert.deepEqual(b, a);
    const races = [previous, row];
    trial.rows.push({
      o: offset, a, b, clearance: check.clearance, lateralSpeed: check.lateralSpeed,
      applied: check.applied, entry: previous.sectors[bend].speed,
      sectors: races.map(r => r.sectors.slice(bend, bend + 4).map(s => [s.duration, s.exitSpeed, s.drifts, s.sprays])),
      hits: races.map(r => r.sectors.filter(s => s.contacts).map(s => [s.key, s.contacts])),
    });
  }
  atomicJson(output, { parent, bend, side, group, summary });
}
