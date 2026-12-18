// Run with node --import ./apps/training-lab/src/bootstrap.mjs inspect-first-drift.mjs TASK [--save]
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRecordedEnvironment } from '../../apps/training-lab/src/recording.mjs';
import { Policy } from '../../apps/training-lab/src/policy.mjs';
import { driftPractice } from '../../apps/training-lab/src/drift-practice.mjs';
import { atomicJson, readJson, taskDir } from '../../apps/training-lab/src/storage.mjs';

const [id, save] = process.argv.slice(2);
assert.ok(id && (!save || save === '--save'), 'Usage: inspect-first-drift.mjs task_id [--save]');
const directory = taskDir(id), task = readJson(path.join(directory, 'task.json'));
const c = task.config, first = task.history.find(row => row.iteration === 1);
assert.ok(first?.samples > 0 && first.samples === first.steps && task.initialPolicy === 'seeded' && !task.parentId,
  'Recalculation requires tasks starting from seed, preserving first parameter update data');
const env = await createRecordedEnvironment(c);
assert.deepEqual(env.signature, task.signature);
const practice = driftPractice(c, env.signature);
assert.ok(practice, 'Selected demonstration has no matching frame-by-frame keypress data');
const policy = new Policy(c), rollout = [];
try {
  let obs = env.reset();
  for (let i = 0; i < first.steps; i++) {
    const { decision, transition, entropy } = env.drive(policy, obs, false, i, 0);
    rollout.push({ observation: obs, ...decision, entropy, reward: transition.reward, done: transition.done,
      truncated: transition.truncated, terminalValue: transition.truncated ? policy.predict(transition.observation, true).value : 0 });
    obs = transition.observation;
    if (transition.done) {
      practice.add(env.replay());
      obs = env.reset((policy.rng.next() - 0.5) * 0.8);
    }
  }
  if (env.steps) practice.add(env.replay());
  const metrics = policy.update(rollout, policy.predict(obs, true).value);
  const mean = key => rollout.reduce((sum, row) => sum + row[key], 0) / rollout.length;
  const checks = { loss: metrics.loss, reward: mean('reward'), policyEntropy: mean('entropy'), meanValue: mean('value') };
  for (const [key, value] of Object.entries(checks)) assert.equal(value, first[key], key);
  const reading = practice.result();
  assert.equal(reading.steps, first.steps);
  const report = { taskId: id, referenceHash: env.signature.referenceHash, seed: c.seed, checks,
    firstDriftPractice: { ...reading, source: 'verified-seed' } };
  if (save) atomicJson(path.join(directory, 'verified-first-drift.json'), report);
  console.log(JSON.stringify(report, null, 2));
} finally { policy.dispose(); }
