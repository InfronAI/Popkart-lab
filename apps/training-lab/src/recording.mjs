import { referenceComparison } from './reference-comparison.mjs';
import { recordRiderMotion } from './rendering/rider-motion.mjs';
import { policyReplay } from '../public/controls.js';
import { dualWindowRecorder } from './dual-window.mjs';
import { boostSoundRecorder } from '../public/boost-audio.js';
import { randomUUID } from 'node:crypto';
import { collisionRecorder } from './rendering/replay-collision.mjs';
import { nitroRecorder, observeDrivingCommands } from './nitro-inventory.mjs';
import { rewardBreakdown } from './reward-breakdown.mjs';
import { driftRecorder } from './rendering/replay-drift.mjs';
import { airRecorder } from './rendering/replay-air.mjs';
import { wheelRecorder } from './rendering/wheel-motion.mjs';
import { blurRecorder } from './rendering/replay-blur.mjs';
import { cameraRecorder } from './rendering/replay-camera.mjs';
import * as tf from '@tensorflow/tfjs';
import { decisionObservation, exceedHintRate } from './policy.mjs';
import { KartEnvironment, guideAction } from './simulator.mjs';

// Instrument the environment without changing its physics or checkpoint fingerprint.
// Each row covers the actual interval for one decision, including a shortened finish.
export async function createRecordedEnvironment(config) {
  const env = await KartEnvironment.create(config);
  const reset = env.reset.bind(env), step = env.step.bind(env), replay = env.replay.bind(env);
  const recordPose = env.recordPose.bind(env);
  let camera, blur, wheels, air, drift, exceedGauge, chargerStates, boosterStates, boostSounds, dualWindow, nitro, collisions, landingContacts, riderMotion, comparison;
  function recordPresentation() {
    if (!env.elapsed) {
      camera = cameraRecorder(env.r, 'physics');
      blur = blurRecorder();
      wheels = wheelRecorder();
      air = airRecorder();
      drift = driftRecorder();
      boosterStates = []; env.exceedReleases = 0;
      chargerStates = [];
      exceedGauge = [];
      boostSounds = boostSoundRecorder();
      dualWindow = dualWindowRecorder(env.vehicle);
      nitro = nitroRecorder();
      collisions = collisionRecorder();
      landingContacts = [];
      riderMotion = [];
      comparison = referenceComparison(env.reference);
    }
    const vehicle = env.vehicle, runtime = vehicle.driveCameraRuntime();
    comparison?.sample(env.elapsed, vehicle.body);
    const speed = vehicle.displaySpeedKmh();
    recordRiderMotion(riderMotion, env.elapsed, vehicle, env.previousInput, runtime);
    dualWindow.sample(env.elapsed);
    blur.update(env.elapsed, runtime.stateCode, speed);
    nitro.sample(env.elapsed, vehicle);
    collisions.sample(env.elapsed, vehicle);
    if (runtime.landingMotionTrigger) landingContacts.push([env.elapsed, runtime.landingShockAudioStrength]);
    if (vehicle.tuning.instAccelGaugeLength > 0) {
      const pct = Math.round(vehicle.timeAttackTachometerGauges().instantRatio * 100);
      const usable = vehicle.timeAttackTachometerExceed().usable;
      const last = exceedGauge.at(-1);
      if (last?.[1] !== pct || last[2] !== usable) exceedGauge.push([env.elapsed, pct, usable]);
    }
    const charge = vehicle.timeAttackTachometerCharger();
    const duration = charge.active ? charge.durationMs : 0;
    if (chargerStates.at(-1)?.[1] !== duration) chargerStates.push([env.elapsed, duration]);
    const state = vehicle.audioState(), mode = vehicle.dualBoosterMode();
    boostSounds.update(env.elapsed, state, vehicle.dualBoosterState());
    const team = +vehicle.dualBoosterTeam(), exceed = +!!runtime.action8;
    const prior = boosterStates.at(-1);
    if (exceed && !prior?.[4]) env.exceedReleases++;
    if (!prior || state !== prior[1] || mode !== prior[2] || team !== prior[3] || exceed !== prior[4])
      boosterStates.push([env.elapsed, state, mode, team, exceed]);
    wheels.update(env.elapsed, vehicle.state);
    drift.update(env.elapsed, vehicle.driftVisualRuntime());
    camera.update(env.elapsed, { timestampMs: env.now, body: env.vehicle.body,
      routeSurface: env.world.currentRouteSurface(env.vehicle), ...runtime });
    air.update(env.elapsed, speed, vehicle.body.linearVelocity, camera.inverseRotation);
  }
  recordPresentation();
  env.recordPose = () => { recordPose(); recordPresentation(); };
  let liveId = randomUUID();
  let samples = [], commands = [], decisions = [], startOffset = 0, captureAt = null;
  observeDrivingCommands(env.vehicle, (command, use, releasedWindow) => {
    if (releasedWindow) dualWindow.release(env.elapsed);
    if (captureAt !== null) commands.push({ timeMs: captureAt, ...command, ...use });
  });
  env.reset = (offset = 0) => {
    liveId = randomUUID();
    samples = []; commands = []; decisions = []; startOffset = offset;
    return reset(offset);
  };
  env.step = action => {
    const start = env.elapsed;
    captureAt = start;
    try {
      const result = step(action);
      samples.push([start, env.elapsed, action]);
      return result;
    } finally { captureAt = null; }
  };
  // Observe the real forward pass without altering policy weights, RNG order or the rules fingerprint.
  let owner, observer, logits, probabilities;
  env.drive = (policy, observation, deterministic, trainingSteps, iteration, chooseInput) => {
    const timeMs = env.elapsed;
    const forward = env.vehicle.body.forward, heading = Math.atan2(forward.x, forward.z);
    if (owner !== policy) {
      owner = policy;
      observer = Object.create(policy);
      observer.forward = (xs, prior) => {
        const out = policy.forward(xs, prior);
        logits = Array.from(out.logits.dataSync());
        probabilities = Array.from(tf.softmax(out.logits).dataSync());
        return out;
      };
    }
    const hadCue = !!observation[31];
    observation = decisionObservation(observation, config, trainingSteps, deterministic);
    const decision = observer.predictInput(observation, deterministic);
    const guide = guideAction(observation);
    const previousDistance = env.previousDistance, previousCrashes = env.vehicle.runtime.resultCrashCount;
    const appliedAction = chooseInput ? chooseInput(decision.action) : decision.action;
    const transition = env.step(appliedAction);
    decisions.push({ timeMs, endMs: env.elapsed, trainingSteps, iteration, deterministic, heading, guide,
      ...(config.exceedFadeSteps && { exceedHintRate: exceedHintRate(config, trainingSteps, deterministic), referenceHadExceedCue: hadCue }),
      ...(appliedAction!==decision.action && { appliedAction }),
      action: decision.action, value: decision.value, reward: transition.reward,
      rewardParts: rewardBreakdown(env, previousDistance, previousCrashes, transition.reward), observation, probabilities, logits });
    return { decision, transition, observation, entropy: probabilities.reduce((h, p) => p ? h - p * Math.log(p) : h, 0) };
  };
  function liveBoostStart() {
    let i = Math.max(0, env.poses.length - 128);
    const mask = 8192 | 4096 | 7, first = env.poses[i][8] & mask;
    if (first) while (i && (env.poses[i - 1][8] & mask) === first) i--;
    return env.poses[i][0];
  }
  env.replay = (includePoses = true) => policyReplay({ ...replay(includePoses),
    ...(env.reference?.exceed && { exceedReferenceSource: env.reference.exceed.source }),
    ...(owner && { policyGuidance: owner.config.guidance }), camera: camera.snapshot(includePoses),
    chargerStates: chargerStates.slice(), exceedGauge: exceedGauge.slice(),
    blurTransitions: blur.snapshot(includePoses, env.elapsed),
    dualWindow: dualWindow.snapshot(includePoses, env.elapsed),
    boostSounds: boostSounds.snapshot(includePoses, env.elapsed),
    // Keep earlier contact pulses so audio overlap decisions survive live-window changes.
    landingContacts: landingContacts.slice(), riderMotion: riderMotion.slice(),
    ...(comparison && { referenceComparison: comparison.snapshot(includePoses) }),
    collisionSounds: collisions.snapshot(includePoses), driftInputs: drift.snapshot(includePoses), nitroInventory: nitro.snapshot(includePoses, env.elapsed), wheels: wheels.snapshot(includePoses), air: air.snapshot(includePoses), boosterStates: boosterStates.slice(),
    ...(!includePoses && { liveId, poses: env.poses.slice(-128), boostStartMs: liveBoostStart() }),
    ...(decisions.length && { decisions: includePoses ? decisions.slice() : decisions.slice(-32) }),
    controls: {
      format: 'kart-ai-controls-v1', source: 'simulator-decisions', complete: includePoses,
      startOffset, columns: ['startMs', 'endMs', 'actionId'],
      definitions: env.actions.map((a, id) => ({ id, name: a.name, forward: a.forward || 0,
        reverse: a.reverse || 0, steer: a.steer, drift: !!a.drift, boost: !!a.boost, ...(a.exceed && { exceed: true }) })),
      samples: includePoses ? samples.slice() : samples.slice(-600),
      commands: includePoses ? commands.slice() : commands.filter(c => c.timeMs >= (samples.at(-600)?.[0] ?? 0)),
    } });
  return env;
}
