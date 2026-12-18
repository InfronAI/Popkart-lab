import { resultsDirectory, requireLab } from '../shared/workspace.mjs';
import '../../apps/training-lab/src/bootstrap.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { validateConfig } from '../../apps/training-lab/src/config.mjs';
import { Policy, Random, assertCompatible } from '../../apps/training-lab/src/policy.mjs';
import { ACTIONS, KartEnvironment } from '../../apps/training-lab/src/simulator.mjs';
import { atomicJson } from '../../apps/training-lab/src/storage.mjs';
import { countBoostActivations } from '../shared/cornering.mjs';
import { evaluateModel, validateDrivingPolicy } from '../evaluation/evaluate-model.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'learning-rate': { type: 'string', default: '0.0007' } } });
const [parentDir, homeFile, awayFile, ...extra] = positionals;
if (!awayFile || extra.length) throw Error('Usage: node bin/lab.mjs distill-tracks [--learning-rate learning_rate] <Dual track model directory> <Original Track Specific Model.json> <New Track Specific Model.json>');
const learningRate = Number(values['learning-rate']);
assert.ok(Number.isFinite(learningRate) && learningRate > 0, 'Learning rate must be a finite positive number');
const digest = data => createHash('sha256').update(data).digest('hex');
const tf = requireLab('@tensorflow/tfjs');
const tracks = [];
for (const [i, file] of [homeFile, awayFile].entries()) {
  const bytes = await readFile(file), specialist = JSON.parse(bytes), config = validateConfig(specialist.config);
  const parentFile = path.join(parentDir, i === 0 ? config.trackId : '', 'model.json');
  const parentBytes = await readFile(parentFile), parent = JSON.parse(parentBytes);
  const env = await KartEnvironment.create(config);
  assertCompatible(parent, env.signature);
  assertCompatible(specialist, env.signature);
  assert.deepEqual(validateConfig(parent.config), config);
  assert.equal(config.guidance, 0);
  assert.equal(config.referenceId, '');
  tracks.push({ config, env, parent, expert: new Policy(config, specialist.policy),
    parentSHA256: digest(parentBytes), specialistSHA256: digest(bytes), rows: [], impacts: [], brakes: [], disagreements: [] });
}
const [home, away] = tracks;
assert.notEqual(home.config.trackId, away.config.trackId);
assert.deepEqual({ ...home.config, trackId: away.config.trackId }, away.config);
assert.deepEqual({ ...home.env.signature, trackId: away.config.trackId, trackHash: away.env.signature.trackHash }, away.env.signature);
assert.deepEqual(home.parent.policy, away.parent.policy);
const seed = 81473, trainingOffsets = [-0.8, 0.8, -0.15, 0.15], validationOffsets = [-0.3, 0.3];
const temperature = 2, perTrackBatch = 48, batchesPerCheck = 320, rounds = 6;
const timeAllowanceMs = 500;
const random = new Random(seed), pick = rows => rows[Math.floor(random.next() * rows.length)];
const policy = new Policy(home.config, home.parent.policy);
const optimizer = tf.train.adam(learningRate), prior = tf.zeros([1, ACTIONS.length]);
const drive = obs => policy.predict(obs, true).action;

function collect(track, offset, driver, expertDriving) {
  const { env, expert } = track, observations = [], actions = [], hits = [];
  let obs = env.reset(offset), crashes = 0;
  while (!env.done) {
    observations.push(obs);
    const action = driver(obs);
    actions.push(action);
    obs = env.step(action).observation;
    const count = env.vehicle.runtime.resultCrashCount;
    if (count > crashes) hits.push(actions.length - 1);
    crashes = count;
  }
  const nearImpact = new Set();
  for (const hit of hits) for (let i = Math.max(0, hit - 24); i <= Math.min(hit + 12, actions.length - 1); i++) nearImpact.add(i);
  for (let begin = 0; begin < observations.length; begin += 256) {
    const chunk = observations.slice(begin, begin + 256);
    const probabilities = tf.tidy(() => tf.softmax(expert.forward(tf.tensor2d(chunk), prior).logits.div(temperature)).arraySync());
    for (const [j, observation] of chunk.entries()) {
      const i = begin + j, target = probabilities[j], label = target.indexOf(Math.max(...target));
      const row = { observation, target };
      track.rows.push(row);
      if (!expertDriving && label !== actions[i]) track.disagreements.push(row);
      if (ACTIONS[label].reverse) track.brakes.push(row);
      if (nearImpact.has(i)) track.impacts.push(row);
    }
  }
  return { offset, expertDriving, observations: observations.length, ...env.result() };
}

