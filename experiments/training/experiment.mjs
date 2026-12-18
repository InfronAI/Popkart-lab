import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import path from 'node:path';
import { request, waitForTask } from '../shared/lab-client.mjs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../../', import.meta.url));
const lab = path.join(root, 'apps/training-lab');
const config = { trackId: 'village_R01', vehicleId: 373, laps: 2, seed: 42,
  totalSteps: 8192, rolloutSteps: 1024, evaluationEpisodes: 3 };
const { values } = parseArgs({ options: { 'from-imitation': { type: 'string' }, 'learning-rate': { type: 'string' } } });
const sourcePath = values['from-imitation'];
if (values['learning-rate'] !== undefined) {
  assert.ok(sourcePath, '--learning-rate for --from-imitation fine-tuning experiments');
  config.learningRate = Number(values['learning-rate']);
  assert.ok(config.learningRate >= 0.000001 && config.learningRate <= 0.01, 'Learning rate must be between 0.000001 and 0.01');
}

async function waitForBudget(id, steps) {
  const task = await waitForTask(id, value => value.status === 'completed');
  assert.equal(task.steps, steps);
  return task;
}

async function saveJson(file, data) {
  await writeFile(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
}

const state = await (await request('state')).json();
assert.equal(state.online, false, 'Local training stand required');
assert.equal(state.capacity, 1, 'Please start the training platform with KART_AI_WORKERS=1');
assert.ok(state.resources.tracks.find(t => t.id === config.trackId)?.available, 'Village Highway resources not ready');
const results = path.join(root, 'results');
await mkdir(results, { recursive: true });
const output = await mkdtemp(path.join(results, sourcePath ? 'finetune-' : 'highway-'));
console.log(`Experiment directory ${output}`);

async function run(name, guidance, parentId) {
  const dir = path.join(output, name);
  await mkdir(dir);
  const task = await (await request('tasks', { parentId, name: parentId ? `Village Highway · Imitation After PPO · Learning Rate ${config.learningRate ?? state.defaults.learningRate}` :
    `Village Highway · Guidance ${guidance} · 8192 Steps`, config: { ...config, guidance } })).json();
  await saveJson(path.join(dir, 'task-id.json'), { id: task.id });
  const route = `tasks/${task.id}`;
  const completed = await waitForBudget(task.id, config.totalSteps);
  const model = await (await request(route + '/model?kind=latest')).json();
  assert.equal(model.progress.steps, config.totalSteps);
  const modelFile = path.join(dir, 'model.json');
  await saveJson(modelFile, model);

  const evalDir = path.join(dir, 'evaluation');
  execFileSync(process.execPath, ['--import', './src/bootstrap.mjs', 'scripts/evaluate.mjs',
    '--model', modelFile, '--episodes', String(config.evaluationEpisodes), '--output', evalDir],
  { cwd: lab, stdio: 'inherit' });
  const report = JSON.parse(await readFile(path.join(evalDir, 'report.json'), 'utf8'));
  assert.deepEqual(report.episodes, completed.evaluation.episodes, 'Independent evaluation should reproduce last round results');

  // The lab's latest replay is the last start offset of the final evaluation batch.
  const replay = await (await request(route + '/replay')).json();
  const last = JSON.parse(await readFile(path.join(evalDir, `replay-${report.count}.json`), 'utf8'));
  assert.deepEqual(replay.controls, last.controls);
  assert.deepEqual(replay.poses, last.poses);
  const ksv = await request(`${route}/ksv?version=${replay.artifactId}`);
  await writeFile(path.join(evalDir, `replay-${report.count}.ksv`), Buffer.from(await ksv.arrayBuffer()));
  const summary = { id: task.id, guidance, steps: completed.steps, trainedMs: completed.trainedMs,
    stepsPerSecond: completed.steps * 1000 / completed.trainedMs, completed: report.completed,
    count: report.count, medianMs: report.medianMs, bestMs: report.bestMs,
    meanCollisions: report.collisions, maxProgress: report.maxProgress };
  await saveJson(path.join(dir, 'summary.json'), summary);
  return summary;
}

async function runBaseline() {
  const guided = await run('guided', 3);
  const unguided = await run('unguided', 0);
  // Keep the original 8192-step weights and evidence on disk while the same task advances.
  const route = `tasks/${guided.id}`;
  await request(route + '/control', { action: 'resume', extraSteps: config.rolloutSteps });
  const resumed = await waitForBudget(guided.id, config.totalSteps + config.rolloutSteps);
  const before = JSON.parse(await readFile(path.join(output, 'guided/model.json'), 'utf8'));
  const after = await (await request(route + '/model')).json();
  assert.equal(after.taskId, before.taskId);
  assert.equal(after.progress.steps, resumed.steps);
  assert.equal(after.progress.iteration, before.progress.iteration + 1);
  assert.deepEqual(after.progress.history.slice(0, -1), before.progress.history);
  assert.notDeepEqual(after.policy.weights, before.policy.weights);
  const adamSteps = policy => policy.optimizer.find(slot => slot.name === 'iter').values[0];
  assert.ok(adamSteps(after.policy) > adamSteps(before.policy));
  await saveJson(path.join(output, 'guided/resumed-model.json'), after);
  return { guided, unguided, resume: { taskId: guided.id, steps: resumed.steps,
    iterations: [before.progress.iteration, after.progress.iteration],
    adamSteps: [adamSteps(before.policy), adamSteps(after.policy)] } };
}

async function finetune() {
  const bytes = await readFile(sourcePath);
  const checkpoint = JSON.parse(bytes);
  for (const key of ['trackId', 'vehicleId', 'laps', 'seed']) {
    assert.equal(checkpoint.config[key], config[key], `Model’s ${key} Inconsistent with baseline experiment`);
  }
  assert.equal(checkpoint.config.guidance, 0);
  const parent = await (await request('models/import', { name: 'Village Highway · Imitation Learning · Zero Guidance', checkpoint })).json();
  await saveJson(path.join(output, 'source.json'), { taskId: parent.id, path: path.resolve(sourcePath),
    sha256: createHash('sha256').update(bytes).digest('hex') });
  await request(`tasks/${parent.id}/evaluate`, { kind: 'latest' });
  const evaluated = await waitForTask(parent.id, t => t.status === 'paused' && t.lastRun);
  const trained = await run('ppo', 0, parent.id);
  return { sourceTaskId: parent.id, sourceCenterStart: evaluated.lastRun.result, ppo: trained };
}

const outcome = sourcePath ? await finetune() : await runBaseline();
const summary = { revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: lab, encoding: 'utf8' }).trim(),
  platform: `${process.platform}/${process.arch}`, cpu: cpus()[0].model, node: process.version,
  config, ...outcome };
await saveJson(path.join(output, 'summary.json'), summary);
console.log(JSON.stringify(summary, null, 2), output);
