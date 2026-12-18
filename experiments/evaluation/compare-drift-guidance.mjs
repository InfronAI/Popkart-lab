import { requireLab } from '../shared/workspace.mjs';
// node --import ./apps/training-lab/src/bootstrap.mjs compare-drift-guidance.mjs TASK route|video|aligned OUTPUT.json
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createRecordedEnvironment } from '../../apps/training-lab/src/recording.mjs';
import path from 'node:path';
import { readJson, taskDir, atomicJson } from '../../apps/training-lab/src/storage.mjs';
import { replayDir } from '../../apps/training-lab/src/replays.mjs';
import { ACTIONS, KartEnvironment, OBS_SIZE, guideAction } from '../../apps/training-lab/src/simulator.mjs';
import { Policy, assertCompatible, summarizeEvaluation } from '../../apps/training-lab/src/policy.mjs';
import { matchedVideoFrame } from '../../apps/training-lab/public/reference-map.js';
import { runWindowPair } from './drift-window.mjs';
import { studySplits } from '../highway/diagnostics/study-splits.mjs';
import { countBoostActivations } from '../shared/cornering.mjs';

const [taskId, arm, output] = process.argv.slice(2);
assert.ok(taskId && ['route', 'route-trace', 'video', 'aligned', 'aligned-window', 'publish'].includes(arm) && output, 'Usage: task_id route|route-trace|video|aligned output_file, or task_id aligned-window|publish results_dir');
const task = readJson(path.join(taskDir(taskId), 'task.json')), c = task.config;
assert.ok(task.initialPolicy === 'seeded' && !task.parentId && task.steps === c.totalSteps);
const env = await KartEnvironment.create(c);
assert.deepEqual(env.signature, task.signature);
const meta = readJson(path.join(replayDir(c.referenceId), 'meta.json')), clock = meta.videoClock;
assert.equal(meta.hash + ':' + clock.player, env.signature.referenceHash);
const video = readJson(path.join(replayDir(clock.sourceId), 'visual.json')), column = video.columns.indexOf('hudMask');
assert.ok(column >= 0 && video.controls.source === 'video-hud' && clock.fps === video.videoTiming.fps &&
  clock.frames === video.frames.length && clock.raceMs > 0);
