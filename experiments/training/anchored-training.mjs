import assert from 'node:assert/strict';
import { ACTIONS } from '../../apps/training-lab/src/simulator.mjs';

export function fitAnchoredActor({ tf, policy, frozen, optimizer, prior, batches, batchSize, anchorWeight, pick }, anchors, corrections) {
  assert.ok(anchors.length && corrections.length, 'Requires normal driving samples and samples with action labels');
  const brakes = corrections.filter(s => ACTIONS[s.label].reverse);
  let total = 0;
  for (let i = 0; i < batches; i++) {
    const clean = Array.from({length: batchSize}, () => pick(anchors));
    const rows = Array.from({length: batchSize}, (_, j) => pick(brakes.length && j % 8 === 0 ? brakes : corrections));
    total += tf.tidy(() => {
      const inputs = tf.tensor2d(rows.map(r => r.observation));
      const labels = tf.oneHot(tf.tensor1d(rows.map(r => r.label), 'int32'), ACTIONS.length);
      const nominal = tf.tensor2d(clean), targets = frozen.forward(nominal, prior).logits;
      const loss = optimizer.minimize(() => {
        const corrective = tf.losses.softmaxCrossEntropy(labels, policy.forward(inputs, prior).logits);
        const anchor = tf.losses.meanSquaredError(targets, policy.forward(nominal, prior).logits);
        return corrective.add(anchor.mul(anchorWeight));
      }, true, policy.variables.slice(0, 6));
      return loss.dataSync()[0];
    });
  }
  assert.ok(Number.isFinite(total));
  return total / batches;
}
