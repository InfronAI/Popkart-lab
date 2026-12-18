import test from 'node:test';
import assert from 'node:assert/strict';
import * as tf from '@tensorflow/tfjs';
import { DEFAULT_CONFIG, validateConfig } from '../src/config.mjs';
import { KartEnvironment, OBS_SIZE, loadTrack, guideAction, projectSegment } from '../src/simulator.mjs';
import { Random, computeGAE, summarizeEvaluation, Policy, assertCompatible } from '../src/policy.mjs';

test('Training parameters reject invalid types, infinite values, and out-of-bounds budgets.', () => {
  assert.throws(() => validateConfig({ laps: 0 }));
  assert.throws(() => validateConfig({ learningRate: Infinity }));
  assert.throws(() => validateConfig({ totalSteps: '1000' }));
  assert.throws(() => validateConfig({ trackId: '../../secret' }));
  assert.equal(validateConfig({ seed: 0 }).seed, 0);
});

test('GAE correctly distinguishes termination, time limit truncation, and rollout boundaries.', () => {
  const s = [{ reward: 1, value: 0.5, done: false }, { reward: 2, value: 0.7, done: true }];
  assert.deepEqual(computeGAE(s, 999, 1, 1), { advantages: [2.5, 1.3], returns: [3, 2] });
  assert.deepEqual(computeGAE([{ reward: 1, value: 2, done: true, truncated: true, terminalValue: 4 }], 99, 0.5, 1), { advantages: [1], returns: [3] });
  assert.deepEqual(computeGAE([{ reward: 1, value: 2, done: false }], 4, 0.5, 1), { advantages: [1], returns: [3] });
});

test('Failed episodes do not enter best score or median, but count towards completion rate.', () => {
  const results = summarizeEvaluation([
    { completed: true, timeMs: 11000, collisions: 0, progress: 1 },
    { completed: false, timeMs: 1000, collisions: 3, progress: 0.2 },
    { completed: true, timeMs: 13000, collisions: 0, progress: 1 },
  ]);
  assert.equal(results.bestMs, 11000); assert.equal(results.medianMs, 12000); assert.equal(results.completionRate, 2 / 3);
  assert.equal(summarizeEvaluation([{ completed: false, timeMs: 1, collisions: 1, progress: 0 }]).bestMs, null);
});

test('Random seeds are reproducible and recoverable.', () => {
  const a = new Random(42), b = new Random(42);
  for (let i = 0; i < 20; i++) assert.equal(a.next(), b.next());
  const saved = a.state; a.next(); b.state = saved; assert.equal(a.next(), (b.next(), b.next()));
});

test('Identical action sequences on real tracks yield identical physics trajectories.', async () => {
  const env = await KartEnvironment.create({ ...DEFAULT_CONFIG, maxEpisodeSeconds: 10 });
  const trace = () => {
    env.reset(); const frames = [];
    for (let i = 0; i < 100; i++) {
      const step = env.step(i < 75 ? 0 : 2);
      assert.equal(step.observation.length, OBS_SIZE); assert.ok(step.observation.every(Number.isFinite));
      frames.push([...env.frames.at(-1)]);
    }
    return frames;
  };
  const a = trace(), b = trace(); assert.deepEqual(a, b);
  assert.ok(Math.hypot(a.at(-1)[1] - a[0][1], a.at(-1)[2] - a[0][2]) > 100, 'Vehicles must actually move on the real track.');
  assert.ok(env.vehicle.displaySpeedKmh() > 50);
  env.reset(); while (!env.done) env.step(0);
  assert.equal(env.result().completed, false); assert.equal(env.result().reason, 'timeout');
});

test('Track and dynamic obstacle maps are rejected; missing physics cannot be silently ignored.', async () => {
  await assert.rejects(loadTrack('village_R06'), /rail/);
  await assert.rejects(loadTrack('factory_R01'), /runtime|consumer|obstacle/);
});

test('Connection corridors of sparse routes on highways are not misjudged as falling off track; progress is continuous.', async () => {
  assert.equal(projectSegment({ x: 70, y: 0, z: 2 }, { x: 2, y: 0, z: 0 }, { x: 110, y: 0, z: 0 }).lateral, 2);
  const env = await KartEnvironment.create(DEFAULT_CONFIG);
  for (let i = 0; i < 500; i++) {
    assert.equal(env.done, false, `Should not end early between original track sampling gaps:${env.reason}`);
    env.step(guideAction(env.observe()));
  }
  assert.ok(env.farthest > 1400);
});

test('PPO actually changes weights; model and Adam state resume consistent updates after restoration.', async () => {
  const config = { ...DEFAULT_CONFIG, epochs: 2, batchSize: 32 };
  const env = await KartEnvironment.create(config), p = new Policy(config);
  let obs = env.reset(); const samples = [];
  for (let i = 0; i < 64; i++) {
    const d = p.predict(obs), transition = env.step(d.action);
    samples.push({ ...d, ...transition, observation: obs }); obs = transition.observation;
  }
  const before = await p.serialize(), tensors = tf.memory().numTensors;
  p.update(samples, p.predict(obs, true).value);
  const checkpoint = await p.serialize(); assert.notDeepEqual(checkpoint.weights, before.weights);
  const q = new Policy(config, checkpoint); await q.restoreOptimizer(checkpoint);
  assert.deepEqual(q.predict(obs, true), p.predict(obs, true));
  const bootstrap = p.predict(obs, true).value;
  p.update(samples, bootstrap); q.update(samples, bootstrap);
  assert.deepEqual((await q.serialize()).weights, (await p.serialize()).weights);
  const memory = tf.memory().numTensors;
  for (let i = 0; i < 5; i++) { p.update(samples, bootstrap); await p.serialize(); }
  assert.ok(tf.memory().numTensors <= memory + 2, 'Training must not continuously leak Tensors.');
  assert.ok(tensors > 0);
  p.dispose(); q.dispose();
});

test('Model validation does not accept incorrect rules or invalid weights.', async () => {
  const env = await KartEnvironment.create(DEFAULT_CONFIG), p = new Policy(DEFAULT_CONFIG);
  const checkpoint = { format: 'kart-ai-checkpoint-v1', signature: env.signature, policy: await p.serialize() }; p.dispose();
  assertCompatible(checkpoint, env.signature);
  assert.throws(() => assertCompatible(checkpoint, { ...env.signature, laps: 1 }), /Incompatible/);
  checkpoint.policy.weights[2].values[0] = NaN;
  assert.throws(() => new Policy(DEFAULT_CONFIG, checkpoint.policy), /Invalid/);
  assert.ok(Number.isInteger(guideAction(new Array(OBS_SIZE).fill(0))));
});