function storeTrace(dir, hash, bytes) {
  const folder = path.join(dir, 'study-replays');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, hash + '.json.gz'), temp = file + '.' + randomUUID() + '.tmp';
  writeFileSync(temp, bytes, { mode: 0o600 });
  renameSync(temp, file);
}
if (arm === 'publish') {
  function publishTrace(hash) {
    assert.match(hash, /^[0-9a-f]{64}$/);
    const bytes = readFileSync(path.join(output, 'study-replays', hash + '.json.gz'));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), hash);
    storeTrace(taskDir(taskId), hash, bytes);
  }
  const load = name => {
    const data = readJson(path.join(output, name + '.json'));
    assert.equal(data.arm, name);
    assert.equal(data.taskId, taskId);
    assert.deepEqual(data.signature, env.signature);
    assert.deepEqual(data.config, c);
    assert.equal(data.sourceId, clock.sourceId);
    assert.equal(data.evaluations.at(-1).steps, c.totalSteps);
    for (const entry of data.evaluations) {
      for (const evaluation of [entry.guided, entry.withoutVideo].filter(Boolean)) {
        for (const episode of evaluation.episodes) {
          if (!episode.trace) continue;
          publishTrace(episode.trace.hash);
        }
      }
    }
    return data.evaluations;
  };
  const baseline = load('route'), experiment = load('video');
  assert.deepEqual(baseline.map(e => e.steps), experiment.map(e => e.steps));
  const aligned = existsSync(path.join(output, 'aligned.json')) ? load('aligned') : null;
  if (aligned) assert.deepEqual(baseline.map(e => e.steps), aligned.map(e => e.steps));
  const checkpoints = baseline.map((b, i) => {
    const arms = [{ ...b.guided, trainingArm: 'route' }, { ...experiment[i].guided, trainingArm: 'video' },
      { ...experiment[i].withoutVideo, trainingArm: 'video' }];
    if (aligned) arms.push({ ...aligned[i].guided, trainingArm: 'aligned' }, { ...aligned[i].withoutVideo, trainingArm: 'aligned' });
    for (const evaluation of arms) assert.deepEqual(evaluation.episodes.map(e => e.offset), [-0.4, 0, 0.4]);
    const checkpoint = { steps: b.steps, arms };
    const routeCenter = b.guided.episodes.find(e => e.offset === 0);
    const alignedCenter = aligned?.[i].guided.episodes.find(e => e.offset === 0);
    if (routeCenter?.completed && routeCenter.trace && alignedCenter?.completed && alignedCenter.trace) {
      const perLap = 4;
      checkpoint.sectors = { perLap, offset: 0, route: studySplits(env, output, routeCenter, perLap),
        aligned: studySplits(env, output, alignedCenter, perLap) };
    }
    const windowFile = path.join(output, 'aligned-window.json');
    if (b.steps === c.totalSteps && existsSync(windowFile)) {
      const window = readJson(windowFile);
      assert.equal(window.taskId, taskId);
      assert.equal(window.steps, b.steps);
      assert.equal(window.seed, c.seed);
      assert.equal(window.checkpointHash, createHash('sha256').update(readFileSync(path.join(output, 'aligned-policy.json'))).digest('hex'));
      assert.deepEqual(window.pairs.map(p => p.offset), [-0.4, 0, 0.4]);
      for (const pair of window.pairs) {
        const episode = aligned[i].guided.episodes.find(e => e.offset === pair.offset);
        assert.equal(pair.on.raceMs, episode.timeMs);
        assert.equal(pair.on.entryDigest, pair.off.entryDigest);
        if (pair.offset === 0) {
          assert.equal(pair.on.trace, episode.trace.hash);
          const interval = checkpoint.sectors.aligned.splits.at(-1).intervals[1];
          assert.equal(interval.start, pair.on.entryMs);
          assert.equal(interval.end, pair.on.exitMs);
          assert.equal(interval.collisions, pair.on.segmentCrashes);
          assert.equal(interval.adopted, pair.on.adopted);
          publishTrace(pair.off.trace);
          if (pair.off.completed) {
            const off = studySplits(env, output, { offset: pair.offset, trace: { hash: pair.off.trace },
              timeMs: pair.off.raceMs, collisions: pair.off.totalCrashes }, checkpoint.sectors.perLap);
            const measured = off.splits.at(-1).intervals[1];
            assert.equal(measured.start, pair.off.entryMs);
            assert.equal(measured.end, pair.off.exitMs);
            assert.equal(measured.collisions, pair.off.segmentCrashes);
            assert.equal(measured.cues, pair.off.applied);
            window.offSplits = off;
          }
        }
      }
      checkpoint.cueWindow = window;
    }
    return checkpoint;
  });
  atomicJson(path.join(taskDir(taskId), 'drift-study.json'), { taskId, seed: c.seed, checkpoints });
  process.exit(0);
}

const masks = video.frames.map(row => row[column]);
const points = env.reference.points.map(p => [p.x, p.z, p.time]);
const tf = requireLab('@tensorflow/tfjs');

// Store the applied prior alongside each observation so PPO uses it again when
// shuffling minibatches. Only the original 28 inputs enter the actor and critic.
class VideoPolicy extends Policy {
  forward(xs, prior) {
    if (xs.shape[1] === OBS_SIZE) return super.forward(xs, prior);
    const observations = xs.slice([0, 0], [-1, OBS_SIZE]);
    const guides = xs.slice([0, OBS_SIZE], [-1, 1]).reshape([-1]).toInt();
    return super.forward(observations, tf.oneHot(guides, ACTIONS.length));
  }
}

function guidedObservation(world, obs, useVideo) {
  if (!useVideo) return obs;
  const ref = world.reference, { distance, index, deviation } = ref.current;
  let guide = guideAction(obs);
  // ReferencePath.ahead also stops using the line beyond 50 m.
  if (distance < ref.length - 1 && deviation <= 50) {
    const a = ref.points[index], b = ref.points[index + 1];
    const fraction = (distance - a.distance) / (b.distance - a.distance);
    const mask = masks[matchedVideoFrame({ points, index, fraction }, clock)];
    // Only exact combinations representable by an existing action. Physical
    // steering is positive for left. HUD bits 4 and 8 are left and right.
    if (mask === (1 | 4 | 16) && (arm === 'video' || guide === 2)) guide = 4;
    if (mask === (1 | 8 | 16) && (arm === 'video' || guide === 1)) guide = 3;
  }
  return [...obs, guide];
}

