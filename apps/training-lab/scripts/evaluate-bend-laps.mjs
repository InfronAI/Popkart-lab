// Run the frozen section policies on one continuous keyboard drive from the starting grid.
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadBendBase } from '../src/bend-base.mjs';
import { config, driveCorner } from '../src/bend-course.mjs';
import { slideControl } from '../src/drag-training.mjs';
import { createKeyboardDrive } from '../src/human-drive.mjs';
import { driveLanding } from '../src/landing-training.mjs';
import { linkControl, linkEvidence } from '../src/link-training.mjs';
import { chooseFollowup, repeatOutcome } from '../src/repeat-training.mjs';
import { ACTIONS, guideAction } from '../src/simulator.mjs';
import { readJson, atomicJson } from '../src/storage.mjs';
import { dataDirectory } from '../src/user-context.mjs';

const [linkId, dragId, landingId, output, variant = 'approach', offsetList] = process.argv.slice(2);
if (!output) throw Error('Usage: evaluate-bend-laps.mjs <Link Experiment> <Drift Experiment> <Landing Drift Experiment> <Output JSON> [approach|direct] [Offset meters, comma separated]');
if (!['approach', 'direct'].includes(variant)) throw Error('Entry method should be approach or direct');
function report(id, kind) {
  const saved = readJson(path.join(dataDirectory(), 'bend-training', id, 'report.json'));
  assert.equal(saved.id, id);
  assert.equal(saved.kind, kind);
  assert.equal(saved.track, config.trackId);
  assert.equal(saved.vehicle, config.vehicleId);
  return saved;
}
const link = report(linkId, 'link'),
  drag = report(dragId, 'drag'),
  landing = report(landingId, 'landing');
assert.equal(link.baseId, drag.baseId);
const { parent, line, frozen } = loadBendBase(link.baseId);
function choose(model, goal) {
  return (state) => {
    const { action } = chooseFollowup(model, state, goal);
    return { plan: model.plans[action] };
  };
}
function routeMask(env) {
  const a = ACTIONS[guideAction(env.observe())];
  // Native keyboard right is bit 8. The steering axis in the physics API points left.
  return (
    (a.forward || 0) | (a.reverse ? 2 : 0) | (a.steer < 0 ? 8 : a.steer > 0 ? 4 : 0) | (a.boost ? 32 : 0)
  );
}
// Match the specialist's training approach using steering and pedals on the live kart.
function approachMask(vehicle) {
  const { position, forward } = vehicle.body;
  if (position.z > -565 || position.z <= -725 || Math.abs(position.x - 144) > 23 || forward.z >= 0) return;
  const heading = Math.atan2(forward.x, -forward.z);
  const error = Math.atan2(143.78 - position.x, 25) - heading;
  const speed = vehicle.displaySpeedKmh();
  const pedal = speed <= 185 ? 1 : speed > 190 ? 2 : 0;
  return pedal | (error > 0.025 ? 8 : error < -0.025 ? 4 : 0);
}

function sectionAt(vehicle) {
  const { x, z } = vehicle.body.position;
  if (Math.abs(x - 144) < 23 && z <= -725 && z >= -740 && vehicle.body.forward.z < 0) return 'sharp';
  if (Math.abs(x - 866) < 28 && z >= -600 && z <= -583 && vehicle.body.forward.z > 0) return 'gentle';
  if (x <= 265 && x >= 250 && Math.abs(z + 338) < 22 && vehicle.body.forward.x < 0) return 'landing';
}

