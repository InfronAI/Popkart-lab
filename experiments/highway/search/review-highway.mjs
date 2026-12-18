// Freeze one searched combination and verify its complete native input journal.
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { planId, median } from '../core/scoring.mjs';
import { reviewMarkdown } from '../reporting/markdown.mjs';
import { reviewSectors } from '../reporting/sector-events.mjs';
import { raceHighway, initialPlan, corners } from '../core/highway-driving.mjs';
import { atomicJson, readJson } from '../../../apps/training-lab/src/storage.mjs';
import { dataDirectory } from '../../../apps/training-lab/src/user-context.mjs';
import { config } from '../../../apps/training-lab/src/bend-course.mjs';
import { createKeyboardDrive } from '../../../apps/training-lab/src/human-drive.mjs';
import { encodeTicks, restoreTicks } from '../../../apps/training-lab/src/keyboard-input.mjs';

const dir = path.resolve(process.argv[2] ?? 'results/highway-evolution/live');
const search = readJson(process.argv[3] ?? path.join(dir, 'search.json')),
  best = search.candidate ?? search.elites?.[0] ?? { id: search.id, plan: search.plan, sample: search.row };
const { id, plan } = best;
assert.equal(planId(plan), id);
const offset = Number(process.argv[4] ?? 0);
assert.ok(Number.isFinite(offset));
const replayId = offset ? createHash('sha256').update(id + '/' + offset).digest('hex').slice(0, 20) : id;
const keyFile = offset ? 'offset.keys' : 'central.keys';
const out = offset ? path.join(dir, 'reviews', id, 'offset-' + offset) : path.join(dir, 'reviews', id);
mkdirSync(out, { recursive: true });
const comparisonDir = existsSync(path.join(dir, 'baseline-direct.json')) ? dir : path.dirname(dir);
const direct = readJson(path.join(comparisonDir, 'baseline-direct.json')).rows.filter(
  (x) => x.mode === 'drag',
);
const approach = readJson(path.join(comparisonDir, 'baseline-approach.json')).rows.filter(
  (x) => x.mode === 'link',
);
assert.equal(direct.length, 5);
assert.deepEqual(
  direct.map((r) => r.offset),
  approach.map((r) => r.offset),
);
const paired = [];
for (const [i, base] of direct.entries()) {
  const row = await raceHighway(plan, base.offset);
  const withoutEx = await raceHighway(
    plan.map((g) => ({ ...g, ex: false, ...(g.fastLine && { fastLine: { ...g.fastLine, ex: false } }) })),
    base.offset,
  );
  assert.ok(base.completed && approach[i].completed);
  paired.push({
    row,
    withoutExMs: withoutEx.timeMs,
    withoutExCompleted: withoutEx.completed,
    withoutExCollisions: withoutEx.collisions,
    directDragMs: base.timeMs,
    approachLinkMs: approach[i].timeMs,
  });
}
const { row, replay, keys, wallChecks } = await raceHighway(plan, offset, true);
const reference = paired.find((p) => p.row.offset === offset)?.row;
if (reference) assert.deepEqual(row, reference);
if (!offset) assert.deepEqual(row, best.sample);
assert.equal(row.sectors.length, 2 * corners.length);
assert.equal(row.lapEnds.at(-1), row.timeMs);
const bytes = encodeTicks(keys),
  check = await createKeyboardDrive(config, { inputVersion: 5, startBoosterWindow: true, startOffset: offset });
assert.equal(restoreTicks(bytes, check.tick), bytes.length);
const rerun = check.snapshot(true);
for (const k of ['result', 'poses', 'shortBoostActivations', 'stockEvents', 'controls', 'collisionSounds'])
  assert.deepEqual(rerun[k], replay[k]);
const baseline = await raceHighway(initialPlan(), offset);
const sectors = reviewSectors({ row, replay, wallChecks, plan, corners, baseline });
const report = {
  id,
  replayId,
  version: search.version,
  generation: search.validation?.generation ?? search.sourceGeneration ?? search.generation,
  ...(typeof search.parent === 'string' && search.parent !== id && { parent: search.parent }),
  plan,
  corners,
  row,
  sectors,
  ...(wallChecks.length && { wallChecks }),
  paired,
  keySha256: createHash('sha256').update(bytes).digest('hex'),
};
atomicJson(path.join(out, 'report.json'), report);
writeFileSync(path.join(out, keyFile), bytes);
const site = path.join(dataDirectory(), 'highway-evolution', replayId);
replay.controls.source = 'highway-evolution';
replay.controls.skillDecisions = sectors;
atomicJson(path.join(site, 'report.json'), report);
atomicJson(path.join(site, 'replay.json'), replay);
writeFileSync(path.join(out, 'README.md'), reviewMarkdown(report, replay.poses.length, keyFile));
console.log({
  id,
  generation: report.generation,
  timeMs: row.timeMs,
  contacts: row.collisions,
  poses: replay.poses.length,
  finished: paired.filter((p) => p.row.completed).length,
  medianMs: median(paired.map((p) => p.row.timeMs)),
  savedMs: median(paired.map((p) => p.directDragMs - p.row.timeMs)),
  out,
});
