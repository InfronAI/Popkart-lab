import { resultsDirectory } from '../shared/workspace.mjs';
import '../../apps/training-lab/src/bootstrap.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { validateConfig } from '../../apps/training-lab/src/config.mjs';
import { policyNames } from '../../apps/training-lab/public/controls.js';
import { ACTIONS, KartEnvironment, guideAction } from '../../apps/training-lab/src/simulator.mjs';
import { Policy, assertCompatible, summarizeEvaluation } from '../../apps/training-lab/src/policy.mjs';
import { countBoostActivations, teacherFromCalibration } from '../shared/cornering.mjs';

const { values, positionals: files } = parseArgs({ allowPositionals: true,
  options: { ablate: { type: 'boolean' }, offsets: { type: 'string' }, teacher: { type: 'string' }, output: { type: 'string' } } });
if (!files.length || (values.ablate && files.length !== 1)) throw Error('Usage: node bin/lab.mjs benchmark <Model.json> [...] or node bin/lab.mjs benchmark --ablate <A Model.json>');
const offsets = values.offsets === undefined ? [-1.2, -0.95, -0.7, -0.55, 0.55, 0.7, 0.95, 1.2] :
  values.offsets.split(',').map(s => s.trim() === '' ? NaN : Number(s));
if (!offsets.every(Number.isFinite) || new Set(offsets).size !== offsets.length) throw Error('Start offsets must be comma-separated finite numbers, mutually exclusive');
const models = await Promise.all(files.map(async file => {
  const bytes = await readFile(file);
  return { file: path.resolve(file), sha256: createHash('sha256').update(bytes).digest('hex'),
    checkpoint: JSON.parse(bytes) };
}));
const config = validateConfig(models[0].checkpoint.config);
const env = await KartEnvironment.create(config);
const boosts = countBoostActivations(env.vehicle);
for (const { checkpoint } of models) {
  assertCompatible(checkpoint, env.signature);
  const other = validateConfig(checkpoint.config);
  for (const key of ['trackId', 'vehicleId', 'laps', 'seed', 'referenceId', 'referencePlayer',
    'maxEpisodeSeconds', 'collisionPenalty', 'progressReward', 'imitationWeight']) {
    assert.equal(other[key], config[key], `Model’s ${key} Inconsistent`);
  }
}

function evaluate(name, actionFor) {
  const episodes = offsets.map(startOffset => {
    let observation = env.reset(startOffset);
    const actionCounts = Array(ACTIONS.length).fill(0);
    let teacherMatches = 0, activeDriftSteps = 0;
    const boostStartsMs = [], collisionEvents = [];
    while (!env.done) {
      const action = actionFor(observation);
      actionCounts[action]++;
      if (action === guideAction(observation)) teacherMatches++;
      const before = boosts(), startMs = env.elapsed;
      const beforeHits = env.vehicle.runtime.resultCrashCount;
      observation = env.step(action).observation;
      if (boosts() > before) boostStartsMs.push(startMs);
      if (observation[5]) activeDriftSteps++;
      const count = env.vehicle.runtime.resultCrashCount - beforeHits;
      if (count) {
        const { x, z } = env.vehicle.body.position;
        collisionEvents.push({ timeMs: env.elapsed, lap: env.world.getRouteState(env.vehicle).lap, x, z, count });
      }
    }
    return { startOffset, ...env.result(), actionCounts, teacherMatches, activeDriftSteps,
      boostActivations: boostStartsMs.length, boostStartsMs, collisionEvents };
  });
  const summary = summarizeEvaluation(episodes);
  const decisions = episodes.reduce((sum, e) => sum + e.steps, 0);
  const actions = policyNames.map((name, i) => ({ name,
    count: episodes.reduce((sum, e) => sum + e.actionCounts[i], 0) }));
  const brakes = actions.reduce((sum, a, i) => sum + (ACTIONS[i].reverse ? a.count : 0), 0);
  const agreement = episodes.reduce((sum, e) => sum + e.teacherMatches, 0) / decisions;
  console.log(`${name}: ${summary.completed}/${episodes.length} Finish, Median Time ${summary.medianMs ?? '—'} ms, Average Collision ${summary.collisions}`);
  return { ...summary, decisions, actions, brakeFraction: brakes / decisions, teacherAgreement: agreement,
    boostActivations: episodes.reduce((sum, e) => sum + e.boostActivations, 0),
    activeDriftSteps: episodes.reduce((sum, e) => sum + e.activeDriftSteps, 0), episodes };
}

// Only the initial lateral position changes. Every controller sees identical race rules.
const controllers = [{ name: 'Track Rule Controller', ...evaluate('Track Rule Controller', guideAction) }];
if (values.teacher) {
  const bytes = await readFile(values.teacher);
  const calibration = JSON.parse(bytes);
  const action = teacherFromCalibration(calibration, env.signature);
  const name = calibration.format === 'kart-clearance-calibration-v1' ? 'Wall Distance Braking Demo' : 'Drift Demo';
  controllers.push({ name, calibrationFile: path.resolve(values.teacher),
    calibrationSHA256: createHash('sha256').update(bytes).digest('hex'), ...evaluate(name, action) });
}
for (const { file, sha256, checkpoint } of models) {
  const policy = new Policy(validateConfig(checkpoint.config), checkpoint.policy);
  try {
    for (const variant of values.ablate ? ['full', 'no-boost', 'no-drift', 'neither'] : ['full']) {
      const actionMap = ACTIONS.map((a, id) => {
        const suppress = (a.drift && ['no-drift', 'neither'].includes(variant)) ||
          (a.boost && ['no-boost', 'neither'].includes(variant));
        // Hold throttle and steering constant for the suppressed command.
        return suppress ? ACTIONS.findIndex(b => b.forward && b.steer === a.steer && !b.boost && !b.drift) : id;
      });
      assert.ok(actionMap.every(id => id >= 0));
      controllers.push({ file, sha256, variant, guidance: policy.config.guidance,
        ...evaluate(path.relative(process.cwd(), file) + ' ' + variant, obs => actionMap[policy.predict(obs, true).action]) });
    }
  } finally {
    policy.dispose();
  }
}
const resultsDir = resultsDirectory;
await mkdir(values.output ? path.dirname(path.resolve(values.output)) : resultsDir, { recursive: true });
const dir = values.output ? path.resolve(values.output) : await mkdtemp(path.join(resultsDir, 'benchmark-'));
if (values.output) await mkdir(dir);
await writeFile(path.join(dir, 'report.json'), JSON.stringify({
  createdAt: new Date().toISOString(), offsets, signature: env.signature,
  maxEpisodeSeconds: config.maxEpisodeSeconds, controllers,
}, null, 2) + '\n');
console.log('Control Evaluation', dir);