function fit() {
  let lossTotal = 0;
  for (let batch = 0; batch < batchesPerCheck; batch++) {
    const samples = [];
    for (const track of tracks) {
      for (let i = 0; i < perTrackBatch; i++) {
        let pool = track.rows;
        if (i % 8 === 0 && track.brakes.length) pool = track.brakes;
        else if (i % 8 === 1 && track.disagreements.length) pool = track.disagreements;
        else if (i % 4 === 2 && track.impacts.length) pool = track.impacts;
        samples.push(pick(pool));
      }
    }
    lossTotal += tf.tidy(() => {
      const inputs = tf.tensor2d(samples.map(s => s.observation)), targets = tf.tensor2d(samples.map(s => s.target));
      return optimizer.minimize(() => tf.losses.softmaxCrossEntropy(targets, policy.forward(inputs, prior).logits.div(temperature))
        .mul(temperature ** 2), true, policy.variables.slice(0, 6)).dataSync()[0];
    });
  }
  assert.ok(Number.isFinite(lossTotal));
  return lossTotal / batchesPerCheck;
}

const root = resultsDirectory;
await mkdir(root, { recursive: true });
const dir = await mkdtemp(path.join(root, 'distill-tracks-'));
const provenance = tracks.map(t => ({ trackId: t.config.trackId, parentSHA256: t.parentSHA256, specialistSHA256: t.specialistSHA256 }));
const protocol = { seed, trainingOffsets, validationOffsets, temperature, learningRate, perTrackBatch, batchesPerCheck, rounds, timeAllowanceMs, provenance };
const history = [], collection = [];
let reference, best, selectedStep = 0;
async function check(step, loss) {
  const homeResult = validateDrivingPolicy(home.env, drive, validationOffsets);
  const awayResult = validateDrivingPolicy(away.env, drive, validationOffsets);
  reference ??= { home: homeResult, away: awayResult };
  const eligible = homeResult.completed === validationOffsets.length && awayResult.completed === validationOffsets.length &&
    homeResult.collisions <= reference.home.collisions &&
    homeResult.medianMs <= reference.home.medianMs + timeAllowanceMs && awayResult.medianMs <= reference.away.medianMs + timeAllowanceMs;
  if (!step) assert.ok(eligible, 'Parent model must complete all validation starts on both tracks');
  if (eligible && (!best || awayResult.collisions < best.collisions ||
      (awayResult.collisions === best.collisions && awayResult.medianMs < best.medianMs))) {
    best = awayResult;
    selectedStep = step;
    const weights = await policy.serialize();
    delete weights.optimizer;
    const distillation = { provenance, selectedStep, weightsSHA256: digest(JSON.stringify(weights.weights)) };
    for (const track of tracks) {
      const targetDir = track === home ? path.join(dir, home.config.trackId) : dir;
      atomicJson(path.join(targetDir, 'model.json'), { format: track.parent.format, config: track.config,
        signature: track.env.signature, savedAt: new Date().toISOString(), policy: weights, distillation });
    }
  }
  history.push({ step, loss, eligible, home: homeResult, away: awayResult });
  atomicJson(path.join(dir, 'training.json'), { ...protocol, selectedStep, history, collection, finished: step === rounds * batchesPerCheck * 2 });
  console.log(`${step} Next Update · Village ${homeResult.completed}/2, ${homeResult.medianMs} ms, Average Collision ${homeResult.collisions} · Forest ${awayResult.completed}/2, ${awayResult.medianMs} ms, Average Collision ${awayResult.collisions} · Selected ${selectedStep}`);
}
console.log('Dual Teacher Distillation Experiment', dir);
try {
  await check(0, null);
  for (let round = 0; round < rounds; round++) {
    for (const track of tracks) {
      const expertOffset = trainingOffsets[round % trainingOffsets.length], learnerOffset = trainingOffsets[(round + 2) % trainingOffsets.length];
      const expertRun = collect(track, expertOffset, obs => track.expert.predict(obs, true).action, true);
      const learnerRun = collect(track, learnerOffset, drive, false);
      collection.push({ round: round + 1, trackId: track.config.trackId, expertRun, learnerRun,
        labels: track.rows.length, nearImpact: track.impacts.length, brakeLabels: track.brakes.length, disagreements: track.disagreements.length });
    }
    for (let part = 1; part <= 2; part++) await check((2 * round + part) * batchesPerCheck, fit());
  }
} finally {
  optimizer.dispose(); prior.dispose(); policy.dispose();
  for (const track of tracks) track.expert.dispose();
}
for (const track of tracks) {
  const targetDir = track === home ? path.join(dir, home.config.trackId) : dir;
  await evaluateModel(targetDir, track.env, countBoostActivations(track.env.vehicle));
}
