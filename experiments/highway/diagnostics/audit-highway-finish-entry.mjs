// Replay a frozen finish rule at the earlier incident and regression starts.
import assert from 'node:assert/strict';
import path from 'node:path';
import { raceHighway } from '../core/highway-driving.mjs';
import { atomicJson, readJson } from '../../../apps/training-lab/src/storage.mjs';

const [lab, candidateFile, caseFile] = process.argv.slice(2);
const experiment = readJson(candidateFile), cases = readJson(caseFile);
const { candidate, parent, key, best } = experiment;
const ref = readJson(path.join(lab, 'reviews', parent, 'report.json'));
assert.equal(cases.previous, parent);
const rows = [];
const brief = r => ({
  completed: r.completed, timeMs: r.timeMs, collisions: r.collisions,
  contacts: r.sectors.filter(s => s.contacts).map(s => s.key),
});
for (const trial of cases.rows) {
  const offset = trial.offset;
  const old = await raceHighway(ref.plan, offset, true);
  const next = await raceHighway(candidate.plan, offset, true);
  assert.deepEqual(brief(old.row), trial.previous);
  const sector = next.row.sectors[key];
  assert.equal(sector.ms, old.row.sectors[key].ms);
  assert.equal(sector.speed, old.row.sectors[key].speed);
  const active = best.minKmh === undefined || (sector.fastLine.applied === best.high);
  if (best.minKmh !== undefined) assert.equal(sector.fastLine.applied, sector.speed >= best.minKmh);
  if (!active) {
    assert.deepEqual(old.keys, next.keys);
    assert.deepEqual(old.replay.poses, next.replay.poses);
    assert.deepEqual(brief(next.row), trial.previous);
  }
  rows.push({ offset, group: trial.group, tuned: experiment.offsets.includes(offset), active,
    entryKmh: sector.speed, previous: trial.previous, candidate: brief(next.row) });
}
const out = path.join(lab, 'finish-entry-audit-' + candidate.id + '.json');
atomicJson(out, { parent, candidate:candidate.id, best, rows });
console.log(out, rows.length);