if (arm === 'aligned-window') {
  const checkpointFile = readFileSync(path.join(output, 'aligned-policy.json'));
  const ck = JSON.parse(checkpointFile);
  const source = readJson(path.join(output, 'aligned.json'));
  const evaluation = source.evaluations.at(-1);
  for (const data of [ck, source]) {
    assert.equal(data.taskId, taskId);
    assert.equal(data.arm, 'aligned');
    assert.deepEqual(data.signature, env.signature);
    assert.deepEqual(data.config, c);
    assert.equal(data.sourceId, clock.sourceId);
  }
  assert.equal(ck.steps, c.totalSteps);
  assert.equal(ck.steps, evaluation.steps);
  assert.equal(ck.iteration, evaluation.iteration);
  assert.ok(ck.policy?.weights?.length);
  const fixed = new VideoPolicy(c, ck.policy);
  const saveReplay = (replay, offset, lastProgressAt) => {
    replay.run = { phase: 'drift-study', taskId, trainingArm: 'aligned', evalGuidance: 'aligned-window',
      trainingSteps: ck.steps, iteration: ck.iteration, offset, lastProgressAt, seed: c.seed };
    const bytes = gzipSync(JSON.stringify(replay)), hash = createHash('sha256').update(bytes).digest('hex');
    storeTrace(output, hash, bytes);
    return hash;
  };
  try {
    const pairs = [];
    for (const episode of evaluation.guided.episodes) {
      let original;
      if (episode.offset === 0) {
        const bytes = readFileSync(path.join(output, 'study-replays', episode.trace.hash + '.json.gz'));
        assert.equal(createHash('sha256').update(bytes).digest('hex'), episode.trace.hash);
        original = JSON.parse(gunzipSync(bytes));
      }
      pairs.push(await runWindowPair({ config: c, policy: fixed, steps: ck.steps, iteration: ck.iteration,
        episode, guidedObservation, saveReplay, original }));
    }
    atomicJson(path.join(output, 'aligned-window.json'), { taskId, steps: ck.steps, seed: c.seed,
      lap: 2, startPct: 80, endPct: 85, checkpointHash: createHash('sha256').update(checkpointFile).digest('hex'), pairs });
  } finally { fixed.dispose(); }
  process.exit(0);
}
const useVideo = arm === 'video' || arm === 'aligned';
const saved = arm === 'route-trace' ? readJson(path.join(taskDir(taskId), 'latest.json')) : null;
if (saved) {
  assertCompatible(saved, env.signature);
  assert.equal(saved.taskId, taskId);
  assert.deepEqual(saved.config, c);
  assert.equal(saved.progress.steps, c.totalSteps);
}
const policy = useVideo ? new VideoPolicy(c) : new Policy(c, saved?.policy);
async function recordEpisode(episode, withVideo) {
  const world = await createRecordedEnvironment(c);
  const uses = countBoostActivations(world.vehicle);
  let obs = world.reset(episode.offset);
  while (!world.done) {
    const input = guidedObservation(world, obs, withVideo);
    obs = world.drive(policy, input, true, steps, iteration).transition.observation;
  }
  const replay = world.replay();
  for (const [key, value] of Object.entries(replay.result)) assert.equal(value, episode[key], key);
  assert.equal(uses(), episode.activations);
  assert.equal(replay.nitroInventory.find(row => row[1] > 0)?.[0] ?? null, episode.firstStockMs);
  assert.equal(replay.decisions.filter(d => ACTIONS[d.action].drift).length, episode.driftActions);
  // The experiment carries its applied prior in the last slot for PPO. The
  // actor/critic consume just 28 inputs. Preserve both the prior and the inputs.
  if (withVideo) for (const d of replay.decisions) {
    assert.equal(d.observation.length, OBS_SIZE + 1);
    d.routeGuide = d.guide;
    d.guide = d.observation[OBS_SIZE];
    d.observation = d.observation.slice(0, OBS_SIZE);
  }
  let firstAdoption;
  if (arm === 'aligned' && withVideo) {
    const cues = replay.decisions.filter(d => d.guide !== d.routeGuide);
    for (const d of cues) assert.ok((d.routeGuide === 1 && d.guide === 3) || (d.routeGuide === 2 && d.guide === 4));
    const adopted = cues.filter(d => d.action === d.guide);
    assert.equal(episode.driftCues, cues.length);
    assert.equal(episode.adoptedDriftCues, adopted.length);
    firstAdoption = adopted[0]?.timeMs;
  }
  replay.run = { phase: 'drift-study', taskId, trainingArm: useVideo ? arm : 'route', evalGuidance: withVideo ? arm : 'route',
    trainingSteps: steps, iteration, offset: episode.offset, lastProgressAt: world.lastProgressAt, seed: c.seed };
  const bytes = gzipSync(JSON.stringify(replay)), hash = createHash('sha256').update(bytes).digest('hex');
  storeTrace(path.dirname(output), hash, bytes);
  const origin = episode.reason === 'stuck' ? world.lastProgressAt : world.elapsed;
  if (episode.completed) return { hash, at: firstAdoption ?? 0, focus: firstAdoption == null ? 'start' : 'adoption' };
  return { hash, at: Math.max(0, origin - 2048) };
}

