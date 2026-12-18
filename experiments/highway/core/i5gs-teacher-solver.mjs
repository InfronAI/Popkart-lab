import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateConfig } from '../../../apps/training-lab/src/config.mjs';
import { KartEnvironment } from '../../../apps/training-lab/src/simulator.mjs';
import { createKeyboardDrive } from '../../../apps/training-lab/src/human-drive.mjs';
import { keyboardInput } from '../../../apps/training-lab/src/keyboard-input.mjs';
import { DrivingAction, DrivingInputAccumulator } from '../../../KartSim/client/src/input/driving-input.ts';
import { KartBodyAnimation, readKartSequence } from '../../../KartSim/client/src/generated/vehicle.js?race-air';
import { updateGhostVisualAnimation } from '../../../KartSim/client/src/timeattack/ghost-visual-motion.ts';
import { TimeAttackLifecycle } from '../../../KartSim/client/src/timeattack/lifecycle.ts';
import { e6 as tuneGarageSpec, Jl as garagePartValue } from '../../../KartSim/client/src/generated/library.js';
import { h6 as finalizeGarageSpec } from '../../../KartSim/client/src/generated/vehicle.js';
import { bundledVehicleSpecCatalog } from '../../../KartSim/client/src/physics/bundled.ts';
import { course, corners } from './highway-driving.mjs';
import { frames, drifts, nitros, laps, id as refId, rider, hash as refHash } from './i5gs-demonstration.mjs';

export const WRAP = a => Math.atan2(Math.sin(a), Math.cos(a));
const DEG = 180 / Math.PI;

export function refBodyYaw([, , , , w, x, y, z]) {
  return Math.atan2(2 * (w * z - x * y), 1 - 2 * (x * x + z * z));
}

export const PHYSICS_PROFILES = {
  stock: {
    name: 'stock',
    description: '1587 stock physics (simulator.mjs defaults)',
    patch: () => ({}),
  },
  pet800: {
    name: 'pet800',
    description: '1587 + official pet +800 start thrust (KSV equ11/equ12 candidate, 4755.56)',
    patch: () => ({ startForwardAccelSpeed: 4755.5556640625 }),
  },
  pet800Garage: {
    name: 'pet800Garage',
    description: '1587 + official pet +800 + max level Xun parts & factory mods/skills (speed/escape build)',
    patch: () => {
      const { spec } = bundledVehicleSpecCatalog().lookup(rider.kart, 7);
      const build = {
        engine: { family: 'xun', slot: 'engine', itemId: 30, grade: 1, value: garagePartValue(30) },
        wheel: { family: 'xun', slot: 'wheel', itemId: 30, grade: 1, value: garagePartValue(30) },
        handle: { family: 'xun', slot: 'handle', itemId: 30, grade: 1, value: garagePartValue(30) },
        booster: { family: 'xun', slot: 'booster', itemId: 30, grade: 1, value: garagePartValue(30) },
        progression: { kind: 'xun', level: 5, skills: [{ id: 3, points: 5 }, { id: 7, points: 5 }, { id: 8, points: 5 }] },
        factory: { active: true, abilities: [703, 903, 103] },
      };
      const tuned = finalizeGarageSpec(tuneGarageSpec(spec, 9, build, 7), 'CN Server', 7);
      return {
        forwardAccel: tuned.forwardAccel,
        dragFactor: tuned.dragFactor,
        boostAccelFactor: tuned.boostAccelFactor,
        transAccelFactor: tuned.transAccelFactor,
        driftEscapeForce: tuned.driftEscapeForce,
        normalBoosterTime: tuned.normalBoosterTime,
        startForwardAccelSpeed: 4755.5556640625,
      };
    },
  },
  fitted: {
    name: 'fitted',
    description: '1587 start thrust fit diagnosis value (5340.0, for separating start physics diff & control diff)',
    patch: () => ({ startForwardAccelSpeed: 5340.0 }),
  },
  fittedGarage: {
    name: 'fittedGarage',
    description: '1587 start fit 5340 + max level Xun parts & factory mods/skills (physics limit diagnosis)',
    patch: () => ({ ...PHYSICS_PROFILES.pet800Garage.patch(), startForwardAccelSpeed: 5340.0 }),
  },
};

export function getProfilePatch(profileName = 'pet800') {
  const p = PHYSICS_PROFILES[profileName];
  if (!p) throw new Error(`Unknown physics profile: ${profileName}. Available: ${Object.keys(PHYSICS_PROFILES).join(', ')}`);
  return p.patch();
}

let cachedKartAsset = null;
function loadKartAsset(vehicleId) {
  if (cachedKartAsset && cachedKartAsset.id === vehicleId) return cachedKartAsset;
  const base = new URL('../../../apps/training-lab/public/race-assets/', import.meta.url);
  const meta = JSON.parse(readFileSync(new URL(`kart-${vehicleId}.json`, base), 'utf8'));
  const clips = meta.bodyAnimation?.clips.map(n => n && readFileSync(new URL(n, base))) ?? [];
  const dualUse = !!meta.boosters?.instances.some(i => i.kind === 'boosterDual' && i.family === 'booster');
  cachedKartAsset = { id: vehicleId, meta, clips, dualUse };
  return cachedKartAsset;
}

let cachedWr00RefData = null;
function loadWr00RefData() {
  if (cachedWr00RefData) return cachedWr00RefData;
  const repPath = new URL('../../../results/wr-1636/wr00-1m30s984-stock1636.replay.json', import.meta.url);
  const rep = JSON.parse(readFileSync(repPath, 'utf8'));
  const startMs = 7000;
  // Subsample 16ms poses every 6 frames (96ms) + final frame to match ~100ms KSV cadence
  const poses = rep.poses;
  const wrFrames = [];
  for (let i = 0; i < poses.length; i += 6) {
    const f = poses[i];
    wrFrames.push([startMs + f[0], f[1], f[2], f[3], f[4], f[5], f[6], f[7], f[8]]);
  }
  const last = poses.at(-1);
  if (wrFrames.at(-1)[0] < startMs + last[0]) {
    wrFrames.push([startMs + last[0], last[1], last[2], last[3], last[4], last[5], last[6], last[7], last[8]]);
  }
  // Pad 1.5s past finish line along final velocity for clean finish gate lookahead
  const pA = wrFrames.at(-2), pB = wrFrames.at(-1);
  const dt = Math.max(0.016, (pB[0] - pA[0]) / 1000);
  const vx = (pB[1] - pA[1]) / dt, vz = (pB[2] - pA[2]) / dt;
  for (let k = 1; k <= 16; k++) {
    wrFrames.push([pB[0] + k * 96, pB[1] + vx * k * 0.096, pB[2] + vz * k * 0.096, pB[3], pB[4], pB[5], pB[6], pB[7], pB[8]]);
  }
  cachedWr00RefData = {
    frames: wrFrames,
    laps: [
      { startMs, finishMs: startMs + rep.result.lap1Ms },
      { startMs: startMs + rep.result.lap1Ms, finishMs: startMs + rep.result.timeMs },
    ],
    hash: 'wr00-1m30s984-stock1636',
  };
  return cachedWr00RefData;
}

const KB_ACTIONS = [
  DrivingAction.Forward, DrivingAction.Reverse, DrivingAction.SteerLeft,
  DrivingAction.SteerRight, DrivingAction.Drift, DrivingAction.UseItemOrBooster, DrivingAction.GaugeState,
];

