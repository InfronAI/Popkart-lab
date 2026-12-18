import { atTime } from '../public/controls.js';

// Keep the physics samples inside the readiness window and its first exit tick.
export function dualWindowRecorder(vehicle) {
  const rows = [];
  let wasReady = false, releasedAt = null;
  return {
    release(time) { releasedAt = time; },
    sample(time) {
      const state = vehicle.audioState();
      const ready = (state === 3 || state === 4) && vehicle.dualBoosterMode() === 1;
      if (ready || wasReady) {
        const row = [time, vehicle.dualBoosterReadyRemainingMs(), vehicle.displaySpeedKmh(), state, vehicle.dualBoosterState()];
        if (!ready && releasedAt !== null && state === 0) row.push(releasedAt);
        rows.push(row);
      }
      wasReady = ready;
      releasedAt = null;
    },
    snapshot(full, time) {
      return { minSpeedKmh: Math.fround(vehicle.tuning.dualTransLowSpeed),
        rows: full ? rows.slice() : rows.slice(Math.max(0, atTime(rows, time - 2048))) };
    },
  };
}
