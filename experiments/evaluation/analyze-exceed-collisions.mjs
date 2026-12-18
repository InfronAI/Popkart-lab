// node --import ./apps/training-lab/src/bootstrap.mjs analyze-exceed-collisions.mjs TASK_ID
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { archiveReplay, brakingStudy } from './braking-study.mjs';
import { createRecordedEnvironment } from '../../apps/training-lab/src/recording.mjs';
import { KartEnvironment, EX_ACTIONS, guideAction } from '../../apps/training-lab/src/simulator.mjs';
import { Policy, assertCompatible, decisionObservation } from '../../apps/training-lab/src/policy.mjs';
import { atomicJson, readJson, taskDir } from '../../apps/training-lab/src/storage.mjs';
import { policyNames } from '../../apps/training-lab/public/controls.js';

const [id] = process.argv.slice(2), dir = taskDir(id), windowMs = 2048;
const bytes = readFileSync(path.join(dir, 'best.json')), ck = JSON.parse(bytes);
const config = ck.config, world = await KartEnvironment.create(config), policy = new Policy(config, ck.policy);
assertCompatible(ck, world.signature);
assert.ok(id === ck.taskId && config.exceedFadeSteps && ck.progress.evaluation?.atSteps === ck.progress.steps);
const saved = readJson(path.join(dir, 'best-replay.json'));
assert.equal(saved.run.trainingSteps, ck.progress.steps);
const sections = world.track.data.sections;
const trajectories = sections.map(s => [...s.frames, sections[s.outgoing[0].section].frames[0]].map(f => [f.position.x, f.position.z]));
const point = w => [w.vehicle.body.position.x, w.vehicle.body.position.z];
const episodes = [];
const round = n => Math.round(n * 1000) / 1000;

// Track each native collision-count increment at its 16 ms tick.
function capture(w) {
  const record = w.recordPose.bind(w);
  const hits = [], releases = [];
  let previous = w.vehicle.runtime.resultCrashCount, active = false;
  w.recordPose = () => {
    record();
    const total = w.vehicle.runtime.resultCrashCount, route = w.world.getRouteState(w.vehicle);
    const ex = Boolean(w.poses.at(-1)[8] & 32768);
    if (ex && !active) releases.push(w.elapsed);
    if (total > previous) hits.push({ time: w.elapsed, count: total - previous, lap: route.lap,
      section: route.section, lapPct: round(100 * (w.courseProgress() / w.track.length - route.lap + 1)),
      exActive: ex, point: point(w) });
    previous = total; active = ex;
  };
  return { hits, releases };
}