function createCloneableKeyboardInput() {
  const acc = new DrivingInputAccumulator();
  let held = 0;
  return {
    apply(tick, report) {
      for (const next of Array.isArray(tick) ? tick : [tick]) {
        const changed = held ^ next;
        if (!changed) continue;
        for (const down of [false, true]) {
          for (let i = 0; i < KB_ACTIONS.length; i++) {
            const bit = 1 << i;
            if ((changed & bit) && !!(next & bit) === down)
              acc.dispatchOne({ action: KB_ACTIONS[i], down }, command => report(command, acc.snapshot()));
          }
        }
        held = next;
      }
      return acc.snapshot();
    },
    capture() {
      return {
        held,
        leftHeld: acc.leftHeld,
        rightHeld: acc.rightHeld,
        rawDriftHeld: acc.rawDriftHeld,
        derivedDriftHeld: acc.derivedDriftHeld,
        driftStartedThisHold: acc.driftStartedThisHold,
        forwardSource: acc.forwardSource,
        reverseSource: acc.reverseSource,
        rawSteer: acc.rawSteer,
        swapForwardReverse: acc.swapForwardReverse,
        invertSteering: acc.invertSteering,
        actionMarkerWord: acc.actionMarkerWord,
        forwardBatchGate: acc.forwardBatchGate,
        forwardBatchDown: acc.forwardBatchDown,
        driftPressCount: acc.driftPressCount,
        driftReleaseMarker: acc.driftReleaseMarker,
      };
    },
    restore(s) {
      held = s.held;
      acc.leftHeld = s.leftHeld;
      acc.rightHeld = s.rightHeld;
      acc.rawDriftHeld = s.rawDriftHeld;
      acc.derivedDriftHeld = s.derivedDriftHeld;
      acc.driftStartedThisHold = s.driftStartedThisHold;
      acc.forwardSource = s.forwardSource;
      acc.reverseSource = s.reverseSource;
      acc.rawSteer = s.rawSteer;
      acc.swapForwardReverse = s.swapForwardReverse;
      acc.invertSteering = s.invertSteering;
      acc.actionMarkerWord = s.actionMarkerWord;
      acc.forwardBatchGate = s.forwardBatchGate;
      acc.forwardBatchDown = s.forwardBatchDown;
      acc.driftPressCount = s.driftPressCount;
      acc.driftReleaseMarker = s.driftReleaseMarker;
    },
  };
}

const cloneVec = v => ({ x: v.x, y: v.y, z: v.z });
const copyVec = (dst, src) => { dst.x = src.x; dst.y = src.y; dst.z = src.z; };

function captureSimState(env, v, kb, anim, extra) {
  const rt = v.runtime, b = v.body, st = v.state, w = v.wheels, c = env.coordinator;
  return {
    env: {
      now: env.now, elapsed: env.elapsed, steps: env.steps,
      previousDistance: env.previousDistance, farthest: env.farthest, lastProgressAt: env.lastProgressAt,
      rewardSum: env.rewardSum, done: env.done, reason: env.reason, lastAction: env.lastAction,
      referenceError: env.referenceError, referenceSamples: env.referenceSamples,
    },
    body: {
      position: cloneVec(b.position), linearVelocity: cloneVec(b.linearVelocity),
      angularVelocity: cloneVec(b.angularVelocity), right: cloneVec(b.right),
      forward: cloneVec(b.forward), up: cloneVec(b.up),
    },
    runtime: {
      numbers: rt.numbers.slice(),
      flags: rt.flags.slice(),
      teamGaugeQueue: rt.teamGaugeQueue.slice(),
      animationInput: rt.animationInput ? { ...rt.animationInput } : null,
      speedSlots: rt.speedSlots.slice(),
      speedSlotDisabled: rt.speedSlotDisabled.slice(),
      gravity: cloneVec(rt.gravity),
      specialNormal: cloneVec(rt.specialNormal),
      railPoint: cloneVec(rt.railPoint),
      railRelativeOrientation: rt.railRelativeOrientation.slice(),
      stagedExternalForce: cloneVec(rt.stagedExternalForce),
      stagedExternalTorque: cloneVec(rt.stagedExternalTorque),
      integrationExtraForce: cloneVec(rt.integrationExtraForce),
      visualScaleA: cloneVec(rt.visualScaleA),
      eventScalePrimary: cloneVec(rt.eventScalePrimary),
      eventScaleSecondary: cloneVec(rt.eventScaleSecondary),
      eventScaleTarget: cloneVec(rt.eventScaleTarget),
      eventScaleStart: cloneVec(rt.eventScaleStart),
      startRaceBoosterCount: rt.startRaceBoosterCount,
      resultCrashCount: rt.resultCrashCount,
      delayedDriftRequest: rt.delayedDriftRequest,
      delayedDriftDirection: rt.delayedDriftDirection,
    },
    vFlags: {
      dualBoostAuto: v.dualBoostAuto,
      dualBoostAutoArm: v.dualBoostAutoArm,
      nitroSeamlessRequest: v.nitroSeamlessRequest,
      giantObstacleLowHit: v.giantObstacleLowHit,
    },
    vState: {
      ...st,
      right: cloneVec(st.right), forward: cloneVec(st.forward),
      up: cloneVec(st.up), visualScale: cloneVec(st.visualScale),
      wheelCompression: st.wheelCompression.slice(),
    },
    clock: {
      lastMs: v.clock.lastMs, rhythmAccumulator: v.clock.rhythmAccumulator,
      rhythmEnabled: v.clock.rhythmEnabled, rhythmTick: v.clock.rhythmTick,
      pendingRhythmPreviousMs: v.clock.pendingRhythmPreviousMs,
      slicesBuffer: v.clock.slicesBuffer.slice(),
    },
    wheels: {
      hit: w.hit.slice(),
      normals: w.normals.map(cloneVec),
      compression: w.compression.slice(),
      compressionDelta: w.compressionDelta.slice(),
      averageNormal: cloneVec(w.averageNormal),
      surfaceVelocity: cloneVec(w.surfaceVelocity),
      roadDescriptor: w.roadDescriptor,
      auxiliaryDirection: cloneVec(w.auxiliaryDirection),
      grounded: w.grounded,
      obstacleRayHit: w.obstacleRayHit,
    },
    coord: {
      previousPosition: cloneVec(c.previousPosition),
      pendingWarpNextRailLanding: c.pendingWarpNextRailLanding,
      schedule: { ...c.schedule, slicesMs: c.schedule.slicesMs.slice() },
      route: { ...c.route },
    },
    kb: kb.capture(),
    anim: {
      stateValue: anim.stateValue,
      sequenceBound: anim.sequenceBound,
      enteredAt: anim.enteredAt,
      durationOverride: anim.durationOverride,
    },
    ...extra,
  };
}

