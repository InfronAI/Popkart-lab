import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { KartEnvironment } from '../../../apps/training-lab/src/simulator.mjs';
import { Policy, assertCompatible } from '../../../apps/training-lab/src/policy.mjs';
import { getReplay, replayDir } from '../../../apps/training-lab/src/replays.mjs';
import { atomicJson, readJson, taskDir } from '../../../apps/training-lab/src/storage.mjs';
import { request } from '../../shared/lab-client.mjs';
import { runUnderLock } from '../../shared/process-lock.mjs';
import { corners } from '../core/highway-driving.mjs';
import { median } from '../core/scoring.mjs';

const [rootId, mode = 'once', output = 'results/ksv-village-r01-7'] = process.argv.slice(2);
assert.ok(rootId && ['once', 'continuous'].includes(mode), 'Usage: evolve-ksv-policy root_task_id [once|continuous] [results_dir]');
const dir = path.resolve(output);
runUnderLock(dir, 'policy.lock', 'KART_KSV_POLICY_LOCK');
const root = readJson(path.join(taskDir(rootId), 'task.json'));
const demo = getReplay(root.config.referenceId);
const player = demo.players[root.config.referencePlayer];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
assert.equal(sha(readFileSync(path.join(replayDir(demo.id), 'original.ksv'))), demo.hash);
assert.equal(root.config.trackId, 'village_R01');
assert.equal(demo.trackId, root.config.trackId);
assert.equal(root.config.vehicleId, player.kart);
assert.equal(root.config.laps, 2);
assert.equal(root.initialPolicy, 'seeded', 'Root task must be initialized from this demonstration');
assert.ok(root.config.imitationWeight > 0 && root.config.exceedFadeSteps > 0);
const reference = demo.hash + ':' + player.index;
function best(id) {
  const model = readJson(path.join(taskDir(id), 'best.json'));
  assert.equal(model.taskId, id);
  assert.equal(model.signature.referenceHash, reference);
  assert.deepEqual(model.signature, root.signature);
  return model;
}
const file = path.join(dir, 'state.json');
const initial = best(rootId);
const modelHash = model => sha(JSON.stringify([model.config, model.policy]));
const state = readJson(file, { rootId, reference, champion: rootId, championHash: modelHash(initial), round: 1, pending: null });
assert.equal(state.rootId, rootId);
assert.equal(state.reference, reference);
atomicJson(file, state);

async function evaluate(model, starts) {
  const env = await KartEnvironment.create(model.config);
  assertCompatible(model, env.signature);
  const policy = new Policy(model.config, model.policy);
  try {
    return starts.map(offset => {
      let observation = env.reset(offset);
      const segments = [];
      while (!env.done) {
        const distance = Math.max(0, env.previousDistance);
        const lap = Math.min(1, Math.floor(distance / env.track.length));
        const station = distance - lap * env.track.length;
        const index = corners.findLastIndex(c => c.start <= station);
        const key = lap * corners.length + index;
        if (!segments.length || key > segments.at(-1).key) segments.push({ key, lap: lap + 1,
          corner: corners[index].name, atMs: env.elapsed, collisions: env.vehicle.runtime.resultCrashCount });
        observation = env.step(policy.predict(observation, true).action).observation;
      }
      const { timeMs, completed, collisions, referenceErrorMeters, referenceSamples } = env.result();
      assert.ok(referenceSamples > 0);
      return { offset, timeMs, completed, collisions, referenceErrorMeters, referenceSamples, segments };
    });
  } finally { policy.dispose(); }
}

function compare(parent, child) {
  const saved = median(parent.map((r, i) => r.timeMs - child[i].timeMs));
  const hits = rows => rows.reduce((n, row) => n + row.collisions, 0);
  const worst = rows => Math.max(...rows.map(r => r.timeMs));
  const passed = child.every(r => r.completed) && saved >= 0 && hits(child) <= hits(parent) &&
    worst(child) <= worst(parent) && (saved > 0 || hits(child) < hits(parent) || worst(child) < worst(parent));
  return { passed, savedMs: saved, parentHits: hits(parent), childHits: hits(child), parentWorstMs: worst(parent),
    childWorstMs: worst(child), parent, child };
}

