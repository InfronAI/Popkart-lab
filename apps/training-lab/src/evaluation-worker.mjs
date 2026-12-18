import { parentPort, workerData } from 'node:worker_threads';
import path from 'node:path';
import { setImmediate as yieldLoop, setTimeout as delay } from 'node:timers/promises';
import { createRecordedEnvironment } from './recording.mjs';
import { Policy, assertCompatible } from './policy.mjs';
import { atomicJson, readJson, taskDir } from './storage.mjs';

const { task, checkpointFile } = workerData;
const dir = taskDir(task.id), request = task.pendingEvaluation;
let command = null, policy;
parentPort.on('message', msg => { if (['pause', 'stop'].includes(msg.type)) command = msg.type; });
try {
  const checkpoint = readJson(checkpointFile), env = await createRecordedEnvironment(task.config);
  assertCompatible(checkpoint, env.signature);
  policy = new Policy(task.config, checkpoint.policy);
  let obs = env.reset(), lastEmit = 0;
  const started = performance.now();
  while (!env.done && !command) {
    obs = env.drive(policy, obs, true, checkpoint.progress.steps, checkpoint.progress.iteration).transition.observation;
    if (request.realtime) await delay(Math.max(0, started + env.elapsed - performance.now()));
    if (env.steps % 32 === 0) await yieldLoop();
    if (Date.now() - lastEmit > (request.realtime ? 160 : 800)) {
      parentPort.postMessage({ type: 'progress', patch: { status: 'evaluating', message: 'Model trial run, recording full inputs' },
        live: { ...env.replay(false), route: undefined, frames: env.frames.slice(-300) } });
      lastEmit = Date.now();
    }
  }
  const recordedAt = new Date().toISOString();
  const replay = { ...env.replay(), run: { phase: 'model-run', checkpoint: request.checkpoint,
    trainingSteps: checkpoint.progress.steps, iteration: checkpoint.progress.iteration, recordedAt } };
  atomicJson(path.join(dir, command ? 'live-replay.json' : 'latest-replay.json'), replay);
  parentPort.postMessage({ type: 'done', patch: { pendingEvaluation: null,
    status: command === 'pause' ? 'paused' : command === 'stop' ? 'stopped' : request.returnStatus,
    message: command ? 'Trial run interrupted, current trajectory saved' : 'Model trial run complete, view results and full input record',
    ...(!command ? { lastRun: { ...replay.run, result: replay.result } } : {}) } });
} catch (e) {
  parentPort.postMessage({ type: 'error', message: e.message });
} finally { policy?.dispose(); parentPort.close(); }
