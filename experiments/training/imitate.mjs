import { resultsDirectory, requireLab, labUrl } from '../shared/workspace.mjs';
import '../../apps/training-lab/src/bootstrap.mjs';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { validateConfig } from '../../apps/training-lab/src/config.mjs';
import { KartEnvironment, guideAction, ACTIONS } from '../../apps/training-lab/src/simulator.mjs';
import { Policy, Random, summarizeEvaluation } from '../../apps/training-lab/src/policy.mjs';
import { atomicJson } from '../../apps/training-lab/src/storage.mjs';
import { countBoostActivations, teacherFromCalibration } from '../shared/cornering.mjs';
import { evaluateModel } from '../evaluation/evaluate-model.mjs';

const tf = requireLab('@tensorflow/tfjs');
const trainingOffsets = [-0.8, -0.15, 0.15, 0.8];
const validationOffsets = [-0.3, 0.3];
const { values } = parseArgs({ options: { corners: { type: 'string' }, grip: { type: 'boolean' }, track: { type: 'string' } } });
if (values.grip && !values.corners) throw Error('--grip requires --corners to specify calibration results');
const calibration = values.corners ? JSON.parse(await readFile(values.corners, 'utf8')) : null;
const config = validateConfig({ trackId: values.track ?? calibration?.signature?.trackId ?? 'village_R01',
  vehicleId: 373, laps: 2, seed: 42, guidance: 0, totalSteps: 8192 });
const clearance = calibration?.format === 'kart-clearance-calibration-v1';
const teacherProbabilities = clearance ? [1, 0.5, 0.25, 0.1, 0, 0, 0] : [1, 0.5, 0.25, 0.1, 0];
const techniques = Boolean(calibration && !clearance && !values.grip);
const teacherName = clearance ? 'clearance' : techniques ? 'cornering' : 'grip';
const batchSize = 96, batchesPerRound = clearance ? 1400 : calibration ? 1000 : 600, learningRate = 0.003;
const random = new Random(config.seed);
const env = await KartEnvironment.create(config);
const teacher = calibration ? teacherFromCalibration(calibration, env.signature, techniques) : guideAction;
const boosts = calibration ? countBoostActivations(env.vehicle) : null;
const policy = new Policy(config);
const optimizer = tf.train.adam(learningRate);
const zeroPrior = tf.zeros([1, ACTIONS.length]);

// This deployment path uses only the learned logits. The teacher supplies labels in collect().
function drive(observation) {
  return tf.tidy(() => policy.forward(tf.tensor2d([observation]), zeroPrior)
    .logits.argMax(1).dataSync()[0]);
}

function collect(teacherProbability) {
  const samples = [];
  for (const offset of trainingOffsets) {
    let observation = env.reset(offset);
    while (!env.done) {
      const label = teacher(observation);
      samples.push({ observation, label });
      const action = random.next() < teacherProbability ? label : drive(observation);
      observation = env.step(action).observation;
    }
  }
  return samples;
}

function fit(accumulated, latest) {
  let lossSum = 0;
  const drifts = techniques ? accumulated.filter(row => ACTIONS[row.label].drift) : [];
  const brakes = clearance ? accumulated.filter(row => ACTIONS[row.label].reverse) : [];
  for (let i = 0; i < batchesPerRound; i++) {
    const batch = Array.from({ length: batchSize }, (_, index) => {
      let pool = index % 2 === 0 ? accumulated : latest;
      if (drifts.length && index % 8 === 1) pool = drifts;
      if (brakes.length && index % 8 === 1) pool = brakes;
      const row = pool[Math.floor(random.next() * pool.length)];
      if (clearance && index % 3 === 0) {
        const observation = reflectObservation(row.observation);
        return { observation, label: teacher(observation) };
      }
      // A usable slot is often spent in a single decision. Teach that feature using
      // counterfactual labels without treating these observations as simulator transitions.
      if (techniques && index % 4 === 0) {
        const observation = row.observation.slice();
        observation[4] = 1 / 3;
        return { observation, label: teacher(observation) };
      }
      return row;
    });
    lossSum += tf.tidy(() => {
      const inputs = tf.tensor2d(batch.map(item => item.observation));
      const labels = tf.oneHot(tf.tensor1d(batch.map(item => item.label), 'int32'), ACTIONS.length);
      const loss = optimizer.minimize(() => tf.losses.softmaxCrossEntropy(
        labels, policy.forward(inputs, zeroPrior).logits), true, policy.variables.slice(0, 6));
      return loss.dataSync()[0];
    });
  }
  if (!Number.isFinite(lossSum)) throw Error('Imitation learning loss is not a finite number');
  return lossSum / batchesPerRound;
}