function restoreSimState(env, v, kb, anim, snap) {
  const rt = v.runtime, b = v.body, st = v.state, w = v.wheels, c = env.coordinator;
  Object.assign(env, snap.env);
  copyVec(b.position, snap.body.position);
  copyVec(b.linearVelocity, snap.body.linearVelocity);
  copyVec(b.angularVelocity, snap.body.angularVelocity);
  copyVec(b.right, snap.body.right);
  copyVec(b.forward, snap.body.forward);
  copyVec(b.up, snap.body.up);

  rt.numbers.set(snap.runtime.numbers);
  rt.flags.set(snap.runtime.flags);
  rt.teamGaugeQueue.length = 0; rt.teamGaugeQueue.push(...snap.runtime.teamGaugeQueue);
  rt.animationInput = snap.runtime.animationInput ? { ...snap.runtime.animationInput } : null;
  for (let k = 0; k < snap.runtime.speedSlots.length; k++) rt.speedSlots[k] = snap.runtime.speedSlots[k];
  for (let k = 0; k < snap.runtime.speedSlotDisabled.length; k++) rt.speedSlotDisabled[k] = snap.runtime.speedSlotDisabled[k];
  copyVec(rt.gravity, snap.runtime.gravity);
  copyVec(rt.specialNormal, snap.runtime.specialNormal);
  copyVec(rt.railPoint, snap.runtime.railPoint);
  for (let k = 0; k < snap.runtime.railRelativeOrientation.length; k++) rt.railRelativeOrientation[k] = snap.runtime.railRelativeOrientation[k];
  copyVec(rt.stagedExternalForce, snap.runtime.stagedExternalForce);
  copyVec(rt.stagedExternalTorque, snap.runtime.stagedExternalTorque);
  copyVec(rt.integrationExtraForce, snap.runtime.integrationExtraForce);
  copyVec(rt.visualScaleA, snap.runtime.visualScaleA);
  copyVec(rt.eventScalePrimary, snap.runtime.eventScalePrimary);
  copyVec(rt.eventScaleSecondary, snap.runtime.eventScaleSecondary);
  copyVec(rt.eventScaleTarget, snap.runtime.eventScaleTarget);
  copyVec(rt.eventScaleStart, snap.runtime.eventScaleStart);
  rt.startRaceBoosterCount = snap.runtime.startRaceBoosterCount;
  rt.resultCrashCount = snap.runtime.resultCrashCount;
  rt.delayedDriftRequest = snap.runtime.delayedDriftRequest;
  rt.delayedDriftDirection = snap.runtime.delayedDriftDirection;

  v.dualBoostAuto = snap.vFlags.dualBoostAuto;
  v.dualBoostAutoArm = snap.vFlags.dualBoostAutoArm;
  v.nitroSeamlessRequest = snap.vFlags.nitroSeamlessRequest;
  v.giantObstacleLowHit = snap.vFlags.giantObstacleLowHit;

  Object.assign(st, snap.vState, {
    right: st.right, forward: st.forward, up: st.up, visualScale: st.visualScale, wheelCompression: st.wheelCompression,
  });
  copyVec(st.right, snap.vState.right);
  copyVec(st.forward, snap.vState.forward);
  copyVec(st.up, snap.vState.up);
  copyVec(st.visualScale, snap.vState.visualScale);
  for (let k = 0; k < 4; k++) st.wheelCompression[k] = snap.vState.wheelCompression[k];

  v.clock.lastMs = snap.clock.lastMs;
  v.clock.rhythmAccumulator = snap.clock.rhythmAccumulator;
  v.clock.rhythmEnabled = snap.clock.rhythmEnabled;
  v.clock.rhythmTick = snap.clock.rhythmTick;
  v.clock.pendingRhythmPreviousMs = snap.clock.pendingRhythmPreviousMs;
  v.clock.slicesBuffer.length = 0; v.clock.slicesBuffer.push(...snap.clock.slicesBuffer);

  for (let k = 0; k < 4; k++) {
    w.hit[k] = snap.wheels.hit[k];
    copyVec(w.normals[k], snap.wheels.normals[k]);
    w.compression[k] = snap.wheels.compression[k];
    w.compressionDelta[k] = snap.wheels.compressionDelta[k];
  }
  copyVec(w.averageNormal, snap.wheels.averageNormal);
  copyVec(w.surfaceVelocity, snap.wheels.surfaceVelocity);
  w.roadDescriptor = snap.wheels.roadDescriptor;
  copyVec(w.auxiliaryDirection, snap.wheels.auxiliaryDirection);
  w.grounded = snap.wheels.grounded;
  w.obstacleRayHit = snap.wheels.obstacleRayHit;

  copyVec(c.previousPosition, snap.coord.previousPosition);
  c.pendingWarpNextRailLanding = snap.coord.pendingWarpNextRailLanding;
  c.schedule.nowMs = snap.coord.schedule.nowMs;
  c.schedule.elapsedMs = snap.coord.schedule.elapsedMs;
  c.schedule.rhythmTick = snap.coord.schedule.rhythmTick;
  c.schedule.slicesMs.length = 0; c.schedule.slicesMs.push(...snap.coord.schedule.slicesMs);
  Object.assign(c.route, snap.coord.route);

  kb.restore(snap.kb);
  anim.stateValue = snap.anim.stateValue;
  anim.sequenceBound = snap.anim.sequenceBound;
  anim.enteredAt = snap.anim.enteredAt;
  anim.durationOverride = snap.anim.durationOverride;
}

