import assert from 'node:assert/strict';
import { readJson } from '../../../apps/training-lab/src/storage.mjs';
import {
  WRAP,
  createFastSim,
  buildReferenceProfile,
  evaluateFidelity,
} from './i5gs-teacher-solver.mjs';

const DEG = 180 / Math.PI;

/**
 * Build a dense spatial+temporal lookup table from a reconstructed golden native trajectory.
 */
export function buildGoldenTable(goldenReport, sim, ref) {
  const res = sim.runSequence(goldenReport.keys, {
    startOffset: goldenReport.startOffset ?? 0,
    captureTrace: true,
    stopAtGate: (x0, z0, x1, z1, t0, t1, dist) => ref.gate.detect(x0, z0, x1, z1, t0, t1, dist),
  });
  assert.equal(res.crashes, 0, 'Golden trajectory must have zero crashes');

  const trace = res.trace;
  const rows = [];
  let hint = 0;
  // Store PRE-TICK state for each tick i (so rows[i] is the exact vehicle state BEFORE applying goldenReport.keys[i]!)
  const startP = { x: sim.env.track.data.start.position.x, z: sim.env.track.data.start.position.z };
  for (let i = 0; i < trace.length; i++) {
    const prev = i > 0 ? trace[i - 1] : {
      ms: 0, x: startP.x, z: startP.z, vx: 0, vz: 0, kph: 0,
      yaw: Math.PI, move: Math.PI, slip: 0, slipDeg: 0,
      activeDrift: false, oneSubstepDrift: false, physicsState: 0, stock: 0, gauge: 0,
    };
    const proj = ref.projectMonotonic(prev.x, prev.z, hint);
    hint = proj.idx;
    const key = goldenReport.keys[i] ?? 1;
    const spd = Math.hypot(prev.vx, prev.vz);
    const tx = spd > 1 ? prev.vx / spd : proj.point.tx;
    const tz = spd > 1 ? prev.vz / spd : proj.point.tz;
    rows.push({
      tick: i,
      ms: prev.ms,
      arc: proj.arc,
      refIdx: proj.idx,
      x: prev.x,
      z: prev.z,
      vx: prev.vx,
      vz: prev.vz,
      tx,
      tz,
      kph: prev.kph,
      yaw: prev.yaw,
      move: prev.move,
      slip: prev.slip,
      slipDeg: prev.slipDeg,
      activeDrift: prev.activeDrift,
      oneSubstepDrift: prev.oneSubstepDrift,
      physicsState: prev.physicsState,
      stock: prev.stock,
      gauge: prev.gauge,
      key,
    });
  }

  // Extract golden nitro release arc positions (where bit 32 was used effectively)
  const releaseArcs = [];
  for (const relMs of res.events.releases) {
    const idx = Math.max(0, Math.min(rows.length - 1, Math.round(relMs / 16) - 1));
    releaseArcs.push({ ms: relMs, arc: rows[idx].arc, tick: idx });
  }

  function matchByArc(x, z, hintRow = 0) {
    const lo = Math.max(0, hintRow - 6);
    const hi = Math.min(rows.length - 1, hintRow + 40);
    let best = lo, bestD2 = Infinity;
    for (let i = lo; i <= hi; i++) {
      const r = rows[i];
      const dx = x - r.x, dz = z - r.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD2) { bestD2 = d2; best = i; }
    }
    const r = rows[best];
    const dx = x - r.x, dz = z - r.z;
    // Signed lateral error relative to golden travel tangent:
    // Note: in KartSim, forward=(sin(yaw), cos(yaw)), moving along -Z (0, -1):
    // right vector is (-tz, tx) = (1, 0) = +X. Wait: verify cross product!
    // If tangent is (0, -1) (-Z), then +X is RIGHT of travel direction!
    // Check: (-tz)*dx + (tx)*dz = (1)*dx + (0)*dz = +dx!
    // Let's verify: moving +X (tx=1, tz=0): right is +Z! (-0)*dx + (1)*dz = +dz!
    // Yes! Right of travel vector (tx, tz) in (x, z) XZ-plane (Y-up, KartSim left-handed? Wait: earlier W+R increased x when moving -Z!)
    // Earlier test: moving -Z, W+R (bit 8) gave x=144.03 > 143.63 (moved +X!), W+L (bit 4) gave x=143.29 < 143.63 (moved -X!).
    // So +X IS RIGHT when moving -Z! That means rightVec = (-tz, tx).
    const rightErr = dx * (-r.tz) + dz * r.tx;
    const alongErr = dx * r.tx + dz * r.tz;
    return { idx: best, row: r, rightErr, alongErr, dist: Math.sqrt(bestD2) };
  }

  return { rows, releaseArcs, matchByArc, goldenResult: res };
}

