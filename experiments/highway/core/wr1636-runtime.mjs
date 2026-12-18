import { readFileSync } from 'node:fs';
import { VEHICLES } from '../../../apps/training-lab/src/config.mjs';
import { KartEnvironment } from '../../../apps/training-lab/src/simulator.mjs';
import { exportSimulationKsv } from '../../../apps/training-lab/src/replays.mjs';
import { recordRiderMotion } from '../../../apps/training-lab/src/rendering/rider-motion.mjs';
import { dualWindowRecorder } from '../../../apps/training-lab/src/dual-window.mjs';
import { boostSoundRecorder } from '../../../apps/training-lab/public/boost-audio.js';
import { collisionRecorder } from '../../../apps/training-lab/src/rendering/replay-collision.mjs';
import { nitroRecorder } from '../../../apps/training-lab/src/nitro-inventory.mjs';
import { driftRecorder } from '../../../apps/training-lab/src/rendering/replay-drift.mjs';
import { airRecorder } from '../../../apps/training-lab/src/rendering/replay-air.mjs';
import { wheelRecorder } from '../../../apps/training-lab/src/rendering/wheel-motion.mjs';
import { blurRecorder } from '../../../apps/training-lab/src/rendering/replay-blur.mjs';
import { cameraRecorder } from '../../../apps/training-lab/src/rendering/replay-camera.mjs';
import { DrivingAction, DrivingInputAccumulator } from '../../../KartSim/client/src/input/driving-input.ts';
import { TimeAttackLifecycle } from '../../../KartSim/client/src/timeattack/lifecycle.ts';
import { KartBodyAnimation, readKartSequence } from '../../../KartSim/client/src/generated/vehicle.js?race-air';
import { updateGhostVisualAnimation } from '../../../KartSim/client/src/timeattack/ghost-visual-motion.ts';
import { bundledVehicleSpecCatalog } from '../../../KartSim/client/src/physics/bundled.ts';
import { vehiclePhysicsParameters } from '../../../KartSim/client/src/driving/physics-parameters.ts';

export const WR1636_VEHICLE_ID = 1636;
export const WR1636_TICK_MS = 8;
export const WR1636_SETTLE_MS = 7000;
export const WR1636_TRACK_ID = 'village_R01';

// Canonical 5-state steering mode matching KartSim DrivingInputAccumulator exact key-hold semantics:
// 0: Neutral (L=0, R=0, rs=0)
// 1: Pure Left (L=1, R=0, rs=+1)
// 2: Pure Right (L=0, R=1, rs=-1)
// 3: Overlap Left (L=1, R=1, rs=+1)  -- preserves L+R overlap without triggering drift-stop
// 4: Overlap Right (L=1, R=1, rs=-1) -- preserves L+R overlap without triggering drift-stop
export const STEER_MODE_COUNT = 5;

const clamp = (v, lo = -1, hi = 1) => Math.max(lo, Math.min(hi, v));
const WRAP = a => Math.atan2(Math.sin(a), Math.cos(a));

const VEHICLE_NAMES = {
  1636: 'Light Knight Xun',
  1449: 'Subwoofer V1.',
  1587: 'Shadow Xun',
  1574: 'Shadow Xun',
};

const assetCache = new Map();
export function loadKartAsset(vehicleId = WR1636_VEHICLE_ID) {
  if (assetCache.has(vehicleId)) return assetCache.get(vehicleId);
  const base = new URL('../../../apps/training-lab/public/race-assets/', import.meta.url);
  const meta = JSON.parse(readFileSync(new URL(`kart-${vehicleId}.json`, base), 'utf8'));
  const clips = meta.bodyAnimation?.clips.map(n => n && readFileSync(new URL(n, base))) ?? [];
  const dualUse = !!meta.boosters?.instances.some(i => i.kind === 'boosterDual' && i.family === 'booster');
  const spec = bundledVehicleSpecCatalog().lookup(vehicleId, 7).spec;
  const grade = VEHICLES.find(v => v.id === vehicleId)?.grade ?? 9;
  const vehicleName = VEHICLE_NAMES[vehicleId] || meta.name || `Kart ${vehicleId}`;
  const asset = { vehicleId, vehicleName, grade, meta, clips, dualUse, spec };
  assetCache.set(vehicleId, asset);
  return asset;
}

export function loadKart1636Asset() {
  return loadKartAsset(WR1636_VEHICLE_ID);
}

let cachedBaseEnv = null;
async function getBaseEnv() {
  if (!cachedBaseEnv) {
    cachedBaseEnv = await KartEnvironment.create({ trackId: WR1636_TRACK_ID, vehicleId: WR1636_VEHICLE_ID, laps: 2 });
  }
  return cachedBaseEnv;
}

export function steerModeFromAccumulator(acc) {
  const L = acc.leftHeld, R = acc.rightHeld, rs = acc.rawSteer;
  if (!L && !R) return 0;
  if (L && !R) return 1;
  if (!L && R) return 2;
  return rs >= 0 ? 3 : 4;
}

/**
 * Convert a desired structured action into canonical KartSim DrivingAction edges
 * relative to the current DrivingInputAccumulator state.
 * Preserves exact 8ms physics semantics (start-drift, L+R overlap without drift-stop,
 * short-boost W-tap, manual dual boost, and EX).
 */
