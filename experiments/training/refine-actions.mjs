import { resultsDirectory } from '../shared/workspace.mjs';
import '../../apps/training-lab/src/bootstrap.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import { validateConfig } from '../../apps/training-lab/src/config.mjs';
import { ACTIONS, KartEnvironment } from '../../apps/training-lab/src/simulator.mjs';
import { Policy, Random, assertCompatible, summarizeEvaluation } from '../../apps/training-lab/src/policy.mjs';
import { atomicJson } from '../../apps/training-lab/src/storage.mjs';
import { countBoostActivations } from '../shared/cornering.mjs';
import { evaluateModel } from '../evaluation/evaluate-model.mjs';

const [source] = process.argv.slice(2);
if (!source || process.argv.length !== 3) throw Error('Usage: node bin/lab.mjs refine-actions <Zero Guidance Model.json>');
const bytes = await readFile(source);
const sourceHash = createHash('sha256').update(bytes).digest('hex');
const parent = JSON.parse(bytes);
const config = validateConfig(parent.config);
assert.equal(config.guidance, 0);
const env = await KartEnvironment.create(config);
assertCompatible(parent, env.signature);
const boosts = countBoostActivations(env.vehicle);
const seed = 2301, rng = new Random(seed);
const trainingOffsets = [-0.8, 0.8, -0.15, 0.15], validationOffsets = [-0.3, 0.3];
const draw = (min, max) => Number((min + rng.next() * (max - min)).toFixed(3));

function adjustedPolicy(parameters) {
  const policy = structuredClone(parent.policy);
  delete policy.optimizer;
  const bias = policy.weights[5];
  assert.deepEqual(bias.shape, [ACTIONS.length]);
  for (const [i, action] of ACTIONS.entries()) {
    bias.values[i] += (action.reverse || 0) * parameters.brake +
      Math.abs(action.steer) * parameters.turn + action.steer * parameters.asymmetry;
  }
  return policy;
}

function race(parameters, offsets) {
  const policy = new Policy(config, adjustedPolicy(parameters));
  try {
    return offsets.map(startOffset => {
      let obs = env.reset(startOffset);
      while (!env.done) obs = env.step(policy.predict(obs, true).action).observation;
      return { ...env.result(), startOffset };
    });
  } finally {
    policy.dispose();
  }
}

function cost(results) {
  const s = summarizeEvaluation(results);
  return s.completed === results.length ? s.medianMs + 2200 * s.collisions : Infinity;
}

const parameters = [{ brake: 0, turn: 0, asymmetry: 0 }, ...Array.from({ length: 42 }, () => ({
  brake: draw(-2.2, 0.9), turn: draw(-1.6, 1.6), asymmetry: draw(-0.5, 0.5),
}))];
const candidates = parameters.map((p, id) => ({ id, parameters: p, training: race(p, trainingOffsets.slice(0, 1)) }));
const baseline = candidates[0];
console.log(`Completed ${candidates.length} Initial screening of action bias groups, re-test at four starting points`);
const rankTraining = rows => [...rows].sort((a, b) => cost(a.training) - cost(b.training));
const shortlist = [baseline, ...rankTraining(candidates.slice(1)).slice(0, 7)];
for (const c of shortlist) c.training.push(...race(c.parameters, trainingOffsets.slice(1)));
const finalists = [baseline, ...rankTraining(shortlist.slice(1)).slice(0, 3)];
for (const c of finalists) c.validation = race(c.parameters, validationOffsets);
const reference = summarizeEvaluation(baseline.validation);
let winner = baseline;
for (const c of finalists.slice(1)) {
  const s = summarizeEvaluation(c.validation);
  if (s.completed === validationOffsets.length && s.collisions <= reference.collisions &&
      (reference.completed < validationOffsets.length || s.medianMs < reference.medianMs) &&
      cost(c.validation) < cost(winner.validation)) winner = c;
}

const root = resultsDirectory;
await mkdir(root, { recursive: true });
const dir = await mkdtemp(path.join(root, 'action-refinement-'));
const refinement = { sourceHash, seed, candidate: winner.id, parameters: winner.parameters };
atomicJson(path.join(dir, 'selection.json'), { refinement, trainingOffsets, validationOffsets, candidates });
atomicJson(path.join(dir, 'model.json'), { format: parent.format, config, signature: env.signature,
  savedAt: new Date().toISOString(), imitation: parent.imitation, refinement, policy: adjustedPolicy(winner.parameters) });
console.log('Selected Action Bias', dir, refinement, summarizeEvaluation(winner.validation));
await evaluateModel(dir, env, boosts);