export async function createFastSim({ vehicleId = rider.kart, profile = 'pet800', dualAuto = true } = {}) {
  const config = validateConfig({ trackId: 'village_R01', vehicleId, referenceId: refId, exceedPolicy: true });
  const env = await KartEnvironment.create(config);
  const asset = loadKartAsset(vehicleId);
  const { dimensions, visual } = asset.meta.physics;
  env.vehicle.collisionShape.rawHalfWidth = dimensions.rawHalfWidth;
  env.vehicle.collisionShape.rawHalfLength = dimensions.rawHalfLength;
  Object.assign(env.vehicle.tuning, visual);
  const patch = getProfilePatch(profile);
  const baseTuning = { ...env.vehicle.tuning };
  Object.assign(env.vehicle.tuning, patch);
  const road = course(env.track.route);

  const sharedAnimClips = asset.clips.map(b => b && readKartSequence(b));

  function runSequence(keys, { startOffset = 0, captureTrace = false, stopAtGate = null, maxTicks = keys.length, checkpoint = null, saveCheckpointAt = null } = {}) {
    const v = env.vehicle;
    const raceClock = new TimeAttackLifecycle();
    const kb = createCloneableKeyboardInput();
    const anim = new KartBodyAnimation(sharedAnimClips, { nodes: new Map() });
    const host = { animation: anim, visual: asset.meta.bodyAnimation };

    let prevAudio = 0;
    let firstReleaseMs = null;
    let releases = [];
    let gains = [];
    let shortBoosts = [];
    let driftStarts = [];
    let exActivations = [];
    let prevExActive = false;
    let maxGaugeSeen = 0;
    let totalGaugeProduced = 0;
    let prevSlots = 0;
    let trace = captureTrace ? [] : null;
    let startIndex = 0;
    let savedCheckpoint = null;

    if (checkpoint && checkpoint.startOffset === startOffset && keys.length >= checkpoint.ticks) {
      Object.assign(v.tuning, baseTuning, patch);
      v.runtime.liveForwardAccel = v.tuning.forwardAccel;
      v.runtime.liveDragFactor = v.tuning.dragFactor;
      restoreSimState(env, v, kb, anim, checkpoint.state);
      raceClock.startAtMs = checkpoint.raceClockStartAtMs;
      prevAudio = checkpoint.state.prevAudio;
      firstReleaseMs = checkpoint.state.firstReleaseMs;
      releases = checkpoint.state.releases.slice();
      gains = checkpoint.state.gains.slice();
      shortBoosts = checkpoint.state.shortBoosts.slice();
      driftStarts = checkpoint.state.driftStarts.slice();
      exActivations = checkpoint.state.exActivations.slice();
      prevExActive = checkpoint.state.prevExActive;
      maxGaugeSeen = checkpoint.state.maxGaugeSeen;
      totalGaugeProduced = checkpoint.state.totalGaugeProduced;
      prevSlots = checkpoint.state.prevSlots;
      if (captureTrace && checkpoint.trace) trace = checkpoint.trace.slice();
      startIndex = checkpoint.ticks;
    } else {
      env.reset(startOffset);
      Object.assign(v.tuning, baseTuning, patch);
      v.runtime.liveForwardAccel = v.tuning.forwardAccel;
      v.runtime.liveDragFactor = v.tuning.dragFactor;
      v.setDualBoostAuto(dualAuto);
      raceClock.startAtMs = env.now;
      anim.reset(env.now);
    }

    const slots = () => v.timeAttackSpeedSlots().filter(s => s >= 0).length;

    const send = (cmd, st) => {
      const beforeUse = cmd.kind === 'use-item-or-booster' ? slots() : 0;
      const beforeDecay = cmd.kind === 'drift-start' ? v.runtime.driftDecay : 0;
      const shortWin = cmd.kind === 'forward-down' && v.runtime.driftLifecycleB50 > 0;
      v.handleDrivingCommand(cmd, st);
      if (shortWin && v.runtime.physicsState === 2 && v.runtime.driftLifecycleB50 === 0) {
        shortBoosts.push(env.elapsed);
      }
      if (cmd.kind === 'drift-start') {
        const outcome = beforeDecay > 0 ? 'cooldown' : v.runtime.delayedDriftRequest ? 'pending' : 'accepted';
        driftStarts.push({ ms: env.elapsed, dir: cmd.direction, outcome });
      }
      if (cmd.kind === 'use-item-or-booster' && slots() < beforeUse) {
        const ms = env.elapsed + 16;
        if (firstReleaseMs === null) firstReleaseMs = ms;
        releases.push(ms);
      }
      if ((cmd.kind === 'forward-down' || cmd.kind === 'forward-up') && raceClock.isStartBoosterWindow(env.now)) {
        v.startRaceBooster();
      }
    };

    let gateHit = null;
    let prevX = v.body.position.x, prevZ = v.body.position.z;

    const n = Math.min(keys.length, maxTicks);
    for (let i = startIndex; i < n; i++) {
      const entry = keys[i];
      const input = kb.apply(entry, send);
      env.now += 16;
      env.elapsed += 16;
      env.steps++;
      env.coordinator.run(env.now, input);

      const ai = v.consumeKartAnimationInput();
      if (ai) updateGhostVisualAnimation(host, env.now, ai.physicsState, ai.dualMode, ai.displaySpeedKmh);
      else anim.updateCurrentState(env.now);
      const audio = v.audioState();
      if (audio !== prevAudio && audio === 10 && v.dualBoosterMode() === 3 && asset.dualUse) anim.enterDualUse();
      prevAudio = audio;
      v.setAnimationSlot(anim.state);

      const beforeRefill = slots();
      if (v.updateModeInventory() && slots() > beforeRefill) {
        gains.push(env.elapsed);
        totalGaugeProduced += 1;
      }

      const b = v.body, u = b.linearVelocity, rt = v.runtime;
      const kph = Math.hypot(u.x, u.z) * 3.6;
      const yaw = Math.atan2(b.forward.x, b.forward.z);
      const move = kph > 1 ? Math.atan2(u.x, u.z) : yaw;
      const slip = WRAP(yaw - move);
      const gauge = v.mainGaugeRatio();
      const pendingRatio = v.tuning.driftMaxGauge > 0
        ? Math.min(1, (rt.committedGauge + rt.pendingGauge) / v.tuning.driftMaxGauge)
        : gauge;
      const stock = slots();
      if (gauge > maxGaugeSeen) maxGaugeSeen = gauge;
      prevSlots = stock;
      const exInfo = v.timeAttackTachometerExceed();
      const exGauge = v.timeAttackTachometerGauges();
      const exActive = !!exInfo.active;
      const exUsable = !!exInfo.usable;
      const exRatio = exGauge.instantRatio ?? 0;
      if (exActive && !prevExActive) exActivations.push(env.elapsed);
      prevExActive = exActive;

      if (captureTrace) {
        trace.push({
          tick: i + 1,
          ms: env.elapsed,
          x: b.position.x,
          z: b.position.z,
          y: b.position.y,
          vx: u.x,
          vz: u.z,
          kph,
          yaw,
          move,
          slip,
          slipDeg: slip * DEG,
          yawRate: b.angularVelocity.y,
          localFwd: rt.localForwardSpeed,
          localRight: rt.localRightSpeed,
          activeDrift: !!rt.activeDrift,
          oneSubstepDrift: !!rt.oneSubstepDrift,
          driftDecay: rt.driftDecay,
          driftGaugeWindow: !!rt.driftGaugeWindow,
          canShortBoost: rt.driftLifecycleB50 > 0,
          physicsState: rt.physicsState,
          dualMode: v.dualBoosterMode(),
          stateRemainingMs: rt.stateRemainingMs,
          gauge,
          pendingRatio,
          stock,
          exActive,
          exUsable,
          exRatio,
          crashes: rt.resultCrashCount,
          key: entry,
        });
      }

      if (saveCheckpointAt !== null && i + 1 === saveCheckpointAt) {
        savedCheckpoint = {
          ticks: i + 1,
          startOffset,
          raceClockStartAtMs: raceClock.startAtMs,
          trace: captureTrace ? trace.slice() : null,
          state: captureSimState(env, v, kb, anim, {
            prevAudio, firstReleaseMs,
            releases: releases.slice(), gains: gains.slice(), shortBoosts: shortBoosts.slice(),
            driftStarts: driftStarts.slice(), exActivations: exActivations.slice(),
            prevExActive, maxGaugeSeen, totalGaugeProduced, prevSlots,
          }),
        };
      }

      if (stopAtGate && !gateHit) {
        const hit = stopAtGate(prevX, prevZ, b.position.x, b.position.z, env.elapsed - 16, env.elapsed, env.coordinator.route.distance);
        if (hit) {
          gateHit = {
            ...hit,
            tick: i + 1,
            stepMs: env.elapsed,
            kph,
            yaw,
            slipDeg: slip * DEG,
            gauge,
            stock,
            physicsState: rt.physicsState,
            dualMode: v.dualBoosterMode(),
            crashes: rt.resultCrashCount,
          };
          break;
        }
      }
      prevX = b.position.x;
      prevZ = b.position.z;
    }

    const b = v.body, u = b.linearVelocity, rt = v.runtime;
    const kph = Math.hypot(u.x, u.z) * 3.6;
    const yaw = Math.atan2(b.forward.x, b.forward.z);
    const move = kph > 1 ? Math.atan2(u.x, u.z) : yaw;
    const slip = WRAP(yaw - move);

    return {
      ticks: env.steps,
      elapsedMs: env.elapsed,
      crashes: rt.resultCrashCount,
      gateHit,
      checkpoint: savedCheckpoint,
      end: {
        x: b.position.x,
        z: b.position.z,
        y: b.position.y,
        vx: u.x,
        vz: u.z,
        kph,
        yaw,
        move,
        slip,
        slipDeg: slip * DEG,
        yawRate: b.angularVelocity.y,
        activeDrift: !!rt.activeDrift,
        oneSubstepDrift: !!rt.oneSubstepDrift,
        canShortBoost: rt.driftLifecycleB50 > 0,
        physicsState: rt.physicsState,
        dualMode: v.dualBoosterMode(),
        stateRemainingMs: rt.stateRemainingMs,
        gauge: v.mainGaugeRatio(),
        pendingRatio: v.tuning.driftMaxGauge > 0
          ? Math.min(1, (rt.committedGauge + rt.pendingGauge) / v.tuning.driftMaxGauge)
          : v.mainGaugeRatio(),
        stock: slots(),
        exActive: !!v.timeAttackTachometerExceed().active,
        exUsable: !!v.timeAttackTachometerExceed().usable,
        exRatio: v.timeAttackTachometerGauges().instantRatio ?? 0,
        routeDistance: env.coordinator.route.distance,
        lap: env.coordinator.route.lap,
        progress: env.courseProgress(),
      },
      events: { gains, releases, shortBoosts, driftStarts, exActivations, firstReleaseMs, totalGaugeProduced },
      trace,
    };
  }

  function buildCheckpoint(prefixKeys, { startOffset = 0 } = {}) {
    const out = runSequence(prefixKeys, { startOffset, captureTrace: true, saveCheckpointAt: prefixKeys.length });
    return out.checkpoint;
  }

  return { config, env, road, vehicleId, profile, patch, dualAuto, runSequence, buildCheckpoint };
}

