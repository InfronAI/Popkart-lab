// Two categorical decisions share an actor/critic. Disjoint phase features give each head its own weights.
import * as tf from '@tensorflow/tfjs';
import { Random, computeGAE } from './policy.mjs';
const actions = 5;

export class BendPolicy {
  constructor(seed, saved) {
    const width = saved?.actor.length ?? 14;
    this.rng = new Random(seed);
    this.actor = tf.tidy(() =>
      tf.variable(
        saved
          ? tf.tensor2d(saved.actor, [width, actions])
          : tf.randomNormal([width, actions], 0, 0.015, 'float32', seed),
      ),
    );
    this.critic = tf.tidy(() =>
      tf.variable(saved ? tf.tensor2d(saved.critic, [width, 1]) : tf.zeros([width, 1])),
    );
    this.optimizer = tf.train.adam(0.025);
    this.refresh();
  }
  refresh() {
    this.weights = this.actor.arraySync();
    this.values = this.critic.dataSync();
  }
  pick(obs, deterministic) {
    const scores = Array.from({ length: actions }, (_, a) =>
      obs.reduce((sum, x, i) => sum + x * this.weights[i][a], 0),
    );
    const max = Math.max(...scores),
      exp = scores.map((x) => Math.exp(x - max)),
      sum = exp.reduce((a, b) => a + b, 0);
    const prob = exp.map((x) => x / sum);
    let action = scores.indexOf(max);
    if (!deterministic) {
      let draw = this.rng.next();
      action = prob.length - 1;
      for (let i = 0; i < prob.length; i++)
        if ((draw -= prob[i]) <= 0) {
          action = i;
          break;
        }
    }
    return {
      action,
      logProb: Math.log(prob[action]),
      value: obs.reduce((s, x, i) => s + x * this.values[i], 0),
    };
  }
  clone(labels) {
    if (!labels.length) throw Error('No successful single drift demonstration available for pre-training');
    const optimizer = tf.train.adam(0.045);
    for (let epoch = 0; epoch < 45; epoch++)
      tf.tidy(() => {
        const xs = tf.tensor2d(labels.map((r) => r.obs)),
          target = tf.oneHot(
            labels.map((r) => r.action),
            actions,
          );
        optimizer.minimize(
          () => tf.logSoftmax(xs.matMul(this.actor)).mul(target).sum(1).mean().neg(),
          false,
          [this.actor],
        );
      });
    optimizer.dispose();
    this.refresh();
  }
  update(samples) {
    const { advantages, returns } = computeGAE(samples, 0, 1, 1);
    const mean = advantages.reduce((a, b) => a + b, 0) / advantages.length;
    const sd = Math.sqrt(advantages.reduce((a, b) => a + (b - mean) ** 2, 0) / advantages.length + 1e-8);
    let loss;
    tf.tidy(() => {
      const xs = tf.tensor2d(samples.map((r) => r.obs)),
        picked = tf.oneHot(
          samples.map((r) => r.action),
          actions,
        );
      const old = tf.tensor1d(samples.map((r) => r.logProb)),
        adv = tf.tensor1d(advantages.map((x) => (x - mean) / sd)),
        ret = tf.tensor1d(returns);
      for (let epoch = 0; epoch < 5; epoch++)
        tf.tidy(() => {
          const value = this.optimizer.minimize(
            () => {
              const logs = tf.logSoftmax(xs.matMul(this.actor)),
                ratio = logs.mul(picked).sum(1).sub(old).exp();
              const surrogate = tf.minimum(ratio.mul(adv), ratio.clipByValue(0.8, 1.2).mul(adv)).mean();
              const entropy = logs.exp().mul(logs).sum(1).mean().neg();
              return xs
                .matMul(this.critic)
                .reshape([-1])
                .sub(ret)
                .square()
                .mean()
                .mul(0.5)
                .sub(surrogate)
                .sub(entropy.mul(0.015));
            },
            true,
            [this.actor, this.critic],
          );
          loss = value.dataSync()[0];
        });
    });
    if (!Number.isFinite(loss)) throw Error('First corner strategy loss is not a finite value');
    this.refresh();
    return loss;
  }
  save() {
    return {
      format: this.weights.length === 12 ? 'kart-first-right-bend-v1' : 'kart-two-right-bends-v2',
      actor: this.weights,
      critic: this.critic.arraySync(),
    };
  }
  dispose() {
    this.actor.dispose();
    this.critic.dispose();
    this.optimizer.dispose();
  }
}
