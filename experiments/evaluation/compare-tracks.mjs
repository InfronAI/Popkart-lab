import { resultsDirectory } from '../shared/workspace.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { validateConfig } from '../../apps/training-lab/src/config.mjs';
import { atomicJson, readJson } from '../../apps/training-lab/src/storage.mjs';
import { teacherFromCalibration } from '../shared/cornering.mjs';
import { runTrackBenchmark } from './track-benchmark.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { teacher: { type: 'string' }, candidate: { type: 'string', multiple: true } } });
const [sourceFile, transferFile, firstDir, specialistFile, ...extra] = positionals;
if (!firstDir || extra.length) throw Error('Usage: node bin/lab.mjs compare-tracks [--teacher calibration.json] [--candidate other_dual_track_dir] <original_model.json> <cross_track_original_weights.json> <Dual-track training directory> [single_track_model.json]');
const offsets = [-1.36, -1.08, -0.84, -0.59, -0.36, -0.11, 0.11, 0.36, 0.59, 0.84, 1.08, 1.36];
const [sourceBytes, transferBytes] = await Promise.all([readFile(sourceFile), readFile(transferFile)]);
const source = JSON.parse(sourceBytes), transfer = JSON.parse(transferBytes);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const sourceConfig = validateConfig(source.config), transferConfig = validateConfig(transfer.config);
const home = sourceConfig.trackId, away = transferConfig.trackId;
assert.notEqual(home, away);
assert.equal(home, source.signature.trackId);
assert.equal(away, transfer.signature.trackId);
assert.deepEqual(transfer.trackTransfer.sourceSignature, source.signature);
assert.equal(transfer.trackTransfer.sourceSHA256, digest(sourceBytes));
assert.deepEqual(transfer.policy.weights, source.policy.weights);
const candidates = [firstDir, ...(values.candidate || [])].map(directory => {
  const trainingFile = path.join(directory, 'training.json'), record = readJson(trainingFile);
  assert.equal(record.initialCheckpointSHA256, digest(transferBytes));
  assert.deepEqual(record.sourceSignature, source.signature);
  assert.deepEqual(record.targetSignature, transfer.signature);
  assert.ok(offsets.every(v => ![...record.trainOffsets, ...record.validationOffsets, -0.4, 0, 0.4].includes(v)));
  const round = record.history.find(r => r.round === record.selectedRound);
  assert.ok(round && Number.isFinite(round.cost));
  return { directory: path.resolve(directory), teacher: record.teacher, sourceWeight: record.anchorWeight,
    validationOffsets: record.validationOffsets, collisionCostMs: record.collisionCostMs, selectedRound: round.round,
    completions: round.completions, validationCost: round.cost };
});
for (const candidate of candidates) {
  assert.deepEqual(candidate.validationOffsets, candidates[0].validationOffsets);
  assert.equal(candidate.collisionCostMs, candidates[0].collisionCostMs);
}
const selected = [...candidates].sort((a, b) => b.completions - a.completions || a.validationCost - b.validationCost)[0];
const adaptedDir = selected.directory;
const adaptedHomeFile = path.join(adaptedDir, home, 'model.json'), adaptedAwayFile = path.join(adaptedDir, 'model.json');
const adaptedHome = readJson(adaptedHomeFile), adaptedAway = readJson(adaptedAwayFile);
assert.deepEqual(adaptedHome.signature, source.signature);
assert.deepEqual(adaptedAway.signature, transfer.signature);
assert.deepEqual(validateConfig(adaptedHome.config), sourceConfig);
assert.deepEqual(validateConfig(adaptedAway.config), transferConfig);
assert.deepEqual({ ...sourceConfig, trackId: away }, transferConfig);
assert.equal(sourceConfig.guidance, 0);
if (specialistFile) {
  const specialist = readJson(specialistFile);
  assert.deepEqual(specialist.signature, transfer.signature);
  assert.equal(specialist.config.guidance, 0);
}
if (values.teacher) teacherFromCalibration(readJson(values.teacher), transfer.signature);
assert.deepEqual(adaptedHome.policy, adaptedAway.policy, 'Same driving network must be used at both ends');
const weightsSHA256 = digest(JSON.stringify(adaptedHome.policy.weights));
for (const m of [adaptedHome, adaptedAway]) {
  assert.equal(m.trackAdaptation.weightsSHA256, weightsSHA256);
  assert.equal(m.trackAdaptation.selectedRound, selected.selectedRound);
  assert.equal(m.trackAdaptation.initialCheckpointSHA256, digest(transferBytes));
}

const root = resultsDirectory;
await mkdir(root, { recursive: true });
const dir = await mkdtemp(path.join(root, 'track-comparison-'));
console.log('Dual-track independent evaluation', dir);
const tracks = [];
for (const [track, files] of [[home, [sourceFile, adaptedHomeFile]], [away, [transferFile, adaptedAwayFile, specialistFile].filter(Boolean)]]) {
  const models = files.map((file, i) => ({ file, name: ['Pre-migration weights', 'Dual-track model', 'Single-track model'][i] }));
  tracks.push(await runTrackBenchmark(dir, track, offsets, models, track === away ? values.teacher : undefined));
}
atomicJson(path.join(dir, 'summary.json'), { offsets, candidates, selected, weightsSHA256, tracks });