/** Verify fastSim matches official createKeyboardDrive bit-for-bit on position & state. */
export async function verifyExactParity(keys, { vehicleId = rider.kart, profile = 'pet800', dualAuto = true, startOffset = 0, endStation = null, refSource = 'i5gs' } = {}) {
  const sim = await createFastSim({ vehicleId, profile, dualAuto });
  const ref = endStation !== null ? buildReferenceProfile(sim.road, endStation, { refSource }) : null;
  const fast = sim.runSequence(keys, {
    startOffset,
    captureTrace: true,
    ...(ref ? { stopAtGate: (x0, z0, x1, z1, t0, t1, dist) => ref.gate.detect(x0, z0, x1, z1, t0, t1, dist) } : {}),
  });

  const drive = await createKeyboardDrive(sim.config, { startBoosterWindow: true, startOffset });
  Object.assign(drive.env.vehicle.tuning, sim.patch);
  drive.env.vehicle.runtime.liveForwardAccel = drive.env.vehicle.tuning.forwardAccel;
  drive.env.vehicle.runtime.liveDragFactor = drive.env.vehicle.tuning.dragFactor;
  drive.env.vehicle.setDualBoostAuto(dualAuto);
  const runLen = fast.ticks;
  for (let i = 0; i < runLen; i++) drive.tick(keys[i]);
  const snap = drive.snapshot(true);

  const b = drive.env.vehicle.body;
  const posDiff = Math.hypot(b.position.x - fast.end.x, b.position.y - fast.end.y, b.position.z - fast.end.z);
  const velDiff = Math.hypot(b.linearVelocity.x - fast.end.vx, b.linearVelocity.z - fast.end.vz);
  assert.ok(posDiff < 1e-6, `FastSim vs createKeyboardDrive pos mismatch: ${posDiff}`);
  assert.ok(velDiff < 1e-6, `FastSim vs createKeyboardDrive vel mismatch: ${velDiff}`);
  assert.equal(drive.env.vehicle.runtime.resultCrashCount, fast.crashes, 'Crash count mismatch');
  assert.deepEqual(snap.stockEvents.gains, fast.events.gains, 'Stock gains mismatch');
  assert.deepEqual(snap.stockEvents.releases, fast.events.releases, 'Stock releases mismatch');
  assert.deepEqual(snap.shortBoostActivations, fast.events.shortBoosts, 'Short boost mismatch');
  return { fast, snapshot: snap, drive, keys: keys.slice(0, runLen) };
}

/** Make a spatial gate crossing detector at cumulative track station (supports Lap 1 & Lap 2 up to finish). */
export function makeGate(road, station, maxDist = 42) {
  const lapLen = road.length;
  const localStation = ((station % lapLen) + lapLen) % lapLen;
  // route.distance runs at ~0.905x station; 0.78x - 250 gives generous margin while cleanly separating Lap 1 vs Lap 2!
  const minDist = station > 220 ? Math.max(0, station * 0.78 - 250) : -Infinity;
  const g = road.sample(localStation);
  const tA = road.sample(localStation + 2);
  const tB = road.sample(localStation - 2);
  const tx = tA.x - tB.x, tz = tA.z - tB.z;
  const norm = Math.hypot(tx, tz) || 1;
  const nx = tx / norm, nz = tz / norm;
  const signed = (x, z) => (x - g.x) * nx + (z - g.z) * nz;
  return {
    station,
    localStation,
    minDist,
    x: g.x,
    z: g.z,
    nx,
    nz,
    signed,
    detect(x0, z0, x1, z1, t0, t1, curDist = null) {
      if (curDist !== null && curDist < minDist) return null;
      if (Math.hypot(x1 - g.x, z1 - g.z) > maxDist) return null;
      const u = signed(x0, z0), v = signed(x1, z1);
      if (u < 0 && v >= 0) {
        const frac = -u / (v - u);
        return {
          ms: t0 + frac * (t1 - t0),
          x: x0 + frac * (x1 - x0),
          z: z0 + frac * (z1 - z0),
        };
      }
      return null;
    },
  };
}

/**
 * Build dense arc-length-indexed reference trajectory from i5gs KSV.
 * Supports arbitrary cumulative station across Lap 1 (0..3771.5m) and Lap 2 (3771.5..7543m).
 */