export function structuredActionToEdges(acc, act, isFirstTick = false) {
  const edges = [];
  const targetL = act.steerMode === 1 || act.steerMode === 3 || act.steerMode === 4;
  const targetR = act.steerMode === 2 || act.steerMode === 3 || act.steerMode === 4;
  const targetRs = act.steerMode === 0 ? 0 : (act.steerMode === 1 || act.steerMode === 3) ? 1 : -1;
  const targetDrift = !!act.driftHeld;

  // On tick 0, establish steering, forward, and drift in the exact order used by KartSim.
  if (isFirstTick) {
    if (targetL && targetR) {
      if (targetRs > 0) {
        edges.push({ action: DrivingAction.SteerRight, down: true });
        edges.push({ action: DrivingAction.SteerLeft, down: true });
      } else {
        edges.push({ action: DrivingAction.SteerLeft, down: true });
        edges.push({ action: DrivingAction.SteerRight, down: true });
      }
    } else if (targetL) {
      edges.push({ action: DrivingAction.SteerLeft, down: true });
    } else if (targetR) {
      edges.push({ action: DrivingAction.SteerRight, down: true });
    }
    edges.push({ action: DrivingAction.Forward, down: true });
    if (targetDrift) edges.push({ action: DrivingAction.Drift, down: true });
    if (act.boostPulse) {
      edges.push({ action: DrivingAction.UseItemOrBooster, down: true });
      edges.push({ action: DrivingAction.UseItemOrBooster, down: false });
    }
    if (act.exPulse) {
      edges.push({ action: DrivingAction.GaugeState, down: true });
      edges.push({ action: DrivingAction.GaugeState, down: false });
    }
    return edges;
  }

  // Ensure forward stays held (or emits a clean W up+down tap for short boost).
  if (act.shortBoostTap) {
    if (acc.forwardSource > 0) edges.push({ action: DrivingAction.Forward, down: false });
    edges.push({ action: DrivingAction.Forward, down: true });
  } else if (acc.forwardSource === 0) {
    edges.push({ action: DrivingAction.Forward, down: true });
  }

  const curL = acc.leftHeld;
  const curR = acc.rightHeld;
  const curRs = acc.rawSteer;
  const curDrift = acc.rawDriftHeld;

  // 1. Steering transitions FIRST (matching DrivingAction order 0/1 -> 2 -> 4 -> 5 -> 8)
  if (curL !== targetL || curR !== targetR || curRs !== targetRs) {
    // Release keys that should no longer be held
    if (curL && !targetL) edges.push({ action: DrivingAction.SteerLeft, down: false });
    if (curR && !targetR) edges.push({ action: DrivingAction.SteerRight, down: false });

    // Press keys that should now be held, ordering so the last press sets targetRs
    if (targetL && targetR) {
      if (targetRs > 0) {
        if (!curR) edges.push({ action: DrivingAction.SteerRight, down: true });
        if (!curL || curRs <= 0 || !curR) edges.push({ action: DrivingAction.SteerLeft, down: true });
      } else {
        if (!curL) edges.push({ action: DrivingAction.SteerLeft, down: true });
        if (!curR || curRs >= 0 || !curL) edges.push({ action: DrivingAction.SteerRight, down: true });
      }
    } else if (targetL && !curL) {
      edges.push({ action: DrivingAction.SteerLeft, down: true });
    } else if (targetR && !curR) {
      edges.push({ action: DrivingAction.SteerRight, down: true });
    }
  }

  // 2. Drift transition AFTER steering (matches action 4 order)
  if (curDrift && !targetDrift) {
    edges.push({ action: DrivingAction.Drift, down: false });
  } else if (!curDrift && targetDrift) {
    edges.push({ action: DrivingAction.Drift, down: true });
  }

  // 4. Discrete booster (nitro / manual dual boost) and EX pulses
  if (act.boostPulse) {
    edges.push({ action: DrivingAction.UseItemOrBooster, down: true });
    edges.push({ action: DrivingAction.UseItemOrBooster, down: false });
  }
  if (act.exPulse) {
    edges.push({ action: DrivingAction.GaugeState, down: true });
    edges.push({ action: DrivingAction.GaugeState, down: false });
  }

  return edges;
}

/**
 * Extract structured per-tick actions from a raw kart-ai-live-trajectory-v1 snapshot.
 */
export function extractStructuredActionsFromSnapshot(snap) {
  const acc = new DrivingInputAccumulator();
  const out = [];
  for (const tk of snap.ticks) {
    let fUp = false, fDown = false, boostPulse = 0, exPulse = 0;
    for (const e of tk.edges) {
      if (e.action === DrivingAction.Forward && !e.down) fUp = true;
      if (e.action === DrivingAction.Forward && e.down) fDown = true;
      if (e.action === DrivingAction.UseItemOrBooster && e.down) boostPulse = 1;
      if (e.action === DrivingAction.GaugeState && e.down) exPulse = 1;
      acc.dispatchOne({ action: e.action, down: e.down }, () => {});
    }
    out.push({
      steerMode: steerModeFromAccumulator(acc),
      driftHeld: acc.rawDriftHeld ? 1 : 0,
      shortBoostTap: (fUp && fDown) ? 1 : 0,
      boostPulse,
      exPulse,
    });
  }
  return out;
}

// 90-dim 2-lap alias-free observation vector tailored for 8ms 1636 closed-loop control:
// - 23 kinematics / drift / booster / EX / dual-boost features
// - 8 local action-memory features (5-dim one-hot prevSteerMode, prevDriftHeld, ticksInSteer, ticksInDrift)
// - 20 lookahead route relative coordinates at 10 horizons [6, 14, 24, 40, 60, 85, 115, 150, 200, 260]m
// - 11 wall rays + 3 ground probes = 14
// - 24 multi-scale 2-lap Fourier progress features (12 freqs [1..2048] * 2 on 8000m period -> 3.9m finest wavelength!)
// - 1 explicit lap scalar
const LOOKAHEAD_M = [6, 14, 24, 40, 60, 85, 115, 150, 200, 260];
const RAY_ANGLES = [-1.45, -1.1, -0.8, -0.5, -0.25, 0, 0.25, 0.5, 0.8, 1.1, 1.45];
const FOURIER_FREQS = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048];
const TWO_LAP_PERIOD_M = 8000;