/**
 * Closed-loop Trajectory-Tracking Teacher Controller.
 * Combines golden native feedforward with:
 *  1) Early straight-line launch alignment (nullifies initial startOffset before Drift 1!)
 *  2) Arc-synchronized feedforward key lookup (robust to small speed/timing shifts)
 *  3) Lateral + heading PD steering correction on non-Shift ticks (preserving Shift & mask-29 overlapping drift integrity!)
 *  4) Event-driven nitro trigger aligned to golden release arcs (never misses a nitro due to 1-2 tick timing shift!)
 */
export function runClosedLoopTeacher(sim, ref, goldenTable, {
  startOffset = 0,
  maxTicks = goldenTable.rows.length + 60,
  params = {},
  onTick = null,
} = {}) {
  const cfg = {
    launchStartTick: 6,
    launchEndTick: 58,        // first ~928ms straight: align lateral offset & lateral velocity to golden line!
    launchVelGain: 0.28,      // damping time constant (s) for lateral convergence
    launchDeadband: 0.015,    // tight 1.5cm deadband during straight launch
    midDeadband: 0.35,        // mid-course correction only when off-tube > 35cm
    midVelGain: 0.20,
    useArcSync: false,        // time-locked feedforward when launch error is nullified (exact 0-error at offset=0!)
    nitroLeadArc: 0.5,        // event-driven nitro right at/after golden release arc
    ...params,
  };

  sim.env.reset(startOffset);
  const v = sim.env.vehicle;
  Object.assign(v.tuning, sim.patch);
  v.setDualBoostAuto(sim.dualAuto);

  const keys = [];
  let rowHint = 0;
  let refHint = 0;
  let releasesIssued = 0;

  // We run step-by-step via a dedicated stepper so it uses the EXACT same physics as sim.runSequence
  // To guarantee 100% parity with createKeyboardDrive, we construct a live stepper here and verify via sim.runSequence at the end!
  // Let's use an incremental live drive helper.
  return _runLiveClosedLoop(sim, ref, goldenTable, startOffset, maxTicks, cfg, onTick);
}

import { readFileSync } from 'node:fs';
import { keyboardInput } from '../../../apps/training-lab/src/keyboard-input.mjs';
import { KartBodyAnimation, readKartSequence } from '../../../KartSim/client/src/generated/vehicle.js?race-air';
import { updateGhostVisualAnimation } from '../../../KartSim/client/src/timeattack/ghost-visual-motion.ts';
import { TimeAttackLifecycle } from '../../../KartSim/client/src/timeattack/lifecycle.ts';
import { rider } from './i5gs-demonstration.mjs';

let cachedAsset = null;
function getAsset() {
  if (cachedAsset) return cachedAsset;
  const base = new URL('../../../apps/training-lab/public/race-assets/', import.meta.url);
  const meta = JSON.parse(readFileSync(new URL(`kart-${rider.kart}.json`, base), 'utf8'));
  const clips = meta.bodyAnimation?.clips.map(n => n && readFileSync(new URL(n, base))) ?? [];
  const dualUse = !!meta.boosters?.instances.some(i => i.kind === 'boosterDual' && i.family === 'booster');
  cachedAsset = { meta, clips, dualUse };
  return cachedAsset;
}