export function buildReferenceProfile(road, endStation = corners[1].start, { refSource = 'i5gs' } = {}) {
  const src = refSource === 'wr00' ? loadWr00RefData() : { frames, laps, hash: refHash };
  const startMs = src.laps[0].startMs; // 7000
  const lapLen = road.length;
  const isLap2Finish = endStation >= lapLen * 2 - 15;
  const targetStation = isLap2Finish ? lapLen * 2 : endStation;
  const gate = makeGate(road, targetStation);
  const lapFrames = src.frames.filter(f => f[0] >= startMs && f[0] <= src.laps[1].finishMs + 2500);

  // Locate gate crossing in KSV (respecting Lap 1 vs Lap 2 timing window!)
  const minKsvMs = targetStation >= lapLen * 2 - 15
    ? src.laps[1].finishMs - 1500
    : targetStation >= lapLen + 80
      ? src.laps[0].finishMs
      : targetStation >= lapLen - 80
        ? src.laps[0].finishMs - 1500
        : startMs;
  let gateIdx = -1;
  let endKsvMs = null;
  let gatePos = null;
  for (let i = 1; i < lapFrames.length; i++) {
    if (lapFrames[i][0] < minKsvMs) continue;
    const hit = gate.detect(lapFrames[i - 1][1], lapFrames[i - 1][2], lapFrames[i][1], lapFrames[i][2], lapFrames[i - 1][0], lapFrames[i][0]);
    if (hit) {
      gateIdx = i;
      endKsvMs = hit.ms;
      gatePos = { x: hit.x, z: hit.z };
      break;
    }
  }
  assert.ok(gateIdx > 0, `Could not find KSV gate crossing at station ${endStation}`);

  // Build 100ms raw samples up to 1.5s past gate for smooth lookahead
  const maxIdx = Math.min(lapFrames.length - 2, gateIdx + 15);
  const raw = [];
  let arc = 0;
  for (let i = 0; i <= maxIdx; i++) {
    const f = lapFrames[i];
    const prev = i > 0 ? lapFrames[i - 1] : f;
    const next = lapFrames[i + 1];
    if (i > 0) arc += Math.hypot(f[1] - prev[1], f[2] - prev[2]);
    // Central difference velocity for interior frames
    const vPrev = i > 0 ? lapFrames[i - 1] : f;
    const dt = (next[0] - vPrev[0]) / 1000;
    const vx = (next[1] - vPrev[1]) / dt;
    const vz = (next[2] - vPrev[2]) / dt;
    const speedMs = Math.hypot(vx, vz);
    const kph = speedMs * 3.6;
    const yaw = refBodyYaw(f);
    const move = speedMs > 1 ? Math.atan2(vx, vz) : yaw;
    const slip = WRAP(yaw - move);
    const st = f[8];
    const low3 = st & 7;
    const drifting = !!(st & 128);
    const startBoost = low3 === 7;
    const normalNitro = low3 === 1;
    const dualReady = !!(st & 0x1000);
    const dualActive = !!(st & 0x2000);
    const anyNitro = normalNitro || dualActive;
    const exActive = !!(st & 0x8000);
    raw.push({
      ksvMs: f[0],
      raceMs: f[0] - startMs,
      arc,
      x: f[1],
      z: f[2],
      y: f[3],
      vx,
      vz,
      tx: speedMs > 0.1 ? vx / speedMs : 0,
      tz: speedMs > 0.1 ? vz / speedMs : -1,
      kph,
      yaw,
      move,
      slip,
      slipDeg: slip * DEG,
      status: st,
      drifting,
      startBoost,
      normalNitro,
      dualReady,
      dualActive,
      anyNitro,
      exActive,
    });
  }

  // Subsample into ~20ms dense points for fast projection
  const dense = [];
  for (let i = 0; i < raw.length - 1; i++) {
    const a = raw[i], b = raw[i + 1];
    for (let k = 0; k < 5; k++) {
      const u = k / 5;
      const yaw = WRAP(a.yaw + WRAP(b.yaw - a.yaw) * u);
      const move = WRAP(a.move + WRAP(b.move - a.move) * u);
      const slip = WRAP(a.slip + WRAP(b.slip - a.slip) * u);
      const vx = a.vx + (b.vx - a.vx) * u;
      const vz = a.vz + (b.vz - a.vz) * u;
      const spd = Math.hypot(vx, vz) || 1;
      dense.push({
        idx: dense.length,
        ksvMs: a.ksvMs + (b.ksvMs - a.ksvMs) * u,
        raceMs: a.raceMs + (b.raceMs - a.raceMs) * u,
        arc: a.arc + (b.arc - a.arc) * u,
        x: a.x + (b.x - a.x) * u,
        z: a.z + (b.z - a.z) * u,
        y: a.y + (b.y - a.y) * u,
        vx,
        vz,
        tx: vx / spd,
        tz: vz / spd,
        kph: a.kph + (b.kph - a.kph) * u,
        yaw,
        move,
        slip,
        slipDeg: slip * DEG,
        drifting: u < 0.5 ? a.drifting : b.drifting,
        startBoost: u < 0.5 ? a.startBoost : b.startBoost,
        normalNitro: u < 0.5 ? a.normalNitro : b.normalNitro,
        dualActive: u < 0.5 ? a.dualActive : b.dualActive,
        anyNitro: u < 0.5 ? a.anyNitro : b.anyNitro,
        exActive: u < 0.5 ? a.exActive : b.exActive,
      });
    }
  }
  dense.push({ idx: dense.length, ...raw.at(-1) });
  // Precompute O(1) nearDrift flag: true when i5gs drifts or |slip| > 12° within [-8m, +55m]
  for (let i = 0; i < dense.length; i++) {
    let nd = false;
    const a = dense[i].arc;
    for (let j = Math.max(0, i - 10); j < dense.length && dense[j].arc <= a + 55; j++) {
      if (dense[j].arc >= a - 8 && (dense[j].drifting || Math.abs(dense[j].slipDeg) > 12)) { nd = true; break; }
    }
    dense[i].nearDrift = nd;
  }

  // Interpolate exact gate arc length
  const gA = raw[gateIdx - 1], gB = raw[gateIdx];
  const gFrac = (endKsvMs - gA.ksvMs) / (gB.ksvMs - gA.ksvMs);
  const gateArc = gA.arc + gFrac * (gB.arc - gA.arc);
  const gateKph = gA.kph + gFrac * (gB.kph - gA.kph);

  // Detect nitro onset events in this segment (normalNitro rising edge after startBoost or dualActive -> normalNitro transition!)
  const nitroOnsets = [];
  const exOnsets = [];
  for (let i = 1; i < raw.length; i++) {
    const prev = raw[i - 1], cur = raw[i];
    if (cur.normalNitro && !prev.normalNitro && cur.ksvMs <= endKsvMs + 300) {
      nitroOnsets.push({ ksvMs: cur.ksvMs, raceMs: cur.raceMs, arc: cur.arc, x: cur.x, z: cur.z });
    }
    if (cur.exActive && !prev.exActive && cur.ksvMs <= endKsvMs + 300) {
      exOnsets.push({ ksvMs: cur.ksvMs, raceMs: cur.raceMs, arc: cur.arc, x: cur.x, z: cur.z });
    }
  }

  function projectMonotonic(x, z, hintIdx = 0) {
    const lo = Math.max(0, hintIdx - 8);
    const hi = Math.min(dense.length - 1, hintIdx + 120);
    let bestIdx = lo;
    let bestD2 = Infinity;
    for (let i = lo; i <= hi; i++) {
      const p = dense[i];
      const dx = x - p.x, dz = z - p.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestIdx = i;
      }
    }
    const p = dense[bestIdx];
    const dx = x - p.x, dz = z - p.z;
    const along = dx * p.tx + dz * p.tz;
    const lat = dx * p.tz - dz * p.tx;
    return {
      idx: bestIdx,
      point: p,
      arc: p.arc + along,
      dist: Math.sqrt(bestD2),
      lat,
      nearDrift: !!p.nearDrift,
    };
  }

  function projectTraceEnd(trace) {
    let hint = 0;
    let start = 0;
    for (let i = trace.length - 1; i >= 0; i--) {
      if (trace[i]._proj) { hint = trace[i]._proj.idx; start = i + 1; break; }
    }
    let last = start > 0 ? trace[start - 1]._proj : null;
    for (let i = start; i < trace.length; i++) {
      last = projectMonotonic(trace[i].x, trace[i].z, hint);
      hint = last.idx;
    }
    return last ?? projectMonotonic(dense[0].x, dense[0].z, 0);
  }

  return {
    hash: refHash,
    startMs,
    endStation,
    endKsvMs,
    segmentMs: endKsvMs - startMs,
    gate,
    gateArc,
    gatePos,
    gateKph,
    nitroOnsets,
    exOnsets,
    raw,
    dense,
    projectMonotonic,
    projectTraceEnd,
  };
}

/**
 * Evaluate how closely a traced simulation matches i5gs across all physical dimensions.
 */
