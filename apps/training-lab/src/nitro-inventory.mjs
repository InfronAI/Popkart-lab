import { setImmediate as yieldLoop } from 'node:timers/promises';
import { rewardBreakdown } from './reward-breakdown.mjs';

// Inventory can refill during the first physics tick. Sample the command itself
// so a refill cannot hide a successful spend in a later HUD reading.
export function observeDrivingCommands(vehicle, onCommand) {
  const handle = vehicle.handleDrivingCommand;
  const stock = () => vehicle.timeAttackSpeedSlots().filter(slot => slot >= 0).length;
  vehicle.handleDrivingCommand = function(command, input) {
    const use = command.kind === 'use-item-or-booster';
    const before = use ? stock() : undefined;
    const ready = command.kind === 'forward-up' && vehicle.dualBoosterMode() === 1 &&
      (vehicle.audioState() === 3 || vehicle.audioState() === 4);
    const result = handle.call(this, command, input);
    onCommand(command, use ? { stockBefore: before, stockAfter: stock() } : undefined, ready && vehicle.audioState() === 0);
    return result;
  };
}

export function nitroRecorder() {
  const rows = [];
  return {
    sample(time, vehicle) {
      const slots = vehicle.timeAttackSpeedSlots();
      const stock = slots.filter(slot => slot >= 0).length;
      const charge = Math.round(Math.max(0, Math.min(1, vehicle.mainGaugeRatio())) * 100);
      const last = rows.at(-1);
      if (!last || last[1] !== stock || last[2] !== charge ||
          slots.length !== last[3].length || slots.some((id, i) => id !== last[3][i]))
        rows.push([time, stock, charge, slots.slice()]);
    },
    snapshot(full, elapsed) {
      if (full) return rows.slice();
      // Include the state carried into the oldest rendered live tick.
      const first = rows.findLastIndex(row => row[0] <= elapsed - 2048);
      return rows.slice(Math.max(0, first));
    },
  };
}

// Reuse a single, pose-checked simulation pass for missing telemetry. For
// reward components, also verify the original decision, time and logged reward.
export async function restoreReplayReadings(replay, config) {
  const trace = replay.controls, poses = replay.poses;
  if (!trace?.complete || trace.source !== 'simulator-decisions' || !trace.samples?.length ||
    !Number.isFinite(trace.startOffset) || !poses?.length || poses[0][0] !== 0) return null;
  // Load the normal recording path only for a historical resimulation.
  const { createRecordedEnvironment } = await import('./recording.mjs');
  const env = await createRecordedEnvironment(config);
  if (Object.keys(env.signature).some(k => env.signature[k] !== replay.signature?.[k])) return null;
  env.reset(trace.startOffset);
  let checked = 0;
  function posesMatch() {
    while (checked < env.poses.length) {
      const actual = env.poses[checked], saved = poses[checked++];
      if (!saved || actual.length !== saved.length || actual.some((n, i) => n !== saved[i])) return false;
    }
    return true;
  }
  if (!posesMatch()) return null;
  let rewards = replay.decisions?.length === trace.samples.length ? [] : null;
  for (const [start, end, action] of trace.samples) {
    if (env.done || env.elapsed !== start) return null;
    const previousDistance = env.previousDistance, previousCrashes = env.vehicle.runtime.resultCrashCount;
    const transition = env.step(action);
    if (env.elapsed !== end || !posesMatch()) return null;
    if (rewards) {
      const d = replay.decisions[rewards.length];
      const parts = d.timeMs === start && d.endMs === end && d.action === action && d.reward === transition.reward
        ? rewardBreakdown(env, previousDistance, previousCrashes, transition.reward) : null;
      if (parts) rewards.push(parts);
      else rewards = null;
    }
    if (env.steps % 32 === 0) await yieldLoop();
  }
  if (checked !== poses.length || env.elapsed !== replay.result.timeMs) return null;
  const { controls, nitroInventory, dualWindow, boostSounds, collisionSounds, landingContacts, riderMotion, referenceComparison, driftInputs,
    wheels, camera, air, blurTransitions, boosterStates, chargerStates, exceedGauge } = env.replay();
  const usesByTime = new Map();
  for (const { timeMs, kind, stockBefore, stockAfter } of controls.commands) {
    if (kind === 'use-item-or-booster') usesByTime.set(timeMs, { stockBefore, stockAfter });
  }
  return { nitroInventory, usesByTime, rewards, dualWindow, boostSounds, collisionSounds, landingContacts, riderMotion, referenceComparison,
    driftInputs, wheels, camera, air, blurTransitions, boosterStates, chargerStates, exceedGauge };
}

export async function restoreNitro(replay, config) {
  return (await restoreReplayReadings(replay, config))?.nitroInventory ?? null;
}