export const WR1636_OBS_DIM = 23 + 8 + LOOKAHEAD_M.length * 2 + RAY_ANGLES.length + 3 + FOURIER_FREQS.length * 2 + 1; // 90

const HOMOTOPY_DISCRETE_KEYS = new Set([
  'motorcycleType', 'speedSlotCapacity', 'dualBoosterTickMin', 'dualBoosterTickMax',
  'defaultExceedType', 'defaultEngineType', 'defaultHandleType', 'defaultWheelType',
  'defaultBoosterType', 'chargerSystemBoosterUseCount', 'chargerSystemUseTime',
  'effectSetupSelectorByte', 'useTransformBooster', 'dualBoosterSetAuto',
]);

// Imported leaderboard files may use a native 16 ms coordinator step. Repeating
// their inputs at 8 ms changes the dynamics. Keep existing searches at 8 ms.
export async function createWr1636Session({ vehicleId = WR1636_VEHICLE_ID, laps = 2, startOffset = 0, settleMs = WR1636_SETTLE_MS, tickMs = WR1636_TICK_MS, recordReplay = false, recordEdges = true, homotopy = null } = {}) {
  if (tickMs !== 8 && tickMs !== 16) throw new RangeError('Expected an 8 ms or 16 ms physics step');
  const baseEnv = await getBaseEnv();
  const useHomotopy = Boolean(homotopy && Number.isFinite(homotopy.alpha) && homotopy.alpha < 1 && homotopy.fromVehicleId && homotopy.fromVehicleId !== vehicleId);
  const asset = loadKartAsset(useHomotopy && homotopy.alpha < 0.5 ? homotopy.fromVehicleId : vehicleId);
  let tuning = vehiclePhysicsParameters(asset.spec, asset.meta.physics.visual, asset.grade);
  let dims = { ...asset.meta.physics.dimensions };
  if (useHomotopy) {
    const a0 = loadKartAsset(homotopy.fromVehicleId);
    const a1 = loadKartAsset(vehicleId);
    const t0 = vehiclePhysicsParameters(a0.spec, a0.meta.physics.visual, a0.grade);
    const t1 = vehiclePhysicsParameters(a1.spec, a1.meta.physics.visual, a1.grade);
    const alpha = Math.max(0, Math.min(1, homotopy.alpha));
    tuning = { ...t0 };
    for (const k of Object.keys(t0)) {
      if (typeof t0[k] === 'number' && typeof t1[k] === 'number' && t0[k] !== t1[k]) {
        tuning[k] = HOMOTOPY_DISCRETE_KEYS.has(k) ? (alpha >= 0.5 ? t1[k] : t0[k]) : (t0[k] + (t1[k] - t0[k]) * alpha);
      }
    }
    const d0 = a0.meta.physics.dimensions, d1 = a1.meta.physics.dimensions;
    dims = {
      ...d0,
      rawHalfWidth: d0.rawHalfWidth + (d1.rawHalfWidth - d0.rawHalfWidth) * alpha,
      rawHalfLength: d0.rawHalfLength + (d1.rawHalfLength - d0.rawHalfLength) * alpha,
    };
  }
  const s = baseEnv.track.data.start;
  const v = new baseEnv.r.AL(tuning, dims);
  const w = new baseEnv.r._L({ ...baseEnv.track.data, lapTarget: laps }, new baseEnv.r.T2());

  const startX = s.position.x + s.forward.z * startOffset;
  const startY = s.position.y;
  const startZ = s.position.z - s.forward.x * startOffset;
  const startYaw = Math.atan2(s.forward.x, s.forward.z);
  v.reset(startX, startY, startZ, startYaw);
  // Align strictly with kartweb.app AI leaderboard: disable auto dual-boost so all dual boosts come from explicit key edges.
  v.setDualBoostAuto(false);
  w.resetRouteState(v, v.body.position);

  let now = 0;
  const coord = new baseEnv.r.NormalRaceCoordinator('training', w, v, undefined,
    { isSoloMode: t => t === 'training', isMultiplayerMode: () => false });
  const acc = new DrivingInputAccumulator();
  const animation = new KartBodyAnimation(asset.clips.map(b => b && readKartSequence(b)), { nodes: new Map() });
  const host = { animation, visual: asset.meta.bodyAnimation };
  animation.reset(now);
  let prevAudio = 0;

  function updateAnim(time) {
    const inp = v.consumeKartAnimationInput();
    if (inp) updateGhostVisualAnimation(host, time, inp.physicsState, inp.dualMode, inp.displaySpeedKmh);
    else animation.updateCurrentState(time);
    const st = v.audioState();
    if (st !== prevAudio && st === 10 && v.dualBoosterMode() === 3 && asset.dualUse) {
      animation.enterDualUse();
    }
    prevAudio = st;
    v.setAnimationSlot(animation.state);
  }

  v.setRaceMotionLocked(true);
  coord.run(now, acc.snapshot());
  updateAnim(now);
  const settleSteps = Math.round(settleMs / tickMs);
  for (let i = 0; i < settleSteps; i++) {
    now += tickMs;
    coord.run(now, acc.snapshot());
    updateAnim(now);
    v.updateModeInventory();
  }
  v.setRaceMotionLocked(false);

  const raceClock = new TimeAttackLifecycle();
  raceClock.startAtMs = now;

  let elapsedMs = 0;
  let tickIndex = 0;
  let lap1Ms = null;
  let finishMs = null;
  let maxSpeedKmh = 0;
  let prevCrashCount = v.runtime.resultCrashCount;
  let chargerGrazes = 0;
  let hardCrashes = 0;
  let autoResets = 0;
  let prevSpeedKmh = 0;
  let lastSteerMode = 0;
  let lastDriftHeld = 0;
  let ticksInSteer = 0;
  let ticksInDrift = 0;
  let pendingBoostFlag = false;
  let pendingExFlag = false;
  const wallEvents = [];
  const recordedEdgeTicks = [];

  // Optional WebUI-compatible 16 ms recording buffers.
  const poses = [];
  const frames = [];
  const samples = [];
  const transformSlots = [];
  const steeringTimeline = [];
  const keyNames = ['Throttle', 'Brake', 'Turn Left', 'Turn Right', 'Drift', 'Nitro', 'EX ACCELERATION'];
  const definitions = Array.from({ length: 128 }, (_, id) => ({
    id,
    name: keyNames.filter((_, i) => id & (1 << i)).join(' + ') || 'Coast',
    forward: id & 1,
    reverse: (id >> 1) & 1,
    steer: ((id >> 3) & 1) - ((id >> 2) & 1),
    drift: !!(id & 16),
    boost: !!(id & 32),
    ...(id & 64 ? { exceed: true } : {}),
  }));
  const actionNames = definitions.map(a => a.name);
  const statusCodes = { 1: 7, 2: 3, 3: 1, 4: 2, 5: 1, 6: 1, 7: 1, 8: 1, 13: 5, 14: 6, 18: 4 };

  // Full 3D presentation telemetry recorders (identical to apps/training-lab/src/recording.mjs)
  const cameraRec = recordReplay ? cameraRecorder(baseEnv.r, 'physics') : null;
  const blurRec = recordReplay ? blurRecorder() : null;
  const wheelsRec = recordReplay ? wheelRecorder() : null;
  const airRec = recordReplay ? airRecorder() : null;
  const driftRec = recordReplay ? driftRecorder() : null;
  const boostSoundsRec = recordReplay ? boostSoundRecorder() : null;
  const dualWindowRec = recordReplay ? dualWindowRecorder(v) : null;
  const nitroRec = recordReplay ? nitroRecorder() : null;
  const collisionsRec = recordReplay ? collisionRecorder() : null;
  const boosterStates = [];
  const chargerStates = [];
  const exceedGauge = [];
  const landingContacts = [];
  const riderMotion = [];
  const stockGains = [];
  const stockReleases = [];
  const stockUses = [];
  const shortBoostActivations = [];
  const shortBoostWindow = [];
  const commands = [];

  function currentMaskFromAcc(extraBoost = false, extraEx = false) {
    let m = 0;
    if (acc.forwardSource > 0) m |= 1;
    if (acc.reverseSource > 0) m |= 2;
    if (acc.leftHeld) m |= 4;
    if (acc.rightHeld) m |= 8;
    if (acc.rawDriftHeld) m |= 16;
    if (extraBoost) m |= 32;
    if (extraEx) m |= 64;
    return m;
  }

  function courseProgress() {
    const route = w.getRouteState(v);
    const section = w.sections[route.section];
    const next = w.sections[section.outgoing[0].section].frames[0].position;
    const tail = section.frames.at(-1).position;
    const dx = next.x - tail.x, dz = next.z - tail.z;
    const frac = clamp(((v.body.position.x - tail.x) * dx + (v.body.position.z - tail.z) * dz) / (dx * dx + dz * dz || 1), 0, 1);
    const ext = route.localDistance >= section.length - 0.01 ? frac * baseEnv.track.gaps[route.section] : 0;
    return route.distance + (route.lap - 1) * baseEnv.track.totalGap + baseEnv.track.gapBefore[route.section] + ext;
  }

  function record16msFrame(mask) {
    if (!recordReplay) return;
    const b = v.body, rt = v.runtime, route = w.getRouteState(v);
    const q = baseEnv.r.PL(b);
    const camRt = v.driveCameraRuntime();
    const speed = v.displaySpeedKmh();
    const status = (statusCodes[camRt.stateCode] || 0)
      | (v.driftVisualRuntime().active ? 128 : 0)
      | (camRt.stateCode === 10 ? 8192 : 0)
      | (camRt.action8 ? 32768 : 0);
    const slots = v.timeAttackSpeedSlots().filter(x => x >= 0).length;
    poses.push([elapsedMs, b.position.x, b.position.z, b.position.y, q.w, q.x, q.y, q.z, status]);

    // Full 3D presentation telemetry (mirrors recording.mjs)
    recordRiderMotion(riderMotion, elapsedMs, v, acc.snapshot(), camRt);
    dualWindowRec.sample(elapsedMs);
    blurRec.update(elapsedMs, camRt.stateCode, speed);
    nitroRec.sample(elapsedMs, v);
    collisionsRec.sample(elapsedMs, v);
    if (camRt.landingMotionTrigger) landingContacts.push([elapsedMs, camRt.landingShockAudioStrength]);
    if (v.tuning.instAccelGaugeLength > 0) {
      const pct = Math.round(v.timeAttackTachometerGauges().instantRatio * 100);
      const usable = v.timeAttackTachometerExceed().usable;
      const last = exceedGauge.at(-1);
      if (last?.[1] !== pct || last[2] !== usable) exceedGauge.push([elapsedMs, pct, usable]);
    }
    const charge = v.timeAttackTachometerCharger();
    const duration = charge.active ? charge.durationMs : 0;
    if (chargerStates.at(-1)?.[1] !== duration) chargerStates.push([elapsedMs, duration]);
    const audioSt = v.audioState(), dualMode = v.dualBoosterMode();
    boostSoundsRec.update(elapsedMs, audioSt, v.dualBoosterState());
    const team = +v.dualBoosterTeam(), exceed = +!!camRt.action8;
    const prior = boosterStates.at(-1);
    if (!prior || audioSt !== prior[1] || dualMode !== prior[2] || team !== prior[3] || exceed !== prior[4]) {
      boosterStates.push([elapsedMs, audioSt, dualMode, team, exceed]);
    }
    wheelsRec.update(elapsedMs, v.state);
    driftRec.update(elapsedMs, v.driftVisualRuntime());
    cameraRec.update(elapsedMs, {
      timestampMs: now,
      body: b,
      routeSurface: w.currentRouteSurface(v),
      ...camRt,
    });
    airRec.update(elapsedMs, speed, b.linearVelocity, cameraRec.inverseRotation);

    const canSb = rt.driftLifecycleB50 > 0 && v.speedRaceMode?.kind !== 'grip';
    if (canSb !== (shortBoostWindow.at(-1)?.[1] ?? false)) shortBoostWindow.push([elapsedMs, canSb]);

    if (elapsedMs % 64 === 0 || finishMs !== null) {
      frames.push([
        elapsedMs, b.position.x, b.position.z, b.position.y,
        speed, mask, route.lap, v.mainGaugeRatio(), rt.resultCrashCount, slots,
      ]);
    }
    if (!transformSlots.length || transformSlots.at(-1)[1] !== rt.animationSlot) {
      transformSlots.push([elapsedMs, rt.animationSlot]);
    }
    const dir = -acc.rawSteer;
    if (!steeringTimeline.length || steeringTimeline.at(-1)[1] !== dir) {
      steeringTimeline.push([elapsedMs, dir]);
    }
    if (!samples.length || samples.at(-1)[2] !== mask) {
      if (samples.length) samples.at(-1)[1] = elapsedMs;
      samples.push([elapsedMs, elapsedMs, mask]);
    } else {
      samples.at(-1)[1] = elapsedMs;
    }
  }

  if (recordReplay) {
    record16msFrame(0);
  }

  const send = (cmd) => {
    const st = acc.snapshot();
    const use = recordReplay && cmd.kind === 'use-item-or-booster';
    const beforeUse = use ? v.timeAttackSpeedSlots().filter(x => x >= 0).length : 0;
    const sbWin = recordReplay && cmd.kind === 'forward-down' && v.runtime.driftLifecycleB50 > 0;
    v.handleDrivingCommand(cmd, st);
    if (recordReplay) {
      commands.push({ timeMs: elapsedMs, ...cmd });
      if (sbWin && v.runtime.physicsState === 2 && v.runtime.driftLifecycleB50 === 0) {
        shortBoostActivations.push(elapsedMs);
      }
      if (use) {
        const afterUse = v.timeAttackSpeedSlots().filter(x => x >= 0).length;
        const end = elapsedMs + tickMs;
        if (afterUse < beforeUse) {
          stockReleases.push(end);
          dualWindowRec.release(elapsedMs);
        }
        if (stockUses.at(-1)?.[0] === end) stockUses.at(-1)[2] = afterUse;
        else stockUses.push([end, beforeUse, afterUse]);
      }
    }
    if ((cmd.kind === 'forward-down' || cmd.kind === 'forward-up') && raceClock.isStartBoosterWindow(now)) {
      v.startRaceBooster();
    }
  };

  function observe() {
    const b = v.body, rt = v.runtime;
    const fwd = b.forward, right = b.right, vel = b.linearVelocity;
    const route = w.getRouteState(v);
    const prog = courseProgress();
    const speed = Math.hypot(vel.x, vel.z);
    const vFwd = vel.x * fwd.x + vel.z * fwd.z;
    const vLat = vel.x * right.x + vel.z * right.z;
    const slipRad = speed > 1.0 ? Math.atan2(vLat, vFwd) : 0;
    const slots = v.timeAttackSpeedSlots().filter(x => x >= 0).length;
    const gauges = v.timeAttackTachometerGauges();
    const ex = v.timeAttackTachometerExceed();
    const dualMode = v.dualBoosterMode();

    const obs = [
      // 23 rich kinematics + 1636 boost/drift/EX/dual-boost state
      clamp(speed / 100),
      clamp(vFwd / 100),
      clamp(vLat / 40),
      clamp(b.angularVelocity.y / 4),
      clamp(slipRad / 1.4),
      clamp(Math.abs(slipRad) / 1.4),
      clamp(v.mainGaugeRatio(), 0, 1),
      clamp(slots / 2, 0, 1),
      rt.activeDrift ? 1 : 0,
      rt.oneSubstepDrift ? 1 : 0,
      rt.triggerPhase ? 1 : 0,
      clamp(rt.driftLifecycleB50 / 0.5, 0, 1),
      clamp(rt.driftLifecycleB44 / 0.5, 0, 1),
      clamp(rt.driftDecay / 0.4, 0, 1),
      rt.physicsState === 1 ? 1 : 0,
      rt.physicsState === 2 ? 1 : 0,
      (rt.physicsState === 3 || rt.physicsState === 4) ? 1 : 0,
      rt.physicsState === 10 ? 1 : 0,
      clamp(rt.stateRemainingMs / 3200, 0, 1),
      dualMode === 1 || dualMode === 2 ? 1 : 0,
      clamp(rt.animationSlot / 6, 0, 1),
      clamp(gauges.instantRatio, 0, 1),
      ex.usable && !ex.active ? 1 : (ex.active ? -1 : 0),
      // 8 local action-memory features (5-dim one-hot prevSteerMode + prevDrift + dwell times)
      lastSteerMode === 0 ? 1 : 0,
      lastSteerMode === 1 ? 1 : 0,
      lastSteerMode === 2 ? 1 : 0,
      lastSteerMode === 3 ? 1 : 0,
      lastSteerMode === 4 ? 1 : 0,
      lastDriftHeld ? 1 : -1,
      clamp(ticksInSteer / 40, 0, 1),
      clamp(ticksInDrift / 40, 0, 1),
    ];

    // 10 multi-horizon route lookaheads (20 dims)
    for (const ahead of LOOKAHEAD_M) {
      const sample = w.sampleRoute(v, ahead);
      if (!sample.sampled) { obs.push(0, 0); continue; }
      const dx = sample.point.x - b.position.x;
      const dz = sample.point.z - b.position.z;
      obs.push(clamp((dx * right.x + dz * right.z) / ahead), clamp((dx * fwd.x + dz * fwd.z) / ahead));
    }

    // 11 wall rays (45m range)
    for (const angle of RAY_ANGLES) {
      const dx = (fwd.x * Math.cos(angle) + right.x * Math.sin(angle)) * 45;
      const dz = (fwd.z * Math.cos(angle) + right.z * Math.sin(angle)) * 45;
      const hit = w.rayQuery({ x: b.position.x, y: b.position.y + 0.5, z: b.position.z }, { x: dx, y: 0, z: dz }, true);
      obs.push(hit ? clamp(Math.hypot(hit.point.x - b.position.x, hit.point.z - b.position.z) / 45, 0, 1) : 1);
    }

    // 3 ground probes
    for (const side of [-4, 0, 4]) {
      const hit = w.rayQuery({ x: b.position.x + right.x * side + fwd.x * 8, y: b.position.y + 4,
        z: b.position.z + right.z * side + fwd.z * 8 }, { x: 0, y: -12, z: 0 }, false);
      obs.push(hit ? 1 : 0);
    }

    // 24-dim 2-lap alias-free Fourier progress encoding (12 freqs [1..2048] on 8000m -> 3.9m finest wavelength)
    const phase = (2 * Math.PI * prog) / TWO_LAP_PERIOD_M;
    for (const f of FOURIER_FREQS) {
      obs.push(Math.sin(f * phase), Math.cos(f * phase));
    }

    // 1 explicit lap scalar
    obs.push(route.lap >= 2 ? 1 : -1);

    return obs;
  }

  function stepEdges(edges = []) {
    const tick = tickIndex;
    for (const e of edges) {
      if (e.action === DrivingAction.UseItemOrBooster && e.down) pendingBoostFlag = true;
      if (e.action === DrivingAction.GaugeState && e.down) pendingExFlag = true;
      acc.dispatchOne({ action: e.action, down: e.down }, send);
    }
    if (recordEdges) {
      recordedEdgeTicks.push({ tick, timeMs: tick * tickMs, edges: edges.map(e => ({ action: e.action, down: e.down })) });
    }
    const nextSteer = steerModeFromAccumulator(acc);
    const nextDrift = acc.rawDriftHeld ? 1 : 0;
    ticksInSteer = nextSteer === lastSteerMode ? ticksInSteer + 1 : 1;
    ticksInDrift = nextDrift === lastDriftHeld ? ticksInDrift + 1 : 1;
    lastSteerMode = nextSteer;
    lastDriftHeld = nextDrift;

    now += tickMs;
    elapsedMs += tickMs;
    tickIndex++;

    coord.run(now, acc.snapshot());
    updateAnim(now);
    const beforeRefill = recordReplay ? v.timeAttackSpeedSlots().filter(x => x >= 0).length : 0;
    if (v.updateModeInventory() && recordReplay && v.timeAttackSpeedSlots().filter(x => x >= 0).length > beforeRefill) {
      stockGains.push(elapsedMs);
    }
    if (v.consumeAutomaticResetRequest?.() || v.consumeRailResetRequest?.()) {
      autoResets++;
    }

    const vel = v.body.linearVelocity;
    const speedKmh = Math.hypot(vel.x, vel.z) * 3.6;
    if (speedKmh > maxSpeedKmh) maxSpeedKmh = speedKmh;

    const rt = v.runtime;
    const route = w.getRouteState(v);
    if (lap1Ms === null && route.lap > 1) lap1Ms = elapsedMs;
    if (finishMs === null && route.lap > laps && courseProgress() > baseEnv.track.length * laps * 0.98) {
      finishMs = elapsedMs;
    }

    if (rt.resultCrashCount > prevCrashCount) {
      const speedDrop = Math.max(0, prevSpeedKmh - speedKmh);
      const isChargerGraze = rt.chargerActive && speedKmh >= 200 && speedDrop < 25;
      if (isChargerGraze) chargerGrazes++;
      else hardCrashes++;
      wallEvents.push({
        tick,
        timeMs: elapsedMs,
        lap: route.lap,
        distance: +courseProgress().toFixed(1),
        speedKmh: +speedKmh.toFixed(1),
        speedDrop: +speedDrop.toFixed(1),
        chargerActive: !!rt.chargerActive,
        graze: isChargerGraze,
      });
      prevCrashCount = rt.resultCrashCount;
    }
    prevSpeedKmh = speedKmh;

    if (recordReplay && (elapsedMs % 16 === 0 || finishMs !== null)) {
      record16msFrame(currentMaskFromAcc(pendingBoostFlag, pendingExFlag));
      pendingBoostFlag = false;
      pendingExFlag = false;
    }

    return {
      elapsedMs,
      lap: route.lap,
      distance: courseProgress(),
      speedKmh,
      finished: finishMs !== null,
      crashes: rt.resultCrashCount,
      hardCrashes,
      chargerGrazes,
    };
  }

  function stepStructuredAction(act) {
    const edges = structuredActionToEdges(acc, act, tickIndex === 0);
    return stepEdges(edges);
  }

  function summary() {
    const route = w.getRouteState(v);
    return {
      vehicleId: asset.vehicleId,
      vehicleName: asset.vehicleName,
      trackId: WR1636_TRACK_ID,
      physicsProfile: `stock-${asset.vehicleId}`,
      engineGrade: asset.grade,
      tickMs,
      laps,
      completed: finishMs !== null,
      finishMs,
      lap1Ms,
      lap2Ms: finishMs !== null && lap1Ms !== null ? finishMs - lap1Ms : null,
      elapsedMs,
      distance: +courseProgress().toFixed(2),
      lap: route.lap,
      maxSpeedKmh: +maxSpeedKmh.toFixed(1),
      rawWallContacts: v.runtime.resultCrashCount,
      hardCrashes,
      chargerGrazes,
      autoResets,
      dualBoostAuto: false,
      airWall: false,
      wallEvents,
    };
  }

  function buildWebReplayJson(meta = {}) {
    const sum = summary();
    const finalTimeMs = sum.finishMs ?? sum.elapsedMs;
    const cleanSamples = [];
    for (const raw of samples) {
      const s = Math.max(0, Math.min(raw[0], finalTimeMs));
      const e = Math.max(0, Math.min(raw[1], finalTimeMs));
      if (e <= s) continue;
      if (cleanSamples.length && cleanSamples.at(-1)[2] === raw[2]) {
        cleanSamples.at(-1)[1] = e;
      } else {
        const start = cleanSamples.length ? cleanSamples.at(-1)[1] : 0;
        if (e > start) cleanSamples.push([start, e, raw[2]]);
      }
    }
    if (cleanSamples.length && cleanSamples.at(-1)[1] < finalTimeMs) {
      cleanSamples.at(-1)[1] = finalTimeMs;
    } else if (!cleanSamples.length && finalTimeMs > 0) {
      cleanSamples.push([0, finalTimeMs, 0]);
    }
    const sparseEdgeTicks = recordedEdgeTicks
      .filter(t => t.edges.length > 0)
      .map(t => ({ tick: t.tick, timeMs: t.timeMs, edges: t.edges }));
    const totalLen = baseEnv.track.length * laps;
    const thresholdPct = v.tuning.instAccelGaugeLength > 0
      ? 100 * v.tuning.instAccelGaugeMinUsable / v.tuning.instAccelGaugeLength : null;
    return {
      format: 'kart-ai-replay-v1',
      signature: {
        rules: 'kartsim-static-ppo-v1',
        observation: 'wr1636-fourier-90-v1',
        action: 'human-keymask-v5',
        trackId: WR1636_TRACK_ID,
        vehicleId: asset.vehicleId,
        laps,
        trackHash: baseEnv.track.trackHash,
        sourceHash: baseEnv.track.sourceHash,
        frameMs: 16,
        tickMs,
        actionFrames: 1,
        dimensions: 'kart-model-p3553',
        speed: 7,
        vehiclePhysics: asset.meta.physics,
      },
      result: {
        completed: sum.completed,
        reason: sum.completed ? 'finished' : 'incomplete',
        timeMs: sum.finishMs ?? sum.elapsedMs,
        progress: clamp(sum.distance / Math.max(totalLen, 1), 0, 1),
        distance: sum.distance,
        collisions: sum.hardCrashes,
        rawWallContacts: sum.rawWallContacts,
        chargerGrazes: sum.chargerGrazes,
        autoResets: sum.autoResets,
        lap1Ms: sum.lap1Ms,
        lap2Ms: sum.lap2Ms,
        maxSpeedKmh: sum.maxSpeedKmh,
        reward: 0,
        steps: tickIndex,
        referenceErrorMeters: null,
        referenceSamples: 0,
      },
      columns: ['timeMs', 'x', 'z', 'y', 'speedKmh', 'action', 'lap', 'gauge', 'collisions', 'nitroStock'],
      route: baseEnv.track.route,
      frames,
      actions: actionNames,
      poseColumns: ['timeMs', 'x', 'z', 'y', 'w', 'qx', 'qy', 'qz', 'status'],
      poses,
      camera: cameraRec.snapshot(true),
      chargerStates: chargerStates.slice(),
      exceedGauge: exceedGauge.slice(),
      blurTransitions: blurRec.snapshot(true, elapsedMs),
      dualWindow: dualWindowRec.snapshot(true, elapsedMs),
      boostSounds: boostSoundsRec.snapshot(true, elapsedMs),
      landingContacts: landingContacts.slice(),
      riderMotion: riderMotion.slice(),
      collisionSounds: collisionsRec.snapshot(true),
      driftInputs: driftRec.snapshot(true),
      nitroInventory: nitroRec.snapshot(true, elapsedMs),
      wheels: wheelsRec.snapshot(true),
      air: airRec.snapshot(true),
      boosterStates: boosterStates.slice(),
      transformSlots,
      stockEvents: { gains: stockGains, releases: stockReleases, uses: stockUses },
      shortBoostActivations,
      shortBoostWindow,
      startBoosterWindow: true,
      controls: {
        format: 'kart-ai-controls-v1',
        source: 'human-keyboard',
        complete: true,
        startOffset,
        columns: ['startMs', 'endMs', 'actionId'],
        definitions,
        samples: cleanSamples,
        commands,
        tickMs,
        totalTicks: recordedEdgeTicks.length,
        dualBoostAuto: false,
        airWall: false,
        edgeTicks: sparseEdgeTicks,
        keyBits: keyNames,
        driftStarts: [],
        exceedThresholdPct: thresholdPct,
        exceedAttempts: [],
        steering: steeringTimeline,
      },
      physicsProfile: `stock-${asset.vehicleId}`,
      physicsPatch: {},
      meta,
    };
  }

  function exportKsvBuffer() {
    const replay = buildWebReplayJson();
    return exportSimulationKsv(replay);
  }

  const cloneVec = vec => ({ x: vec.x, y: vec.y, z: vec.z });
  const copyVec = (dst, src) => { dst.x = src.x; dst.y = src.y; dst.z = src.z; };

  function captureCheckpoint() {
    const rt = v.runtime, b = v.body, st = v.state, wh = v.wheels, c = coord;
    const wRoute = w.getRouteState(v);
    return {
      now, elapsedMs, tickIndex, lap1Ms, finishMs, maxSpeedKmh,
      prevCrashCount, chargerGrazes, hardCrashes, autoResets, prevSpeedKmh,
      lastSteerMode, lastDriftHeld, ticksInSteer, ticksInDrift,
      prevAudio, raceClockStartAtMs: raceClock.startAtMs,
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
        hit: wh.hit.slice(),
        normals: wh.normals.map(cloneVec),
        compression: wh.compression.slice(),
        compressionDelta: wh.compressionDelta.slice(),
        averageNormal: cloneVec(wh.averageNormal),
        surfaceVelocity: cloneVec(wh.surfaceVelocity),
        auxiliaryDirection: cloneVec(wh.auxiliaryDirection),
        grounded: wh.grounded,
        obstacleRayHit: wh.obstacleRayHit,
      },
      coord: {
        previousPosition: cloneVec(c.previousPosition),
        pendingWarpNextRailLanding: c.pendingWarpNextRailLanding,
        schedule: { ...c.schedule, slicesMs: c.schedule.slicesMs.slice() },
        route: { ...c.route },
      },
      worldRoute: { ...wRoute },
      acc: {
        leftHeld: acc.leftHeld, rightHeld: acc.rightHeld,
        rawDriftHeld: acc.rawDriftHeld, derivedDriftHeld: acc.derivedDriftHeld,
        driftStartedThisHold: acc.driftStartedThisHold,
        forwardSource: acc.forwardSource, reverseSource: acc.reverseSource,
        rawSteer: acc.rawSteer, swapForwardReverse: acc.swapForwardReverse,
        invertSteering: acc.invertSteering, actionMarkerWord: acc.actionMarkerWord,
        forwardBatchGate: acc.forwardBatchGate, forwardBatchDown: acc.forwardBatchDown,
        driftPressCount: acc.driftPressCount, driftReleaseMarker: acc.driftReleaseMarker,
      },
      anim: {
        stateValue: animation.stateValue,
        sequenceBound: animation.sequenceBound,
        enteredAt: animation.enteredAt,
        durationOverride: animation.durationOverride,
      },
    };
  }

  function restoreCheckpoint(snap) {
    const rt = v.runtime, b = v.body, st = v.state, wh = v.wheels, c = coord;
    now = snap.now; elapsedMs = snap.elapsedMs; tickIndex = snap.tickIndex;
    lap1Ms = snap.lap1Ms; finishMs = snap.finishMs; maxSpeedKmh = snap.maxSpeedKmh;
    prevCrashCount = snap.prevCrashCount; chargerGrazes = snap.chargerGrazes;
    hardCrashes = snap.hardCrashes; autoResets = snap.autoResets ?? 0; prevSpeedKmh = snap.prevSpeedKmh;
    lastSteerMode = snap.lastSteerMode; lastDriftHeld = snap.lastDriftHeld;
    ticksInSteer = snap.ticksInSteer; ticksInDrift = snap.ticksInDrift;
    prevAudio = snap.prevAudio; raceClock.startAtMs = snap.raceClockStartAtMs;
    wallEvents.length = 0;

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
      wh.hit[k] = snap.wheels.hit[k];
      copyVec(wh.normals[k], snap.wheels.normals[k]);
      wh.compression[k] = snap.wheels.compression[k];
      wh.compressionDelta[k] = snap.wheels.compressionDelta[k];
    }
    copyVec(wh.averageNormal, snap.wheels.averageNormal);
    copyVec(wh.surfaceVelocity, snap.wheels.surfaceVelocity);
    copyVec(wh.auxiliaryDirection, snap.wheels.auxiliaryDirection);
    wh.grounded = snap.wheels.grounded;
    wh.obstacleRayHit = snap.wheels.obstacleRayHit;

    copyVec(c.previousPosition, snap.coord.previousPosition);
    c.pendingWarpNextRailLanding = snap.coord.pendingWarpNextRailLanding;
    c.schedule.nowMs = snap.coord.schedule.nowMs;
    c.schedule.elapsedMs = snap.coord.schedule.elapsedMs;
    c.schedule.rhythmTick = snap.coord.schedule.rhythmTick;
    c.schedule.slicesMs.length = 0; c.schedule.slicesMs.push(...snap.coord.schedule.slicesMs);
    Object.assign(c.route, snap.coord.route);
    Object.assign(w.getRouteState(v), snap.worldRoute);

    Object.assign(acc, snap.acc);
    animation.stateValue = snap.anim.stateValue;
    animation.sequenceBound = snap.anim.sequenceBound;
    animation.enteredAt = snap.anim.enteredAt;
    animation.durationOverride = snap.anim.durationOverride;
  }

  return {
    vehicle: v,
    world: w,
    acc,
    track: baseEnv.track,
    observe,
    stepEdges,
    stepStructuredAction,
    courseProgress,
    summary,
    captureCheckpoint,
    restoreCheckpoint,
    getRecordedEdgeTicks: () => recordedEdgeTicks,
    buildWebReplayJson,
    exportKsvBuffer,
  };
}

export async function replayWr1636EdgeTicks(edgeTicks, opts = {}) {
  const session = await createWr1636Session(opts);
  const byTick = new Map();
  for (const tk of edgeTicks) byTick.set(tk.tick, tk.edges);
  const maxTick = edgeTicks.length;
  for (let i = 0; i < maxTick; i++) {
    const r = session.stepEdges(byTick.get(i) || []);
    if (opts.stopOnFinish && r.finished) break;
  }
  return session;
}

export async function replayWr1636StructuredActions(actions, opts = {}) {
  const session = await createWr1636Session(opts);
  for (let i = 0; i < actions.length; i++) {
    const r = session.stepStructuredAction(actions[i]);
    if (opts.stopOnFinish && r.finished) break;
  }
  return session;
}