export function evaluateFidelity(result, ref) {
  const trace = result.trace;
  assert.ok(trace && trace.length > 0, 'evaluateFidelity requires captureTrace: true');

  let hint = 0;
  let posErrSq = 0, latAbs = 0, spdAbs = 0, yawAbs = 0, slipAbs = 0;
  let driftInter = 0, driftUnion = 0;
  let nitroMatch = 0, nitroTotal = 0;
  let dualMatch = 0, dualTotal = 0;
  const simSlips = [], refSlips = [];
  let maxArc = 0;
  let maxPosErr = 0;
  let nSamples = 0;

  // Spatial checkpoints at key reference clocks
  const checkpointClocks = ref.raw
    .filter(r => r.ksvMs <= ref.endKsvMs + 50 && r.raceMs % 400 === 0 && r.raceMs > 0)
    .map(r => r.ksvMs);
  const checkpoints = [];
  let nextCp = 0;

  for (const s of trace) {
    const proj = s._proj ?? ref.projectMonotonic(s.x, s.z, hint);
    hint = proj.idx;
    if (proj.arc > maxArc) maxArc = proj.arc;
    if (proj.arc > ref.gateArc + 2) break;

    const p = proj.point;
    nSamples++;
    posErrSq += proj.dist * proj.dist;
    if (proj.dist > maxPosErr) maxPosErr = proj.dist;
    latAbs += Math.abs(proj.lat);
    spdAbs += Math.abs(s.kph - p.kph);
    yawAbs += Math.abs(WRAP(s.yaw - p.yaw)) * DEG;
    slipAbs += Math.abs(WRAP(s.slip - p.slip)) * DEG;
    simSlips.push(s.slipDeg);
    refSlips.push(p.slipDeg);

    const simDrifting = s.activeDrift || s.oneSubstepDrift || Math.abs(s.slipDeg) > 18;
    if (simDrifting && p.drifting) driftInter++;
    if (simDrifting || p.drifting) driftUnion++;

    const simNitro = s.physicsState === 3 || s.physicsState === 4 || s.physicsState === 10;
    const simDual = s.physicsState === 10;
    if (p.anyNitro || simNitro) {
      nitroTotal++;
      if (p.anyNitro === simNitro) nitroMatch++;
    }
    if (p.dualActive || simDual) {
      dualTotal++;
      if (p.dualActive === simDual) dualMatch++;
    }

    while (nextCp < checkpointClocks.length && p.ksvMs >= checkpointClocks[nextCp]) {
      checkpoints.push({
        ksvMs: checkpointClocks[nextCp],
        refRaceMs: p.raceMs,
        simMs: s.ms,
        lagMs: s.ms - p.raceMs,
        posErr: proj.dist,
        simKph: s.kph,
        refKph: p.kph,
        simSlip: s.slipDeg,
        refSlip: p.slipDeg,
        gauge: s.gauge,
        stock: s.stock,
        state: s.physicsState,
      });
      nextCp++;
    }
  }

  // Pearson correlation of signed slip angle
  let slipCorr = 0;
  if (simSlips.length > 5) {
    const mS = simSlips.reduce((a, b) => a + b, 0) / simSlips.length;
    const mR = refSlips.reduce((a, b) => a + b, 0) / refSlips.length;
    let num = 0, dS = 0, dR = 0;
    for (let i = 0; i < simSlips.length; i++) {
      const a = simSlips[i] - mS, b = refSlips[i] - mR;
      num += a * b; dS += a * a; dR += b * b;
    }
    slipCorr = (dS > 1e-6 && dR > 1e-6) ? num / Math.sqrt(dS * dR) : 0;
  }

  const posRmse = Math.sqrt(posErrSq / Math.max(1, nSamples));
  const latMae = latAbs / Math.max(1, nSamples);
  const speedMae = spdAbs / Math.max(1, nSamples);
  const yawMae = yawAbs / Math.max(1, nSamples);
  const slipMae = slipAbs / Math.max(1, nSamples);
  const driftIoU = driftUnion > 0 ? driftInter / driftUnion : 1;
  const nitroAlign = nitroTotal > 0 ? nitroMatch / nitroTotal : 0;
  const dualAlign = dualTotal > 0 ? dualMatch / dualTotal : 0;

  const finished = !!result.gateHit;
  const timeMs = finished ? result.gateHit.ms : null;
  const timeGapMs = finished ? timeMs - ref.segmentMs : null;
  const timeRatioPct = finished ? (ref.segmentMs / timeMs) * 100 : (maxArc / ref.gateArc) * 100;
  const exitKph = finished ? result.gateHit.kph : result.end.kph;
  const exitStock = finished ? result.gateHit.stock : result.end.stock;
  const exitGauge = finished ? result.gateHit.gauge : result.end.gauge;

  return {
    finished,
    crashes: result.crashes,
    timeMs,
    refMs: ref.segmentMs,
    timeGapMs,
    timeRatioPct,
    exitKph,
    refExitKph: ref.gateKph,
    exitStock,
    exitGauge,
    posRmse,
    maxPosErr,
    latMae,
    speedMae,
    yawMae,
    slipMae,
    slipCorr,
    driftIoU,
    nitroAlign,
    dualAlign,
    progressPct: Math.min(100, (maxArc / ref.gateArc) * 100),
    events: result.events,
    checkpoints,
  };
}

/**
 * Pure-pursuit + slip-aware rollout heuristic used ONLY for lookahead evaluation
 * during beam search (not as the final hardcoded controller — all output keys are raw masks).
 */
export function guideMaskForState(end, ref, hintIdx, { wantNitro = true } = {}) {
  const proj = ref.projectMonotonic(end.x, end.z, hintIdx);
  const targetIdx = Math.min(ref.dense.length - 1, proj.idx + 14);
  const tgt = ref.dense[targetIdx];
  const desired = Math.atan2(tgt.x - end.x, tgt.z - end.z);
  const err = WRAP(desired - end.move);
  let mask = 1; // W
  if (err > 0.04) mask |= 4; // L (in KartSim keyboardInput: bit 4 = SteerLeft -> increases yaw/heading angle)
  else if (err < -0.04) mask |= 8; // R
  if (wantNitro && end.stock > 0 && end.physicsState === 0 && proj.point.anyNitro) mask |= 32;
  return { mask, proj };
}

/**
 * Compute steering bit direction check:
 * Note on KartSim coordinate conventions:
 * forward=(sin(yaw), cos(yaw)), moving along -Z has yaw = PI (180 deg).
 * Let's verify steer bit 4 (L) vs bit 8 (R) visually in simulation; the solver tests BOTH L and R symmetrically.
 */

// Candidate macro-actions for beam search expansion (all 100% native keyboard masks)
export const BASE_ACTIONS = [
  1,          // W
  1 | 4,      // W+L
  1 | 8,      // W+R
  1 | 4 | 16, // W+L+Shift
  1 | 8 | 16, // W+R+Shift
  1 | 16,     // W+Shift (neutral drift)
  4 | 16,     // L+Shift (coast)
  8 | 16,     // R+Shift (coast)
  4,          // L (coast)
  8,          // R (coast)
  0,          // coast (for short-boost tap)
  2 | 4,      // S+L (brake)
  2 | 8,      // S+R (brake)
];

/**
 * Score a partial or complete trajectory against i5gs reference.
 * Lower score is better.
 */