async function generation() {
  const parent = best(state.champion);
  assert.equal(modelHash(parent), state.championHash, 'Parent model checkpoint changed');
  const name = demo.filename + ' · ' + player.name + ' · Continue Training ' + state.round;
  // Recover a task created by the server just before the controller was interrupted.
  if (!state.pending) {
    const { tasks } = await (await request('state')).json();
    const training = [
      [0.00008, 0.24, 4, 3], [0.00003, 0.20, 6, 2.8], [0.0001, 0.28, 6, 3.25],
      [0.00005, 0.15, 3, 2.6], [0.00012, 0.32, 8, 3.5],
    ];
    const [learningRate, imitationWeight, collisionPenalty, guidance] = training[(state.round - 1) % training.length];
    const config = { ...root.config, totalSteps: 16384, evaluationEvery: 4, exceedFadeSteps: 4096,
      seed: (root.config.seed + state.round) % 2147483647, learningRate, imitationWeight, collisionPenalty, guidance };
    const matches = tasks.filter(t => t.name === name && t.parentId === state.champion && t.parentCheckpoint === 'best' &&
      Object.entries(config).every(([key, value]) => t.config[key] === value));
    assert.ok(matches.length <= 1, 'Multiple matching continue training tasks found');
    const task = matches[0] ?? await (await request('tasks', { name, parentId: state.champion, parentCheckpoint: 'best', config })).json();
    state.pending = task.id;
    atomicJson(file, state);
  }
  let task;
  do {
    task = await (await request('tasks/' + state.pending)).json();
    if (['paused', 'failed', 'stopped'].includes(task.status)) throw Error(task.name + ' ' + task.status + ' ' + task.message);
    if (task.status !== 'completed') await delay(3000);
  } while (task.status !== 'completed');
  assert.equal(task.parentId, state.champion);
  assert.equal(task.parentCheckpoint, 'best');
  const fixed = [-0.4, -0.3, -0.2, -0.1, 0, 0.1, 0.2, 0.3, 0.4];
  const fresh = fixed.map((_, i) => {
    const fraction = parseInt(sha(task.id + '/' + i).slice(0, 8), 16) / 2 ** 32;
    return -0.4 + 0.8 * (i + fraction) / fixed.length;
  });
  const report = { round: state.round, reference, parent: state.champion, child: task.id, promoted: false };
  if (task.bestMs != null) {
    const child = best(task.id);
    report.childHash = modelHash(child);
    const starts = [...fixed, ...fresh];
    const a = await evaluate(parent, starts), b = await evaluate(child, starts);
    report.fixed = compare(a.slice(0, fixed.length), b.slice(0, fixed.length));
    report.fresh = compare(a.slice(fixed.length), b.slice(fixed.length));
    report.promoted = report.fixed.passed && report.fresh.passed;
  }
  atomicJson(path.join(dir, 'rounds', state.round + '.json'), report);
  if (report.promoted) {
    state.champion = task.id;
    state.championHash = report.childHash;
  }
  state.round++;
  state.pending = null;
  atomicJson(file, state);
  console.log(JSON.stringify({ round: report.round, child: task.id, promoted: report.promoted, champion: state.champion }));
}
for (;;) {
  try {
    await generation();
    if (mode === 'once') break;
  } catch (error) {
    // Reconcile the task by name and parent before retrying an interrupted POST.
    const network = ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'UND_ERR_SOCKET'].includes(error.cause?.code);
    if (!network && error.name !== 'TimeoutError') throw error;
    console.error('Training station connection interrupted, will re-read current round later', error.message);
    await delay(5000);
  }
}
