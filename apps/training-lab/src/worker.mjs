import { parentPort, workerData } from 'node:worker_threads';
import path from 'node:path';
import { appendFileSync } from 'node:fs';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { initializeExceed } from './exceed-imitation.mjs';
import { driftPractice } from './drift-practice.mjs';
import { createRecordedEnvironment } from './recording.mjs';
import { Policy, decisionObservation, assertCompatible, summarizeEvaluation } from './policy.mjs';
import { atomicJson, readJson, taskDir } from './storage.mjs';

import { referenceAverage, restoreReferenceHistory } from './reference-evaluation.mjs';

let command = null;
parentPort.on('message', msg => { if (['pause', 'stop'].includes(msg.type)) command = msg.type; });
const send = data => parentPort.postMessage(data);
const { task, checkpointFile } = workerData;
const dir = taskDir(task.id), c = task.config;
let policy;
try {
  const env = await createRecordedEnvironment(c);
  const checkpoint = checkpointFile ? readJson(checkpointFile) : null;
  if (checkpoint) assertCompatible(checkpoint, env.signature);
  policy = new Policy(c, checkpoint?.policy);
  await policy.restoreOptimizer(checkpoint?.policy);
  // Resuming the same task keeps counters. A child task starts its own budget.
  const progress = checkpoint?.taskId === task.id ? checkpoint.progress : task;
  if (progress !== task) restoreReferenceHistory(progress, c, dir);
  let steps = progress.steps || 0, iteration = progress.iteration || 0, episodes = progress.episodes || 0;
  let bestMs = progress.bestMs ?? null, history = progress.history || [], evaluation = progress.evaluation || null;
  let trainedMs = progress.trainedMs || 0, lastTick = Date.now(), lastEmit = 0;
  let observation = env.reset();
  let practice = steps === 0 ? driftPractice(c, env.signature) : null;
  let firstDecision = progress.firstDecision ?? task.firstDecision;
  let lastResult = progress.lastResult || null;
  let exceedImitation = progress.exceedImitation ?? checkpoint?.progress?.exceedImitation;
  const stats = () => ({ steps, iteration, episodes, bestMs, history, evaluation, trainedMs, lastResult,
    ...(firstDecision && { firstDecision }), ...(exceedImitation && { exceedImitation }) });
  const recorded = (environment, phase) => ({ ...environment.replay(), run: {
    phase, checkpoint: 'latest', trainingSteps: steps, iteration, recordedAt: new Date().toISOString() } });
  const elapsedTick = () => { const now = Date.now(); trainedMs += now - lastTick; lastTick = now; };
  async function save(kind = 'latest') {
    elapsedTick();
    atomicJson(path.join(dir, `${kind}.json`), { format: 'kart-ai-checkpoint-v1',
      taskId: task.id, savedAt: new Date().toISOString(), signature: env.signature, config: c,
      progress: stats(), policy: await policy.serialize() });
  }
  async function emit(status = 'running', message = 'Collecting driving experience') {
    elapsedTick(); send({ type: 'progress', patch: { ...stats(), status, message,
      stepsPerSecond: steps / Math.max(trainedMs / 1000, 1), signature: env.signature },
      live: { ...env.replay(false), frames: env.frames.slice(-300), route: undefined } });
    lastEmit = Date.now(); await yieldLoop();
  }
  if (c.exceedFadeSteps && !checkpoint) {
    await emit('running', 'Collecting release samples from demonstration segments, training EX action output');
    exceedImitation = await initializeExceed(policy, c);
    await save();
  }
  await emit();
  while (steps < c.totalSteps && !command) {
    const rollout = [];
    while (rollout.length < c.rolloutSteps && steps < c.totalSteps && !command) {
      const { decision, transition, entropy, observation: input } = env.drive(policy, observation, false, steps, iteration);
      if (steps === 0) firstDecision = { source: 'recorded', guidance: c.guidance, decision: env.replay(false).decisions[0] };
      rollout.push({ observation: input, ...decision, entropy, reward: transition.reward, done: transition.done,
        truncated: transition.truncated, terminalValue: transition.truncated ? policy.predictInput(decisionObservation(transition.observation, c, steps + 1, false), true).value : 0 });
      observation = transition.observation; steps++;
      if (transition.done) {
        episodes++; lastResult = transition.result;
        appendFileSync(path.join(dir, 'episodes.jsonl'), JSON.stringify({ at: new Date().toISOString(), kind: 'train', trainingSteps: steps, ...lastResult }) + '\n');
        const finished = recorded(env, 'training');
        practice?.add(finished);
        atomicJson(path.join(dir, 'latest-replay.json'), finished);
        observation = env.reset((policy.rng.next() - 0.5) * 0.8);
      }
      if (Date.now() - lastEmit > 800) await emit();
      else if (steps % 16 === 0) await yieldLoop();
    }
    if (rollout.length) {
      let firstDriftPractice;
      if (practice) {
        if (env.steps) practice.add(env.replay());
        firstDriftPractice = practice.result();
        practice = null;
      }
      const metrics = policy.update(rollout, policy.predictInput(decisionObservation(observation, c, steps, false), true).value); iteration++;
      history.push({ iteration, steps, ...metrics, ...(firstDriftPractice && { firstDriftPractice }),
        policyEntropy: rollout.reduce((s, r) => s + r.entropy, 0) / rollout.length,
        meanValue: rollout.reduce((s, r) => s + r.value, 0) / rollout.length, reward: rollout.reduce((s, r) => s + r.reward, 0) / rollout.length,
        bestMs, completionRate: evaluation?.completionRate ?? null, medianMs: evaluation?.medianMs ?? null });
      if (history.length > 2000) history = history.filter((_, i) => i % 2 === 0 || i > history.length - 500);
      await save(); await emit('running', 'PPO parameters updated, checkpoint saved');
    }
    if (!command && (iteration % c.evaluationEvery === 0 || steps >= c.totalSteps)) {
      const results = [], evalEnv = await createRecordedEnvironment(c);
      let fastestReplay = null;
      await emit('evaluating', `Evaluating entire race: Total ${c.evaluationEpisodes} races`);
      for (let n = 0; n < c.evaluationEpisodes && !command; n++) {
        const offset = c.evaluationEpisodes === 1 ? 0 : (n / (c.evaluationEpisodes - 1) - 0.5) * 0.8;
        let obs = evalEnv.reset(offset);
        while (!evalEnv.done && !command) {
          obs = evalEnv.drive(policy, obs, true, steps, iteration).transition.observation;
          if (evalEnv.steps % 32 === 0) await yieldLoop();
          if (Date.now() - lastEmit > 1000) {
            elapsedTick(); send({ type: 'progress', patch: { ...stats(), status: 'evaluating', message: `Full race evaluation ${n + 1}/${c.evaluationEpisodes}` },
              live: { ...evalEnv.replay(false), route: undefined, frames: evalEnv.frames.slice(-300) } }); lastEmit = Date.now();
          }
        }
        if (command) break;
        const result = evalEnv.result();
        if (c.exceedFadeSteps) {
          result.startOffset = offset;
          result.exceedReleases = evalEnv.exceedReleases;
        }
        results.push(result);
        const evaluationReplay = recorded(evalEnv, 'evaluation');
        if (result.completed && (!fastestReplay || result.timeMs < fastestReplay.result.timeMs)) fastestReplay = evaluationReplay;
        atomicJson(path.join(dir, 'latest-replay.json'), evaluationReplay);
        appendFileSync(path.join(dir, 'episodes.jsonl'), JSON.stringify({ at: new Date().toISOString(), kind: 'evaluation', trainingSteps: steps, index: n, ...result }) + '\n');
      }
      // Interrupted evaluation never updates the leaderboard from a partial batch.
      if (!command && results.length === c.evaluationEpisodes) {
        evaluation = { ...summarizeEvaluation(results), atSteps: steps, episodes: results, startOffsets: 'Fixed -0.4m to +0.4m; deterministic policy' };
        const improved = fastestReplay && (bestMs === null || fastestReplay.result.timeMs < bestMs);
        if (improved) bestMs = fastestReplay.result.timeMs;
        Object.assign(history.at(-1), { bestMs, completionRate: evaluation.completionRate,
          medianMs: evaluation.medianMs, evalBestMs: evaluation.bestMs,
          ...(c.referenceId && referenceAverage(results)) });
        if (improved) {
          fastestReplay.run.checkpoint = 'best';
          atomicJson(path.join(dir, 'best-replay.json'), fastestReplay); await save('best');
        }
        await save(); await emit();
      }
    }
  }
  atomicJson(path.join(dir, 'live-replay.json'), recorded(env, 'training'));
  await save();
  const status = command === 'pause' ? 'paused' : command === 'stop' ? 'stopped' : 'completed';
  send({ type: 'done', patch: { ...stats(), status, message: status === 'completed' ? 'Training budget completed' : 'Checkpoint saved, can continue training' } });
} catch (e) {
  send({ type: 'error', message: e.message });
} finally {
  policy?.dispose(); parentPort.close();
}