/**
 * Extract rich state-only observation vector (38 dims) for a Neural Teacher Policy.
 * Pure physical + reference geometry features — ZERO open-loop clock dependence!
 */
export function extractTeacherObservation(env, ref, state, prevMask, refHint) {
  const v = env.vehicle, b = v.body, u = b.linearVelocity, rt = v.runtime;
  const proj = ref.projectMonotonic(b.position.x, b.position.z, refHint);
  const p = proj.point;
  const fwd = b.forward, right = b.right;
  const kph = Math.hypot(u.x, u.z) * 3.6;
  const yaw = Math.atan2(fwd.x, fwd.z);
  const move = kph > 1 ? Math.atan2(u.x, u.z) : yaw;
  const slip = WRAP(yaw - move);

  // Local signed lateral error relative to reference tangent (-tz, tx) is right of ref
  const dx0 = b.position.x - p.x, dz0 = b.position.z - p.z;
  const refRightErr = dx0 * (-p.tz) + dz0 * p.tx;
  const headingErr = WRAP(yaw - p.yaw);
  const moveErr = WRAP(move - p.move);
  const slipErr = WRAP(slip - p.slip);

  const slots = v.timeAttackSpeedSlots().filter(s => s >= 0).length;
  const gauge = v.mainGaugeRatio();
  const pending = v.tuning.driftMaxGauge > 0
    ? Math.min(1, (rt.committedGauge + rt.pendingGauge) / v.tuning.driftMaxGauge) : gauge;

  // Distance to next reference nitro onset
  let distToNitro = 150;
  for (const o of ref.nitroOnsets) {
    if (o.arc >= proj.arc - 12) {
      distToNitro = o.arc - proj.arc;
      break;
    }
  }

  const clip = (x, lo = -1, hi = 1) => Math.max(lo, Math.min(hi, x));

  const obs = [
    // Vehicle kinematics (10)
    clip(kph / 300, 0, 1.5),
    clip(rt.localForwardSpeed / 90, -1, 1.5),
    clip(rt.localRightSpeed / 70, -1.5, 1.5),
    clip(b.angularVelocity.y / 3.5, -1.5, 1.5),
    clip(slip / 1.4, -1.5, 1.5),
    rt.activeDrift ? 1 : 0,
    rt.oneSubstepDrift ? 1 : 0,
    clip(rt.driftDecay / 0.4, 0, 1),
    rt.driftGaugeWindow ? 1 : 0,
    rt.driftLifecycleB50 > 0 ? 1 : 0,

    // Booster / resource state (6)
    gauge,
    pending,
    clip(slots / 2, 0, 1),
    (rt.physicsState === 3 || rt.physicsState === 4) ? 1 : 0,
    rt.physicsState === 10 ? 1 : 0,
    rt.physicsState === 1 ? 1 : 0,

    // Reference alignment & progress (9: includes lap indicator & full 2-lap normalized arc)
    clip(proj.arc / 7500, 0, 1.1),
    env.coordinator.route.lap >= 2 ? 1 : 0,
    clip(refRightErr / 10, -1.5, 1.5),
    clip(headingErr / Math.PI, -1, 1),
    clip(moveErr / Math.PI, -1, 1),
    clip(slipErr / Math.PI, -1, 1),
    clip((kph - p.kph) / 60, -1.5, 1.5),
    clip(p.slip / 1.4, -1.5, 1.5),
    clip(distToNitro / 100, -0.5, 1.5),
  ];

  // Future reference preview at 4 lookahead horizons (4 * 3 = 12 dims: local right, local fwd, target slip)
  // Dense points are every 20ms (~1.5m), so index offsets [6, 15, 30, 50] cover ~120ms..1000ms ahead!
  for (const step of [6, 15, 30, 50]) {
    const q = ref.dense[Math.min(ref.dense.length - 1, proj.idx + step)];
    const rx = q.x - b.position.x, rz = q.z - b.position.z;
    const scale = Math.max(8, step * 1.5);
    obs.push(
      clip((rx * right.x + rz * right.z) / scale, -1.5, 1.5),
      clip((rx * fwd.x + rz * fwd.z) / scale, -1.5, 1.5),
      clip(q.slip / 1.4, -1.5, 1.5),
    );
  }

  // Previous key memory (5 bits: W, L, R, Shift, Nitro) — essential so neural net knows overlapping chord 29!
  obs.push(
    (prevMask & 1) ? 1 : 0,
    (prevMask & 4) ? 1 : 0,
    (prevMask & 8) ? 1 : 0,
    (prevMask & 16) ? 1 : 0,
    (prevMask & 32) ? 1 : 0,
    (prevMask & 64) ? 1 : 0,
    clip(v.timeAttackTachometerGauges().instantRatio ?? 0, 0, 1),
    v.timeAttackTachometerExceed().usable ? 1 : 0,
    v.timeAttackTachometerExceed().active ? 1 : 0,
  );

  // 5 wall distance rays in vehicle local frame
  for (const angle of [-1.1, -0.5, 0, 0.5, 1.1]) {
    const dx = (fwd.x * Math.cos(angle) + right.x * Math.sin(angle)) * 45;
    const dz = (fwd.z * Math.cos(angle) + right.z * Math.sin(angle)) * 45;
    const hit = env.world.rayQuery({ x: b.position.x, y: b.position.y + 0.5, z: b.position.z }, { x: dx, y: 0, z: dz }, true);
    obs.push(hit ? clip(Math.hypot(hit.point.x - b.position.x, hit.point.z - b.position.z) / 45, 0, 1) : 1);
  }

  // Multi-frequency Fourier spatial encoding of track arc length (full 2-lap 8000m alias-free, zero clock dependence!)
  // 10 frequencies [1..512] -> ~15cm spatial resolution across all 7,543m with zero Lap 1 / Lap 2 aliasing.
  const phase = (proj.arc / 8000) * Math.PI * 2;
  for (const freq of [1, 2, 4, 8, 16, 32, 64, 128, 256, 512]) {
    obs.push(Math.sin(phase * freq), Math.cos(phase * freq));
  }

  return { obs, proj }; // Total: 51 + 20 = 71 dims
}