async function race(mode, offset) {
  const drive = await createKeyboardDrive(config, {
    inputVersion: 5,
    startBoosterWindow: true,
    startOffset: offset,
  });
  const { env } = drive,
    v = env.vehicle;
  const sections = [],
    lapEnds = [],
    visited = new Set();
  let lap = env.world.getRouteState(v).lap,
    mask;
  while (!env.done) {
    const section = sectionAt(v),
      key = lap + '/' + section;
    if (section && !visited.has(key)) {
      visited.add(key);
      const entry = { section, speed: 185, offset: 0 };
      const start = env.elapsed;
      if (section === 'landing') {
        const pick = mode === 'normal' ? () => ({ plan: null }) : choose(landing.model, 'pace');
        const r = driveLanding(drive, entry, pick);
        sections.push({
          lap,
          section,
          start,
          end: env.elapsed,
          clean: r.exit,
          request: r.request,
          landing: r.landing,
          takeoff: r.takeoff?.ms,
          landingDrift: r.landingDrift,
          short: r.short,
          collisions: r.collisions,
        });
      } else {
        const options = { keepReplay: true };
        if (section === 'sharp') {
          if (mode === 'link') options.afterRelease = linkControl(choose(link.model, 'practice'));
          if (mode === 'drag')
            options.afterRelease = slideControl(
              choose(drag.model, 'practice'),
              false,
              v.runtime.resultCrashCount,
            );
          if (mode === 'repeat') {
            const pick = choose(parent.repeat.model, 'practice');
            options.chooseRepeat = (state) => pick(state).plan;
          }
        }
        const pick = mode === 'normal' ? () => ({ action: 0 }) : (_, obs) => frozen.pick(obs, true);
        const r = driveCorner(drive, line, entry, pick, options);
        sections.push({
          lap,
          section,
          start,
          end: env.elapsed,
          clean: r.exit,
          collisions: r.collisions,
          gate: r.gate,
          actions: r.decisions.map((d) => d.action),
          accepted: r.accepted,
          boosts: r.replay.shortBoostActivations.filter((t) => t >= r.gate.time),
          ...(mode === 'link' && section === 'sharp' && linkEvidence(r.replay, r.gate.time)),
          ...(options.chooseRepeat && { doubleBoost: repeatOutcome(r).doubleBoost }),
          ...(mode === 'drag' && section === 'sharp' && { slideMs: options.afterRelease.result().duration }),
          ...(options.afterRelease && { plan: options.afterRelease.result().choice?.plan }),
        });
      }
      mask = undefined;
    } else {
      if (mask === undefined || env.steps % 4 === 0) mask = routeMask(env);
      const approach = variant === 'approach' ? approachMask(v) : undefined;
      drive.tick(approach ?? mask);
    }
    const nowLap = env.world.getRouteState(v).lap;
    if (nowLap > lap && nowLap >= 2) lapEnds.push(env.elapsed);
    lap = nowLap;
  }
  const r = drive.snapshot(true),
    gains = r.stockEvents.gains.length;
  const uses = r.stockEvents.uses.reduce((sum, [, before, after]) => sum + before - after, 0);
  const initial = r.frames[0].at(-1),
    remaining = v.timeAttackSpeedSlots().filter((slot) => slot >= 0).length;
  assert.equal(initial + gains - uses, remaining, 'Nitro stock not leveled');
  if (r.result.completed) assert.equal(lapEnds.length, config.laps);
  return {
    mode,
    offset,
    completed: r.result.completed,
    reason: r.result.reason,
    timeMs: env.elapsed,
    progress: r.result.progress,
    lapMs: lapEnds.map((t, i) => t - (lapEnds[i - 1] ?? 0)),
    collisions: r.result.collisions,
    nitro: {
      initial,
      gains,
      uses,
      remaining,
      utilization: initial + gains ? uses / (initial + gains) : null,
    },
    sections,
  };
}

const rows = [];
try {
  const offsets = offsetList === undefined
    ? (variant === 'direct' ? [-0.65, 0, 0.65] : [-0.65, 0, 0.65, -1.15, 0.4, 1.15])
    : offsetList.split(',').map(value => value.trim() ? Number(value) : NaN);
  if (!offsets.every(Number.isFinite)) throw Error('Start offset should be finite meters');
  for (const offset of offsets)
    for (const mode of ['normal', 'single', 'repeat', 'drag', 'link']) {
      const row = await race(mode, offset);
      rows.push(row);
      console.log(mode, offset, row.reason, row.timeMs, row.sections.length);
    }
  atomicJson(output, {
    track: config.trackId,
    vehicle: config.vehicleId,
    laps: config.laps,
    variant,
    seed: parent.seed,
    baseId: parent.id,
    linkId,
    dragId,
    landingId,
    rows,
  });
} finally {
  frozen.dispose();
}
