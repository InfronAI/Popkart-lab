import * as tf from '@tensorflow/tfjs';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { decisionObservation, Random } from './policy.mjs';
import { KartEnvironment, guideAction, ACTIONS } from './simulator.mjs';

// Demonstrations label all three EX outputs. The ordinary action and value heads
// retain their initial values, so the same route-following prior still drives the car.
export async function initializeExceed(policy, config) {
  const teacher = await KartEnvironment.create(config);
  const positive = [], negative = [];
  let teacherSteps = 0;
  const offsets = [-0.25, 0.25];
  for (const offset of offsets) {
    let observation = teacher.reset(offset);
    while (!teacher.done) {
      const action = guideAction(observation);
      if (observation[29]) (action >= ACTIONS.length ? positive : negative).push({ observation, action });
      observation = teacher.step(action).observation;
      if (++teacherSteps % 128 === 0) await yieldLoop();
    }
  }
  const summary = { offsets, teacherSteps, releaseLabels: positive.length, otherReadyLabels: negative.length, batches: 0 };
  if (!positive.length || !negative.length) return summary;
  const batchSize = 64, batches = 400, sampler = new Random(config.seed);
  const [weights, bias] = policy.variables.slice(4, 6);
  const mask = tf.tensor1d(Array.from({ length: policy.actionCount }, (_, i) => Number(i >= ACTIONS.length)));
  const optimizer = tf.train.adam(0.012);
  try {
    for (let batch = 0; batch < batches; batch++) {
      const samples = Array.from({ length: batchSize }, (_, i) => {
        const pool = i < batchSize / 4 ? positive : negative;
        return pool[Math.floor(sampler.next() * pool.length)];
      });
      tf.tidy(() => {
        // Linear cue withdrawal over the first half, followed by blind imitation.
        const schedule = { seed: config.seed, exceedFadeSteps: batches * batchSize / 2 };
        const inputs = samples.map((s, i) => decisionObservation(s.observation, schedule, batch * batchSize + i, false));
        const xs = tf.tensor2d(inputs);
        const prior = tf.oneHot(tf.tensor1d(inputs.map(guideAction), 'int32'), policy.actionCount);
        const labels = tf.oneHot(tf.tensor1d(samples.map(s => s.action), 'int32'), policy.actionCount);
        const { grads } = tf.variableGrads(() =>
          tf.losses.softmaxCrossEntropy(labels, policy.forward(xs, prior).logits), [weights, bias]);
        optimizer.applyGradients({ [weights.name]: grads[weights.name].mul(mask), [bias.name]: grads[bias.name].mul(mask) });
      });
      if (batch % 16 === 0) await yieldLoop();
    }
    return { ...summary, batches };
  } finally { optimizer.dispose(); mask.dispose(); }
}
