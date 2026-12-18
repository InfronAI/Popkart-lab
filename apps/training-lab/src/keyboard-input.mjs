import { DrivingAction, DrivingInputAccumulator } from '../../../KartSim/client/src/input/driving-input.ts';

const actions = [DrivingAction.Forward, DrivingAction.Reverse, DrivingAction.SteerLeft,
  DrivingAction.SteerRight, DrivingAction.Drift, DrivingAction.UseItemOrBooster, DrivingAction.GaugeState];

// Browser events provide ordered intermediate masks. Video frames provide only the final mask.
// For simultaneous differences in a sampled mask, release old keys first, then press in bit order.
export function keyboardInput() {
  const accumulator = new DrivingInputAccumulator();
  let held = 0;
  return {
    apply(tick, report) {
      for (const next of Array.isArray(tick) ? tick : [tick]) {
        const changed = held ^ next;
        if (!changed) continue;
        for (const down of [false, true]) {
          for (let i = 0; i < actions.length; i++) {
            const bit = 1 << i;
            if ((changed & bit) && !!(next & bit) === down)
              accumulator.dispatchOne({ action: actions[i], down }, command => report(command, accumulator.snapshot()));
          }
        }
        held = next;
      }
      return accumulator.snapshot();
    },
  };
}

// The high bit links intermediate masks to the same tick; an ordinary mask commits it.
// Existing one-byte journals retain exactly the same encoding.
export function encodeTicks(ticks) {
  const bytes = [];
  for (const tick of ticks) {
    if (!Array.isArray(tick)) { bytes.push(tick); continue; }
    tick.forEach((mask, i) => bytes.push(i + 1 === tick.length ? mask : 128 | mask));
  }
  return Buffer.from(bytes);
}
export function restoreTicks(bytes, tick) {
  let start = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] & 128) continue;
    tick(i === start ? bytes[i] : Array.from(bytes.subarray(start, i + 1), value => value & 127));
    start = i + 1;
  }
  return start;
}