function _runLiveClosedLoop(sim, ref, goldenTable, startOffset, maxTicks, cfg, onTick) {
  const { env, patch, dualAuto } = sim;
  const asset = getAsset();
  env.reset(startOffset);
  const v = env.vehicle;
  Object.assign(v.tuning, patch);
  v.runtime.liveForwardAccel = v.tuning.forwardAccel;
  v.runtime.liveDragFactor = v.tuning.dragFactor;
  v.setDualBoostAuto(dualAuto);

  const raceClock = new TimeAttackLifecycle();
  raceClock.startAtMs = env.now;
  const kb = keyboardInput();
  const anim = new KartBodyAnimation(asset.clips.map(b => b && readKartSequence(b)), { nodes: new Map() });
  const host = { animation: anim, visual: asset.meta.bodyAnimation };
  anim.reset(env.now);
  let prevAudio = 0;

  const slots = () => v.timeAttackSpeedSlots().filter(s => s >= 0).length;
  const releases = [];
  const gains = [];
  const send = (cmd, st) => {
    const beforeUse = cmd.kind === 'use-item-or-booster' ? slots() : 0;
    v.handleDrivingCommand(cmd, st);
    if (cmd.kind === 'use-item-or-booster' && slots() < beforeUse) releases.push(env.elapsed + 16);
    if ((cmd.kind === 'forward-down' || cmd.kind === 'forward-up') && raceClock.isStartBoosterWindow(env.now))
      v.startRaceBooster();
  };

  const keys = [];
  let rowHint = 0;
  let refHint = 0;
  let prevMask = 0;
  let prevX = v.body.position.x, prevZ = v.body.position.z;
  let gateHit = null;

  for (let tick = 0; tick < maxTicks; tick++) {
    const b = v.body, u = b.linearVelocity, rt = v.runtime;
    const kph = Math.hypot(u.x, u.z) * 3.6;
    const yaw = Math.atan2(b.forward.x, b.forward.z);
    const move = kph > 1 ? Math.atan2(u.x, u.z) : yaw;
    const stock = slots();

    // Match current vehicle state to golden trajectory (exact pre-tick state alignment!)
    let match;
    if (!cfg.useArcSync || tick < cfg.launchEndTick) {
      const idx = Math.min(goldenTable.rows.length - 1, tick);
      const r = goldenTable.rows[idx];
      const dx = b.position.x - r.x, dz = b.position.z - r.z;
      match = { idx, row: r, rightErr: dx * (-r.tz) + dz * r.tx, alongErr: dx * r.tx + dz * r.tz, dist: Math.hypot(dx, dz) };
      rowHint = idx;
    } else {
      match = goldenTable.matchByArc(b.position.x, b.position.z, rowHint);
      rowHint = match.idx;
    }

    const r = match.row;
    let mask = r.key;

    // 1) Launch alignment: smoothly drive (x - x*, vx - vx*) -> (0, 0) BEFORE first drift!
    if (tick >= cfg.launchStartTick && tick < cfg.launchEndTick && !(mask & 16)) {
      const rightVelErr = (u.x - r.vx) * (-r.tz) + (u.z - r.vz) * r.tx;
      const projectedRight = match.rightErr + cfg.launchVelGain * rightVelErr;
      if (Math.abs(match.rightErr) > cfg.launchDeadband || Math.abs(rightVelErr) > 0.08) {
        if (projectedRight > cfg.launchDeadband) {
          mask = (mask & ~12) | 4; // Steer LEFT
        } else if (projectedRight < -cfg.launchDeadband) {
          mask = (mask & ~12) | 8; // Steer RIGHT
        } else {
          mask = mask & ~12; // Straighten when aligned
        }
      }
    }
    // 2) Mid-course closed-loop steering feedback on non-Shift, low-slip frames only when off-tube
    else if (tick >= cfg.launchEndTick && !(mask & 16) && !rt.activeDrift && Math.abs(r.slipDeg) < 22) {
      const rightVelErr = (u.x - r.vx) * (-r.tz) + (u.z - r.vz) * r.tx;
      const projectedRight = match.rightErr + cfg.midVelGain * rightVelErr;
      if (projectedRight > cfg.midDeadband) {
        mask = (mask & ~12) | 4;
      } else if (projectedRight < -cfg.midDeadband) {
        mask = (mask & ~12) | 8;
      }
    }

    // 3) Event-driven nitro safeguard: if stock is ready and we passed golden release arc without releasing, trigger Ctrl!
    if (stock > 0 && rt.physicsState === 0 && !(mask & 32)) {
      const nextRel = goldenTable.releaseArcs[releases.length];
      if (nextRel && r.arc >= nextRel.arc - cfg.nitroLeadArc) {
        mask |= 32;
      }
    }

    // Optional callback to record (obs, mask) for neural teacher training!
    if (onTick) {
      const { obs, proj } = extractTeacherObservation(env, ref, null, prevMask, refHint);
      refHint = proj.idx;
      onTick({ tick, obs, mask, proj, match });
    }

    keys.push(mask);
    prevMask = mask;

    const input = kb.apply(mask, send);
    env.now += 16; env.elapsed += 16; env.steps++;
    env.coordinator.run(env.now, input);
    const ai = v.consumeKartAnimationInput();
    if (ai) updateGhostVisualAnimation(host, env.now, ai.physicsState, ai.dualMode, ai.displaySpeedKmh);
    else anim.updateCurrentState(env.now);
    const audio = v.audioState();
    if (audio !== prevAudio && audio === 10 && v.dualBoosterMode() === 3 && asset.dualUse) anim.enterDualUse();
    prevAudio = audio;
    v.setAnimationSlot(anim.state);
    const beforeRefill = slots();
    if (v.updateModeInventory() && slots() > beforeRefill) gains.push(env.elapsed);

    const hit = ref.gate.detect(prevX, prevZ, b.position.x, b.position.z, env.elapsed - 16, env.elapsed, env.coordinator.route.distance);
    if (hit) {
      gateHit = { ...hit, tick: tick + 1 };
      break;
    }
    prevX = b.position.x; prevZ = b.position.z;
  }

  // Re-evaluate through sim.runSequence for clean unified Fidelity Report
  const res = sim.runSequence(keys, {
    startOffset,
    captureTrace: true,
    stopAtGate: (x0, z0, x1, z1, t0, t1, dist) => ref.gate.detect(x0, z0, x1, z1, t0, t1, dist),
  });
  const fidelity = evaluateFidelity(res, ref);
  return { keys, result: res, fidelity };
}

