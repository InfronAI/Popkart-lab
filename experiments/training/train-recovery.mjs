import { resultsDirectory, requireLab } from '../shared/workspace.mjs';
import '../../apps/training-lab/src/bootstrap.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import { validateConfig } from '../../apps/training-lab/src/config.mjs';
import { ACTIONS, KartEnvironment } from '../../apps/training-lab/src/simulator.mjs';
import { Policy, Random, assertCompatible, summarizeEvaluation } from '../../apps/training-lab/src/policy.mjs';
import { atomicJson } from '../../apps/training-lab/src/storage.mjs';
import { clearanceAction, countBoostActivations } from '../shared/cornering.mjs';
import { evaluateModel } from '../evaluation/evaluate-model.mjs';
import { fitAnchoredActor } from './anchored-training.mjs';
import { disturbedRace, nominalRace, steerAction } from '../shared/recovery.mjs';

const [file, ...extra] = process.argv.slice(2);
if (!file || extra.length) throw Error('Usage: node bin/lab.mjs train-recovery <Wall Distance Braking Model.json>');
const bytes = await readFile(file), parent = JSON.parse(bytes);
const sourceHash = createHash('sha256').update(bytes).digest('hex');
const config = validateConfig(parent.config);
const env = await KartEnvironment.create(config);
assertCompatible(parent, env.signature);
assert.equal(config.guidance, 0);
assert.equal(config.trackId, 'village_R01');
assert.equal(config.laps, 2);
assert.equal(parent.imitation?.teacher, 'clearance');
const tuning = parent.imitation.tuning;
const tf = requireLab('@tensorflow/tfjs');
const policy = new Policy(config, parent.policy), frozen = new Policy(config, parent.policy);
const seed = 7123, random = new Random(seed);
const trainingOffsets = [-0.8, -0.15, 0.15, 0.8], validationOffsets = [-0.3, 0.3];
const pulseCenters = [320, 735, 1150, 1350, 1820, 2320, 3065, 3475];
const batches = 240, rounds = 5, batchSize = 48, learningRate = 0.00025, anchorWeight = 0.18;
const optimizer = tf.train.adam(learningRate), prior = tf.zeros([1, ACTIONS.length]);
const drive = obs => policy.predict(obs, true).action;
const pick = rows => rows[Math.floor(random.next() * rows.length)];
const anchors = [], corrections = [], history = [];
function collectAnchors() {
  for (const offset of trainingOffsets) {
    let obs = env.reset(offset);
    while (!env.done) {
      anchors.push(obs);
      obs = env.step(frozen.predict(obs, true).action).observation;
    }
  }
}

function collectCorrections() {
  const pulses = [];
  for (const offset of trainingOffsets) {
    const plan = Array.from({length: config.laps}, (_, lap) => pulseCenters.map(center => ({
      distance: lap * env.track.length + center + (random.next() - 0.5) * 90,
      direction: pick([-1, 1]), decisions: 3 + Math.floor(random.next() * 8),
    }))).flat();
    let obs = env.reset(offset), next = 0, remaining = 0, after = 0, pulse;
    while (!env.done) {
      if (next < plan.length && env.previousDistance >= plan[next].distance) {
        pulse = plan[next++];
        remaining = pulse.decisions;
        pulses.push({ offset, startMs: env.elapsed, ...pulse });
      }
      let action = drive(obs);
      if (remaining) {
        action = steerAction(action, pulse.direction);
        if (--remaining === 0) after = 48;
      } else if (after > 0) {
        corrections.push({ observation: obs, label: clearanceAction(obs, tuning) });
        after--;
      }
      obs = env.step(action).observation;
    }
  }
  return pulses;
}

function validate() {
  const nominal = [], disturbed = [];
  for (const [i, offset] of validationOffsets.entries()) {
    const baseline = nominalRace(env, drive, offset);
    nominal.push(baseline.result);
    for (const [j, distance] of [1365, 3105, 3505].entries()) {
      const direction = (i + j) % 2 === 0 ? -1 : 1;
      disturbed.push(disturbedRace(env, drive, baseline, { offset, distance, direction, decisions: j === 1 ? 6 : 8 }));
    }
  }
  return { nominal, disturbed, clean: summarizeEvaluation(nominal),
    stress: summarizeEvaluation(disturbed.map(e => e.result)) };
}

const root = resultsDirectory;
await mkdir(root, { recursive: true });
const output = await mkdtemp(path.join(root, 'recovery-training-'));
const modelFile = path.join(output, 'model.json');
console.log('Correction Training Directory', output);
let best, selectedRound = 0;
try {
  const reference = validate();
  best = reference.stress;
  history.push({ round: 0, validation: reference });
  atomicJson(modelFile, parent);
  collectAnchors();
  for (let round = 1; round <= rounds; round++) {
    const pulses = collectCorrections();
    const loss = fitAnchoredActor({ tf, policy, frozen, optimizer, prior, batches, batchSize, anchorWeight, pick }, anchors, corrections);
    const validation = validate();
    const { clean, stress } = validation;
    const eligible = clean.completed === clean.count && clean.collisions <= reference.clean.collisions &&
      clean.medianMs <= reference.clean.medianMs + 350;
    const better = stress.completed > best.completed || (stress.completed === best.completed &&
      (stress.collisions < best.collisions || (stress.collisions === best.collisions && stress.medianMs < best.medianMs)));
    history.push({ round, pulses, labelsSoFar: corrections.length, loss, eligible, validation });
    if (eligible && better) {
      const weights = await policy.serialize();
      delete weights.optimizer;
      selectedRound = round;
      best = stress;
      atomicJson(modelFile, { ...parent, savedAt: new Date().toISOString(), policy: weights,
        recoveryTraining: { sourceHash, seed, selectedRound, labels: corrections.length } });
    }
    console.log(`Round ${round} · Cumulative Correction Labels ${corrections.length} · Standard ${clean.medianMs} ms · Perturbed Collision ${stress.collisions * stress.count} Times · Selected ${selectedRound} Round`);
  }
} finally {
  optimizer.dispose(); prior.dispose(); policy.dispose(); frozen.dispose();
}
atomicJson(path.join(output, 'training.json'), { sourceHash, seed, trainingOffsets, validationOffsets, pulseCenters,
  cleanSamples: anchors.length, correctiveLabels: corrections.length, batchSize, batches, rounds, learningRate,
  anchorWeight, selectedRound, history });
await evaluateModel(output, env, countBoostActivations(env.vehicle));