export function scoreTrajectory(result, ref, {
  targetEndArc = ref.gateArc,
  requireStockAtEnd = 1,
  maxAllowedSlipDeg = 76,
  onsetArcSlack = 18,
  exactManeuver = false,
  scoreStartIdx = 0,
  vehicleId = rider.kart,
  weights = {},
} = {}) {
  const w = {
    crash: 3000,
    lag: exactManeuver ? 2.2 : 2.0,        // ms lag penalty
    pos: exactManeuver ? 14.5 : 11.0,
    maxPos: exactManeuver ? 5.5 : 4.0,
    speed: exactManeuver ? 0.70 : 0.55,    // km/h MAE penalty
    slip: exactManeuver ? 1.35 : 0.85,
    slipExcess: exactManeuver ? 1.1 : 0.0, // guard when |simSlip - refSlip| > 24 deg
    yaw: exactManeuver ? 0.35 : 0.25,
    spin: 12.0,         // anti-spin guard for |slip| > maxAllowedSlipDeg
    nitroMiss: 420,     // missing nitro when ref has nitro
    exMiss: 520,        // missing EX when ref has EX active
    earlyEx: 380,       // discourage burning EX way before reference EX onset
    missedExOnset: 650, // penalty for passing a reference EX onset without activating EX
    earlyNitro: exactManeuver ? 220 : 0,   // discourage skipping Drift 2 by releasing nitro way too early
    gaugeBonus: 520,    // strong reward for building gauge toward upcoming nitro onset
    missedOnset: 340,   // reward hitting reference nitro onsets without inducing straight-line spinouts!
    stockBonus: 420,    // reward for building next nitro tank before corner exit
    oneSubstepBonus: 32,// reward maintaining oneSubstepDrift during high-slip drag drift
    exitAlign: exactManeuver ? 4.5 : 0,    // reward straightening slip toward ref exit slip (~1 deg)
    ...weights,
  };

  if (result.crashes > 0) {
    return 1e6 + result.crashes * w.crash - result.end.progress;
  }

  const trace = result.trace;
  const startIdx = Math.max(0, Math.min(trace.length - 1, scoreStartIdx));
  let hint = startIdx > 0 && trace[startIdx - 1]?._proj ? trace[startIdx - 1]._proj.idx : 0;
  let posSq = 0, maxPos = 0, spdErr = 0, slipErr = 0, slipExc = 0, yawErr = 0, spinExcess = 0, maxAbsSlip = 0;
  let nitroMissFrames = 0, earlyNitroFrames = 0, exMissFrames = 0, earlyExFrames = 0, oneSubstepFrames = 0, dragRefFrames = 0;
  let cancelledNitroMs = 0;
  let n = 0;
  let lastProj = null;

  for (let ti = startIdx; ti < trace.length; ti++) {
    const s = trace[ti];
    if (ti > startIdx) {
      const prev = trace[ti - 1];
      const prevNitro = prev.physicsState === 3 || prev.physicsState === 4 || prev.physicsState === 10;
      const curNitro = s.physicsState === 3 || s.physicsState === 4 || s.physicsState === 10;
      // Releasing W or pressing S during active nitro immediately kills remaining nitro (huge hidden waste!)
      // Exception: on 1449 (318.5 km/h st=2), intentionally overriding st=3/10 into st=2 is a massive speed gain!
      if (prevNitro && !curNitro && !(vehicleId === 1449 && s.physicsState === 2) && (prev.stateRemainingMs || 0) > 120) {
        cancelledNitroMs += prev.stateRemainingMs;
      }
    }
    const proj = s._proj ?? ref.projectMonotonic(s.x, s.z, hint);
    hint = proj.idx;
    lastProj = proj;
    if (proj.arc > ref.gateArc + 2) break;
    const p = proj.point;
    n++;
    posSq += proj.dist * proj.dist;
    if (proj.dist > maxPos) maxPos = proj.dist;
    spdErr += Math.abs(s.kph - p.kph);
    const sDiff = Math.abs(WRAP(s.slip - p.slip)) * DEG;
    slipErr += sDiff;
    if (sDiff > 24) slipExc += (sDiff - 24);
    yawErr += Math.abs(WRAP(s.yaw - p.yaw)) * DEG;
    const absSlip = Math.abs(s.slipDeg);
    if (absSlip > maxAbsSlip) maxAbsSlip = absSlip;
    if (absSlip > maxAllowedSlipDeg) spinExcess += absSlip - maxAllowedSlipDeg;

    const simNitro = s.physicsState === 3 || s.physicsState === 4 || s.physicsState === 10 || (vehicleId === 1449 && s.physicsState === 2);
    if (p.anyNitro && !simNitro) nitroMissFrames++;
    if (!p.anyNitro && simNitro && proj.arc < (ref.nitroOnsets[0]?.arc ?? 170) - 18) earlyNitroFrames++;
    if (p.exActive && !s.exActive) exMissFrames++;
    if (!p.exActive && s.exActive) {
      const nearAnyEx = (ref.exOnsets ?? []).some(e => proj.arc >= e.arc - 14 && proj.arc <= e.arc + 42);
      if (!nearAnyEx) earlyExFrames++;
    }
    if (Math.abs(p.slipDeg) > 45) {
      dragRefFrames++;
      if (s.oneSubstepDrift) oneSubstepFrames++;
    }
  }

  const posRmse = Math.sqrt(posSq / Math.max(1, n));
  const meanSpd = spdErr / Math.max(1, n);
  const meanSlip = slipErr / Math.max(1, n);
  const meanSlipExc = slipExc / Math.max(1, n);
  const meanYaw = yawErr / Math.max(1, n);

  const curArc = lastProj ? lastProj.arc : 0;
  const curRefMs = lastProj ? lastProj.point.raceMs : 0;
  const lagMs = result.gateHit
    ? (result.gateHit.ms - ref.segmentMs)
    : (result.elapsedMs - curRefMs);

  const curGauge = Math.max(result.end.gauge ?? 0, result.end.pendingRatio ?? 0);
  const committedGauge = result.end.gauge ?? 0;
  const releasesCount = result.events.releases.length;
  const totalNitroEarned = releasesCount + result.end.stock + committedGauge * 0.7 + curGauge * 0.3;

  let score = 0;
  score += w.lag * lagMs;
  score += w.pos * posRmse;
  score += w.maxPos * Math.max(0, maxPos - 1.5);
  score += w.speed * meanSpd;
  score += w.slip * meanSlip;
  score += w.slipExcess * meanSlipExc;
  score += w.yaw * meanYaw;
  score += w.spin * (spinExcess / Math.max(1, n));
  if (maxAbsSlip > 105) {
    score += 250000 + (maxAbsSlip - 105) * 1000; // hard guard: never spin backwards on straights!
  }
  score += w.nitroMiss * (nitroMissFrames / Math.max(1, n));
  score += cancelledNitroMs * 1.4; // hard penalty against accidentally releasing W and killing active nitro!
  score += w.earlyNitro * (earlyNitroFrames / Math.max(1, n));
  score += w.exMiss * (exMissFrames / Math.max(1, n));
  score += w.earlyEx * (earlyExFrames / Math.max(1, n));
  if (dragRefFrames > 0) {
    score -= w.oneSubstepBonus * (oneSubstepFrames / dragRefFrames);
  }
  const exCount = result.events.exActivations?.length ?? 0;
  let passedExOnsets = 0;
  for (const e of ref.exOnsets ?? []) {
    if (e.arc <= ref.gateArc - 10 && curArc >= e.arc + 35) passedExOnsets++;
  }
  if (passedExOnsets > exCount) {
    score += w.missedExOnset * (passedExOnsets - exCount);
  }

  // Milestone 1..K: upcoming & passed reference nitro onsets
  let requiredByNow = 0;
  let passedOnsets = 0;
  for (const o of ref.nitroOnsets) {
    if (o.arc <= ref.gateArc + 125) {
      if (curArc >= o.arc - 125) {
        // Linear ramp of required tank fill from 0 at (o.arc - 125) to 1.0 at o.arc
        const frac = Math.min(1, Math.max(0, (curArc - (o.arc - 125)) / 120));
        requiredByNow += frac;
      }
      if (o.arc <= ref.gateArc - 10 && curArc >= o.arc + onsetArcSlack) {
        passedOnsets += 1;
      }
    }
  }

  if (requiredByNow > 0) {
    const deficit = Math.max(0, requiredByNow - totalNitroEarned);
    score += w.gaugeBonus * deficit;
    // Extra bonus when stock is actually settled (committed into slot!) near/at nitro onset
    if (releasesCount + result.end.stock >= Math.floor(requiredByNow + 0.05)) {
      score -= 120;
    }
  }
  if (passedOnsets > releasesCount) {
    score += w.missedOnset * (passedOnsets - releasesCount);
  }

  // Exit nitro tank milestone (for seamless handoff to next bend & straight bridges!)
  const stockRampStart = Math.max(0, ref.gateArc - 340);
  if (requireStockAtEnd > 0 && curArc > stockRampStart) {
    const inSegmentOnsets = ref.nitroOnsets.filter(o => o.arc <= ref.gateArc - 10).length;
    const exitFrac = Math.min(1, Math.max(0, (curArc - stockRampStart) / 310));
    const expectedTotal = inSegmentOnsets + requireStockAtEnd * exitFrac;
    const exitDeficit = Math.max(0, expectedTotal - totalNitroEarned);
    score += w.stockBonus * exitDeficit;
    if (result.gateHit) {
      if (result.gateHit.stock >= requireStockAtEnd) {
        score -= requireStockAtEnd >= 2 ? 420 : 220; // strong clean bonus for banking required tanks!
      } else {
        const missing = Math.max(0, requireStockAtEnd - result.gateHit.stock - result.gateHit.gauge * 0.65);
        score += w.stockBonus * missing * (requireStockAtEnd >= 2 ? 2.4 : 1.5);
      }
    }
  }

  // Forward arc reward for partial beams
  if (!result.gateHit) {
    score -= curArc * 0.45;
  } else {
    score -= targetEndArc * 0.45 + 120;
    score += Math.max(0, ref.gateKph - result.gateHit.kph) * 2.2;
    if (w.exitAlign > 0) {
      score += w.exitAlign * Math.abs(result.gateHit.slipDeg);
    }
  }

  return score;
}