// Reflect the lateral velocity, yaw, route points, wall rays and ground probes.
// The label is recomputed by the teacher. These rows are excluded from simulator step counts.
function reflectObservation(obs) {
  const reflected = obs.slice();
  for (const i of [1, 2, 8, 10, 12, 14, 16]) reflected[i] = -obs[i];
  for (let i = 0; i < 7; i++) reflected[18 + i] = obs[24 - i];
  reflected[25] = obs[27];
  reflected[27] = obs[25];
  return reflected;
}

function validate() {
  const episodes = validationOffsets.map(offset => {
    let observation = env.reset(offset);
    const before = boosts?.();
    while (!env.done) observation = env.step(drive(observation)).observation;
    return calibration ? { ...env.result(), boostActivations: boosts() - before } : env.result();
  });
  return { ...summarizeEvaluation(episodes), episodes };
}

function preferable(a, b) {
  if (!b || a.completed !== b.completed) return !b || a.completed > b.completed;
  if (calibration && a.completed) {
    const boosted = s => s.episodes.filter(e => e.completed && e.boostActivations > 0).length;
    if (techniques && boosted(a) !== boosted(b)) return boosted(a) > boosted(b);
    const cost = s => s.medianMs + (clearance ? 2200 : 500) * s.collisions;
    if (cost(a) !== cost(b)) return cost(a) < cost(b);
  }
  if (a.completed && a.medianMs !== b.medianMs) return a.medianMs < b.medianMs;
  if (a.maxProgress !== b.maxProgress) return a.maxProgress > b.maxProgress;
  return a.collisions < b.collisions;
}

const resultsDir = resultsDirectory;
await mkdir(resultsDir, { recursive: true });
const prefix = calibration ? (techniques ? 'corner' : teacherName) + '-imitation-' : 'imitation-';
const output = await mkdtemp(path.join(resultsDir, prefix));
const modelFile = path.join(output, 'model.json');
console.log('Imitation Learning Experiment', output);
const accumulated = [], rounds = [];
let best = null, selectedRound;
try {
  for (const [index, teacherProbability] of teacherProbabilities.entries()) {
    const latest = collect(teacherProbability);
    for (const row of latest) accumulated.push(row);
    const loss = fit(accumulated, latest);
    const validation = validate();
    rounds.push({ round: index + 1, teacherProbability, labels: latest.length, loss, validation });
    console.log(`Round ${index + 1}, Cumulative Labels ${accumulated.length}, Validation Completion ${validation.completed}/${validation.count}, Median Time ${validation.medianMs ?? '—'} ms`);
    if (preferable(validation, best)) {
      best = validation;
      selectedRound = index + 1;
      const weights = await policy.serialize();
      // PPO fine-tuning starts with a fresh optimizer and its own training counter.
      delete weights.optimizer;
      atomicJson(modelFile, { format: 'kart-ai-checkpoint-v1',
        savedAt: new Date().toISOString(), signature: env.signature, config, policy: weights,
        imitation: { selectedRound, trainingLabels: accumulated.length,
          ...(calibration && { teacher: teacherName, tuning: calibration.selected.tuning }) } });
    }
  }
} finally {
  optimizer.dispose();
  zeroPrior.dispose();
  policy.dispose();
}

const report = await evaluateModel(output, env, boosts);
await writeFile(path.join(output, 'training.json'), JSON.stringify({
  revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fileURLToPath(labUrl), encoding: 'utf8' }).trim(),
  config, trainingOffsets, validationOffsets, evaluationOffsets: [-0.4, 0, 0.4],
  ...(calibration && { teacher: teacherName, tuning: calibration.selected.tuning,
    counterfactualLabelsPerRound: techniques ? batchesPerRound * batchSize / 4 : 0,
    driftBatchFraction: techniques ? 1 / 8 : 0 }),
  ...(clearance && { mirroredBatchFraction: 1 / 3, brakeBatchFraction: 1 / 8, collisionCostMs: 2200 }),
  learningRate, batchSize, batchesPerRound, rounds, selectedRound, totalLabels: accumulated.length,
  evaluation: { completed: report.completed, count: report.count, medianMs: report.medianMs },
}, null, 2) + '\n');