async function evaluate(withVideo) {
  const world = await KartEnvironment.create(c), uses = countBoostActivations(world.vehicle);
  let firstStockMs, driftActions;
  const recordPose = world.recordPose.bind(world);
  world.recordPose = () => {
    recordPose();
    if (firstStockMs === null && world.vehicle.timeAttackSpeedSlots().some(id => id >= 0)) firstStockMs = world.elapsed;
  };
  const episodes = [];
  for (const offset of [-0.4, 0, 0.4]) {
    firstStockMs = null; driftActions = 0;
    let obs = world.reset(offset);
    const startUses = uses();
    let driftCues = 0, adoptedDriftCues = 0;
    while (!world.done) {
      const input = guidedObservation(world, obs, withVideo);
      const action = policy.predict(input, true).action;
      if (withVideo && ACTIONS[input[OBS_SIZE]].drift) {
        driftCues++;
        if (action === input[OBS_SIZE]) adoptedDriftCues++;
      }
      if (ACTIONS[action].drift) driftActions++;
      obs = world.step(action).observation;
    }
    const episode = { offset, ...world.result(), firstStockMs, driftActions, activations: uses() - startUses };
    if (withVideo) Object.assign(episode, { driftCues, adoptedDriftCues });
    const centralReview = (arm === 'route' || (arm === 'aligned' && withVideo)) && steps === c.totalSteps && offset === 0;
    if (!episode.completed || centralReview) episode.trace = await recordEpisode(episode, withVideo);
    episodes.push(episode);
  }
  return { guidance: withVideo ? arm : 'route', ...summarizeEvaluation(episodes), episodes };
}

const report = { taskId, arm, config: c, signature: env.signature, sourceId: clock.sourceId, evaluations: [] };
let steps = 0, obs = env.reset(), iteration = 0, driftSteps = 0;
try {
  if (saved) {
    const previous = readJson(output);
    assert.equal(previous.taskId, taskId);
    assert.equal(previous.arm, 'route');
    assert.deepEqual(previous.config, c);
    assert.deepEqual(previous.signature, env.signature);
    const final = previous.evaluations.at(-1);
    steps = saved.progress.steps; iteration = saved.progress.iteration;
    assert.equal(final.steps, steps); assert.equal(final.iteration, iteration);
    const central = final.guided.episodes.find(e => e.offset === 0);
    central.trace = await recordEpisode(central, false);
    atomicJson(output, previous);
  }
  while (steps < c.totalSteps) {
    const rollout = [];
    while (rollout.length < c.rolloutSteps && steps < c.totalSteps) {
      const observation = guidedObservation(env, obs, useVideo);
      const decision = policy.predict(observation), transition = env.step(decision.action);
      if (ACTIONS[decision.action].drift) driftSteps++;
      rollout.push({ observation, ...decision, reward: transition.reward, done: transition.done, truncated: transition.truncated,
        terminalValue: transition.truncated ? policy.predict(guidedObservation(env, transition.observation, useVideo), true).value : 0 });
      obs = transition.done ? env.reset((policy.rng.next() - 0.5) * 0.8) : transition.observation;
      steps++;
    }
    const { loss } = policy.update(rollout, policy.predict(guidedObservation(env, obs, useVideo), true).value);
    iteration++;
    if (!useVideo) {
      const saved = task.history.find(h => h.iteration === iteration);
      if (saved) {
        assert.equal(loss, saved.loss, 'baseline PPO loss at iteration ' + iteration);
        assert.equal(rollout.reduce((sum, r) => sum + r.reward, 0) / rollout.length, saved.reward);
      }
    }
    if (iteration === c.evaluationEvery || steps === c.totalSteps) {
      const guided = await evaluate(useVideo);
      if (!useVideo) {
        const saved = task.history.find(h => h.steps === steps);
        assert.equal(guided.medianMs, saved.medianMs);
        assert.equal(guided.bestMs, saved.evalBestMs);
      }
      const entry = { steps, iteration, driftSteps, guided };
      if (useVideo) entry.withoutVideo = await evaluate(false);
      if (arm === 'aligned' && steps === c.totalSteps) {
        const { format, weights } = await policy.serialize();
        atomicJson(path.join(path.dirname(output), 'aligned-policy.json'), {
          taskId, signature: env.signature, sourceId: clock.sourceId, config: c, arm, steps, iteration, policy: { format, weights }
        });
      }
      report.evaluations.push(entry);
      atomicJson(output, report);
      console.log(arm, steps, guided.completed, guided.medianMs, guided.collisions);
    } else if (iteration % 10 === 0) console.log(arm, steps);
  }
} finally { policy.dispose(); }