for (const assessed of ck.progress.evaluation.episodes) {
  const w = await createRecordedEnvironment(config), offset = assessed.startOffset;
  let obs = w.reset(offset);
  const { hits, releases } = capture(w), decisions = [], requests = [];
  while (!w.done) {
    const input = decisionObservation(obs, config, 0, true);
    const guide = guideAction(input), time = w.elapsed, section = w.world.getRouteState(w.vehicle).section;
    const { decision: { action }, transition } = w.drive(policy, obs, true, ck.progress.steps, ck.progress.iteration);
    assert.ok(input[31] === 0 && input[32] === -1 && guide < 12);
    const index = decisions.length;
    decisions.push(action);
    if (EX_ACTIONS[action].exceed) requests.push({ index, time, action, guide, energy: input[28], section });
    obs = transition.observation;
  }
  assert.equal(w.elapsed, assessed.timeMs); assert.equal(w.result().collisions, assessed.collisions);
  assert.equal(hits.reduce((s,h) => s + h.count, 0), assessed.collisions);
  assert.equal(releases.length, assessed.exceedReleases);
  assert.deepEqual(releases, requests.map(r => r.time + 16));
  if (offset === saved.controls.startOffset) {
    assert.equal(JSON.stringify(w.poses), JSON.stringify(saved.poses));
    assert.deepEqual(decisions, saved.decisions.map(d => d.action));
  }
  // Associate each hit with the latest effective release in the preceding window.
  for (const hit of hits) {
    const latest = requests.findLast(r => r.time + 16 <= hit.time);
    hit.releaseTime = latest && hit.time - latest.time <= windowMs ? latest.time : null;
    hit.action = decisions[Math.floor((hit.time - 1) / 64)];
  }
  const cases = [];
  for (const request of requests.filter(r => hits.some(h => h.releaseTime === r.time))) {
    const steer = EX_ACTIONS[request.guide].steer;
    const routeBase = EX_ACTIONS.findIndex(a => a.forward && a.steer === steer);
    assert.ok(routeBase >= 0 && routeBase < 3);
    const actions = [request.action, request.action - 12, routeBase + 12, routeBase];
    const outcomes = {};
    for (const first of new Set(actions)) {
      const fork = await KartEnvironment.create(config);
      fork.reset(offset);
      for (let i = 0; i < request.index; i++) fork.step(decisions[i]);
      assert.equal(fork.elapsed, request.time);
      assert.deepEqual(fork.poses, w.poses.slice(0, fork.poses.length));
      const start = fork.courseProgress(), trace = capture(fork), firstPose = fork.poses.length - 1;
      let next = first, maxError = fork.reference.current.deviation;
      while (!fork.done && fork.elapsed < request.time + windowMs) {
        const t = fork.step(next);
        maxError = Math.max(maxError, fork.reference.current.deviation);
        if (first === request.action) assert.deepEqual(fork.poses.at(-1), w.poses[fork.elapsed / 16]);
        if (!fork.done) next = policy.predict(t.observation, true).action;
      }
      outcomes[first] = { action: first, duration: fork.elapsed - request.time,
        distance: round(fork.courseProgress() - start), maxError: round(maxError),
        hits: trace.hits, releases: trace.releases,
        line: fork.poses.slice(firstPose).map(p => [round(p[1]), round(p[2])]) };
      if (first === request.action) assert.deepEqual(trace.hits.map(h => [h.time,h.count]),
        hits.filter(h => h.time > request.time && h.time <= fork.elapsed).map(h => [h.time,h.count]));
    }
    cases.push({ ...request, actions, outcomes });
  }
  const replay = w.replay();
  replay.run = { phase: 'exceed-collisions', trainingSteps: ck.progress.steps, iteration: ck.progress.iteration, offset,
    exceedImitation: ck.progress.exceedImitation, evaluation: ck.progress.evaluation, config };
  let total = 0;
  replay.countedImpacts = hits.map(h => ({ timeMs: h.time, total: total += h.count }));
  const trace = archiveReplay(dir,replay);
  episodes.push({ trace, offset, duration: w.elapsed, hits, releases: releases.length, cases });
}
// Test the directional intervention over whole races, including two additional starts.
async function runDirectionCheck(offset, correct) {
  const w = await KartEnvironment.create(config);
  let obs = w.reset(offset), changed = 0;
  const trace = capture(w);
  while (!w.done) {
    let { action } = policy.predict(obs, true);
    if (correct && EX_ACTIONS[action].exceed) {
      const guide = guideAction(decisionObservation(obs, config, 0, true));
      if (EX_ACTIONS[action].steer * EX_ACTIONS[guide].steer < 0) {
        action = action === 13 ? 14 : 13;
        changed++;
      }
    }
    obs = w.step(action).observation;
  }
  return { time: w.elapsed, completed: w.result().completed, collisions: w.result().collisions, releases: trace.releases.length, changed };
}
const steeringCheck = [];
for (const offset of [...new Set([...episodes.map(e => e.offset), -0.2, 0.2])].sort((a,b) => a-b)) {
  const episode = episodes.find(e => e.offset === offset);
  const original = episode ? { time: episode.duration, completed: ck.progress.evaluation.episodes.find(e => e.startOffset === offset).completed,
    collisions: episode.hits.reduce((n,h) => n + h.count, 0), releases: episode.releases, changed: 0 } : await runDirectionCheck(offset, false);
  const aligned = await runDirectionCheck(offset, true);
  if (!aligned.changed) assert.deepEqual(aligned, original);
  steeringCheck.push({ offset, additional: !episode, original, aligned });
}
const braking = await brakingStudy({ config, policy, episodes, dir, checkpoint:ck.progress, length: world.track.length });
policy.dispose();
const report = { version: 1, taskId: id, name: readJson(path.join(dir,'task.json')).name,
  steps: ck.progress.steps, seed: config.seed, learningRate: config.learningRate, checkpoint: createHash('sha256').update(bytes).digest('hex'),
  windowMs, bestOffset: saved.controls.startOffset, trajectories, names: policyNames, episodes, steeringCheck, braking };
atomicJson(path.join(dir, 'exceed-collisions.json'), report);
console.log(id, episodes.map(e => [e.offset, e.hits.length, e.cases.length]));