/**
 * Evaluate a trained Neural Teacher Policy (given predictFn(obs) -> keyMask) in closed loop!
 */
export function runNeuralTeacher(sim, ref, predictFn, { startOffset = 0, maxTicks = 720, onTick = null } = {}) {
  const { env, patch, dualAuto } = sim;
  const asset = getAsset();
  env.reset(startOffset);
  const v = env.vehicle;
  Object.assign(v.tuning, patch);
  v.runtime.liveForwardAccel = v.tuning.forwardAccel;
  v.runtime.liveDragFactor = v.tuning.dragFactor;
  v.setDualBoostAuto(dualAuto);

  const raceClock = new TimeAttackLifecycle();
  raceClock.startAtMs = env.now;
  const kb = keyboardInput();
  const anim = new KartBodyAnimation(asset.clips.map(b => b && readKartSequence(b)), { nodes: new Map() });
  const host = { animation: anim, visual: asset.meta.bodyAnimation };
  anim.reset(env.now);
  let prevAudio = 0;

  const send = (cmd, st) => {
    v.handleDrivingCommand(cmd, st);
    if ((cmd.kind === 'forward-down' || cmd.kind === 'forward-up') && raceClock.isStartBoosterWindow(env.now))
      v.startRaceBooster();
  };

  const keys = [];
  let refHint = 0;
  let prevMask = 0;
  let prevX = v.body.position.x, prevZ = v.body.position.z;

  for (let tick = 0; tick < maxTicks; tick++) {
    const { obs, proj } = extractTeacherObservation(env, ref, null, prevMask, refHint);
    refHint = proj.idx;
    const mask = predictFn(obs, { tick, env, proj, prevMask });
    if (onTick) onTick({ tick, obs, mask, proj });
    keys.push(mask);
    prevMask = mask;

    const input = kb.apply(mask, send);
    env.now += 16; env.elapsed += 16; env.steps++;
    env.coordinator.run(env.now, input);
    const ai = v.consumeKartAnimationInput();
    if (ai) updateGhostVisualAnimation(host, env.now, ai.physicsState, ai.dualMode, ai.displaySpeedKmh);
    else anim.updateCurrentState(env.now);
    const audio = v.audioState();
    if (audio !== prevAudio && audio === 10 && v.dualBoosterMode() === 3 && asset.dualUse) anim.enterDualUse();
    prevAudio = audio;
    v.setAnimationSlot(anim.state);
    v.updateModeInventory();

    const b = v.body;
    const hit = ref.gate.detect(prevX, prevZ, b.position.x, b.position.z, env.elapsed - 16, env.elapsed, env.coordinator.route.distance);
    if (hit) break;
    prevX = b.position.x; prevZ = b.position.z;
  }

  const res = sim.runSequence(keys, {
    startOffset,
    captureTrace: true,
    stopAtGate: (x0, z0, x1, z1, t0, t1, dist) => ref.gate.detect(x0, z0, x1, z1, t0, t1, dist),
  });
  const fidelity = evaluateFidelity(res, ref);
  return { keys, result: res, fidelity };
}
