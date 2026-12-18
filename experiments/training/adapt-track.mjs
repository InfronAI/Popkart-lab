import { resultsDirectory, requireLab } from '../shared/workspace.mjs';
import '../../apps/training-lab/src/bootstrap.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { validateConfig } from '../../apps/training-lab/src/config.mjs';
import { Policy, Random, assertCompatible } from '../../apps/training-lab/src/policy.mjs';
import { ACTIONS, KartEnvironment, guideAction } from '../../apps/training-lab/src/simulator.mjs';
import { atomicJson } from '../../apps/training-lab/src/storage.mjs';
import { fitAnchoredActor } from './anchored-training.mjs';
import { countBoostActivations, teacherFromCalibration } from '../shared/cornering.mjs';
import { evaluateModel, validateDrivingPolicy } from '../evaluation/evaluate-model.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'source-weight': { type: 'string', default: '0.015' } } });
const [modelFile, calibrationFile, ...extra] = positionals;
if (!modelFile || extra.length) throw Error('Usage: node bin/lab.mjs adapt-track [--source-weight factor] <original weight cross-track model.json> [Target Track Wall Distance Calibration.json]');
const anchorWeight = Number(values['source-weight']);
assert.ok(Number.isFinite(anchorWeight) && anchorWeight > 0, 'Original track output error coefficient must be a finite positive number');
const bytes = await readFile(modelFile), model = JSON.parse(bytes);
const digest = data => createHash('sha256').update(data).digest('hex');
const transfer = model.trackTransfer;
assert.equal(transfer?.targetTrainingSteps, 0, 'Requires original weight cross-track model');
assert.equal(digest(JSON.stringify(model.policy.weights)), transfer.weightsSHA256);
const targetConfig = validateConfig(model.config);
const sourceConfig = validateConfig({ ...targetConfig, trackId: transfer.sourceSignature.trackId });
assert.equal(targetConfig.guidance, 0);
assert.equal(targetConfig.referenceId, '');
const target = await KartEnvironment.create(targetConfig), source = await KartEnvironment.create(sourceConfig);
assertCompatible(model, target.signature);
assert.deepEqual(transfer.sourceSignature, source.signature);
assert.deepEqual({ ...source.signature, trackId: targetConfig.trackId, trackHash: target.signature.trackHash }, target.signature);
let teacher = guideAction, teacherName = 'route', calibrationHash = null;
if (calibrationFile) {
  const raw = await readFile(calibrationFile), calibration = JSON.parse(raw);
  assert.equal(calibration.format, 'kart-clearance-calibration-v1');
  assert.ok(calibration.selected?.episodes.length && calibration.selected.episodes.every(e => e.completed));
  calibrationHash = digest(raw);
  teacher = teacherFromCalibration(calibration, target.signature);
  teacherName = 'clearance';
}

const tf = requireLab('@tensorflow/tfjs');
const policy = new Policy(targetConfig, model.policy), frozen = new Policy(sourceConfig, model.policy);
const seed = 8243, random = new Random(seed);
const trainOffsets = [-0.8, -0.15, 0.15, 0.8], validationOffsets = [-0.3, 0.3];
const probabilities = [1, 0.60, 0.35, 0.15, 0, 0, 0];
const learningRate = 0.001, batches = 800, batchSize = 48, collisionCostMs = 2200;
const optimizer = tf.train.adam(learningRate), prior = tf.zeros([1, ACTIONS.length]);
const pick = rows => rows[Math.floor(random.next() * rows.length)];
const drive = obs => policy.predict(obs, true).action;
const anchors = [], labels = [], history = [];

function addSourceSamples(driver, offsets) {
  for (const offset of offsets) {
    let obs = source.reset(offset);
    while (!source.done) {
      anchors.push(obs);
      obs = source.step(driver(obs)).observation;
    }
  }
}
function addTargetSamples(probability) {
  for (const offset of trainOffsets) {
    let obs = target.reset(offset);
    while (!target.done) {
      const label = teacher(obs);
      labels.push({ observation: obs, label });
      const action = random.next() < probability ? label : drive(obs);
      obs = target.step(action).observation;
    }
  }
}
function assess() {
  const home = validateDrivingPolicy(source, drive, validationOffsets), away = validateDrivingPolicy(target, drive, validationOffsets);
  const cost = result => (result.medianMs ?? targetConfig.maxEpisodeSeconds * 1000) + collisionCostMs * result.collisions;
  return { home, away, completions: home.completed + away.completed, cost: (cost(home) + cost(away)) / 2 };
}

const root = resultsDirectory;
await mkdir(root, { recursive: true });
const dir = await mkdtemp(path.join(root, 'adapt-' + targetConfig.trackId + '-'));
const sourceDir = path.join(dir, sourceConfig.trackId);
const provenance = { initialCheckpointSHA256: digest(bytes), sourceSignature: source.signature, targetSignature: target.signature,
  initialWeightsSHA256: transfer.weightsSHA256, teacher: teacherName, calibrationHash, seed };
console.log('Dual track adaptation training', dir);
let selectedRound = 0, best = null;
try {
  addSourceSamples(obs => frozen.predict(obs, true).action, trainOffsets);
  for (let round = 0; round <= probabilities.length; round++) {
    let loss = null;
    if (round) {
      addTargetSamples(probabilities[round - 1]);
      addSourceSamples(drive, [trainOffsets[(round - 1) % trainOffsets.length]]);
      loss = fitAnchoredActor({ tf, policy, frozen, optimizer, prior, batches, batchSize, anchorWeight, pick }, anchors, labels);
    }
    const result = assess();
    history.push({ round, loss, targetLabels: labels.length, sourceSamples: anchors.length, ...result });
    if (!best || result.completions > best.completions || (result.completions === best.completions && result.cost < best.cost)) {
      best = result;
      selectedRound = round;
      const weights = await policy.serialize();
      delete weights.optimizer;
      const trackAdaptation = { ...provenance, selectedRound, targetLabels: labels.length, sourceSamples: anchors.length,
        weightsSHA256: digest(JSON.stringify(weights.weights)) };
      for (const [out, config, signature] of [[dir, targetConfig, target.signature], [sourceDir, sourceConfig, source.signature]]) {
        atomicJson(path.join(out, 'model.json'), { format: model.format, savedAt: new Date().toISOString(),
          config, signature, policy: weights, trackAdaptation });
      }
    }
    console.log(`Lap ${round} Wheel · Original Track ${result.home.completed}/2, ${result.home.medianMs ?? '—'} ms, Average Collision ${result.home.collisions} · New Track ${result.away.completed}/2, ${result.away.medianMs ?? '—'} ms, Average Collision ${result.away.collisions} · Selected ${selectedRound} Round`);
  }
} finally {
  optimizer.dispose(); prior.dispose(); frozen.dispose(); policy.dispose();
}
atomicJson(path.join(dir, 'training.json'), { ...provenance, probabilities, learningRate, batches, batchSize, anchorWeight,
  collisionCostMs, trainOffsets, validationOffsets, selectedRound, history });
await evaluateModel(dir, target, countBoostActivations(target.vehicle));
await evaluateModel(sourceDir, source, countBoostActivations(source.vehicle));
