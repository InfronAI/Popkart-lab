import { resultsDirectory } from '../shared/workspace.mjs';
import '../../apps/training-lab/src/bootstrap.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import { validateConfig } from '../../apps/training-lab/src/config.mjs';
import { Policy, assertCompatible } from '../../apps/training-lab/src/policy.mjs';
import { KartEnvironment } from '../../apps/training-lab/src/simulator.mjs';
import { atomicJson, readJson } from '../../apps/training-lab/src/storage.mjs';
import { countBoostActivations } from '../shared/cornering.mjs';
import { evaluateModel, validateDrivingPolicy } from '../evaluation/evaluate-model.mjs';
import { runTrackBenchmark } from '../evaluation/track-benchmark.mjs';

const [initialDir, homeExpert, awayExpert, ...stageDirs] = process.argv.slice(2);
if (!stageDirs.length) throw Error('Usage: node bin/lab.mjs select-distillation <Original Dual Track Directory> <Original Track Specific Model.json> <New Track Specific Model.json> <Phase 1 Directory> [Subsequent Phase Directories ...]');
const digest = data => createHash('sha256').update(data).digest('hex');
const development = [-0.74, -0.26, 0.26, 0.74];
const holdout = [-1.53, -1.24, -1.02, -0.88, -0.67, -0.44, -0.21, -0.07, 0.07, 0.21, 0.44, 0.67, 0.88, 1.02, 1.24, 1.53];
const tracks = [];
for (const file of [homeExpert, awayExpert]) {
  const raw = await readFile(file), expert = JSON.parse(raw), config = validateConfig(expert.config);
  assert.equal(config.guidance, 0);
  assert.equal(config.referenceId, '');
  const env = await KartEnvironment.create(config);
  assertCompatible(expert, env.signature);
  tracks.push({ expertFile: path.resolve(file), expertHash: digest(raw), env, config });
}
const [home, away] = tracks;
assert.notEqual(home.config.trackId, away.config.trackId);
assert.deepEqual({ ...home.config, trackId: away.config.trackId }, away.config);
assert.deepEqual({ ...home.env.signature, trackId: away.config.trackId, trackHash: away.env.signature.trackHash }, away.env.signature);
const fileFor = (dir, track) => path.join(dir, track === home ? home.config.trackId : '', 'model.json');
const checkpoints = [];
for (const dir of [initialDir, ...stageDirs]) {
  const parent = checkpoints.at(-1);
  const record = parent ? readJson(path.join(dir, 'training.json')) : null;
  if (record) {
    assert.ok(record.finished);
    assert.ok([...development, ...holdout].every(offset => ![...record.trainingOffsets, ...record.validationOffsets, -0.4, 0, 0.4].includes(offset)));
  }
  const pair = [];
  for (const [i, track] of tracks.entries()) {
    const raw = await readFile(fileFor(dir, track)), model = JSON.parse(raw);
    assertCompatible(model, track.env.signature);
    assert.deepEqual(validateConfig(model.config), track.config);
    if (record) {
      assert.deepEqual(model.distillation.provenance, record.provenance);
      assert.equal(record.provenance[i].parentSHA256, parent.pair[i].hash);
      assert.equal(record.provenance[i].specialistSHA256, track.expertHash);
      assert.equal(model.distillation.selectedStep, record.selectedStep);
      assert.equal(model.distillation.weightsSHA256, digest(JSON.stringify(model.policy.weights)));
    }
    pair.push({ hash: digest(raw), policy: model.policy, format: model.format });
  }
  assert.deepEqual(pair[0].policy, pair[1].policy);
  checkpoints.push({ directory: path.resolve(dir), pair });
}

const candidates = checkpoints.map((c, stage) => ({ name: stage ? 'Distillation Phase ' + stage : 'Original Dual Track Model',
  stages: [stage], fraction: 1, policy: c.pair[0].policy }));
// Adjacent fine-tuning stages share the same neuron ordering. Validate the
// interpolated weights in closed loop before admitting one as a candidate.
for (let stage = 2; stage < checkpoints.length; stage++) {
  const a = checkpoints[stage - 1].pair[0].policy, b = checkpoints[stage].pair[0].policy;
  if (digest(JSON.stringify(a.weights)) === digest(JSON.stringify(b.weights))) continue;
  for (const fraction of [0.25, 0.5, 0.75]) {
    const policy = structuredClone(a);
    for (const [i, variable] of policy.weights.entries()) {
      variable.values = variable.values.map((v, j) => Math.fround(v + fraction * (b.weights[i].values[j] - v)));
    }
    candidates.push({ name: `Phase ${stage - 1} And ${stage} Mixed ${fraction}`, stages: [stage - 1, stage], fraction, policy });
  }
}
const root = resultsDirectory;
await mkdir(root, { recursive: true });
const dir = await mkdtemp(path.join(root, 'distillation-comparison-'));
console.log('Distillation Model Selection and Independent Comparison', dir);
const scores = [];
let winner = 0;
for (const [i, candidate] of candidates.entries()) {
  const policy = new Policy(away.config, candidate.policy);
  try {
    const drive = obs => policy.predict(obs, true).action;
    const city = validateDrivingPolicy(home.env, drive, development), forest = validateDrivingPolicy(away.env, drive, development);
    if (!i) assert.ok(city.completed === development.length && forest.completed === development.length);
    const eligible = city.completed === development.length && forest.completed === development.length &&
      (!i || (city.collisions <= scores[0].city.collisions && city.medianMs <= scores[0].city.medianMs + 500 &&
        forest.medianMs <= scores[0].forest.medianMs + 500));
    scores.push({ name: candidate.name, stages: candidate.stages, fraction: candidate.fraction, eligible, city, forest });
    const best = scores[winner].forest;
    if (eligible && (forest.collisions < best.collisions || (forest.collisions === best.collisions && forest.medianMs < best.medianMs))) winner = i;
    console.log(`${candidate.name} · Village ${city.medianMs} ms, Average Collision ${city.collisions} · Forest ${forest.medianMs} ms, Average Collision ${forest.collisions} · Finalist ${eligible}`);
  } finally { policy.dispose(); }
}
const selected = candidates[winner], weightsSHA256 = digest(JSON.stringify(selected.policy.weights));
const provenance = checkpoints.map(c => ({ directory: c.directory, hashes: c.pair.map(p => p.hash) }));
atomicJson(path.join(dir, 'selection.json'), { development, holdout, provenance, scores, winner, weightsSHA256 });
for (const track of tracks) {
  atomicJson(fileFor(dir, track), { format: checkpoints[0].pair[0].format, config: track.config, signature: track.env.signature,
    policy: selected.policy, savedAt: new Date().toISOString(), distillationSelection: { provenance, stages: selected.stages, fraction: selected.fraction, weightsSHA256 } });
}
console.log('Frozen Model', selected.name, weightsSHA256);
const benchmarkDir = path.join(dir, 'holdout'), results = [];
await mkdir(benchmarkDir);
for (const track of tracks) {
  await evaluateModel(path.dirname(fileFor(dir, track)), track.env, countBoostActivations(track.env.vehicle));
  const models = [{ name: 'Original Dual Track Model', file: fileFor(initialDir, track) },
    { name: 'Distillation Model Selection Results', file: fileFor(dir, track) }, { name: 'Dedicated model', file: track.expertFile }];
  results.push(await runTrackBenchmark(benchmarkDir, track.config.trackId, holdout, models));
}
atomicJson(path.join(benchmarkDir, 'summary.json'), { offsets: holdout, selected: selected.name, weightsSHA256, tracks: results });
