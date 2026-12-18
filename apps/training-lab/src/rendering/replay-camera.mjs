import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { KARTSIM } from '../config.mjs';

// Advance the client's chase controller on every physics tick. Keyframes are
// saved every 64 ms plus the latest tick, including shortened finishes.
export function cameraRecorder(runtime, source) {
  const drive = new runtime.Ol(new runtime.zB.constructor());
  drive.configureP3528ResolutionMode();
  const target = new runtime.Z9();
  const rotation = new runtime.s5(), inverse = new runtime.s5();
  const rows = [];
  let frame, timeMs, latest, regularAt, previousState, previousAction8, previousMode;
  function pack() {
    if (latest) return latest;
    drive.apply(target, frame);
    rotation.setFromRotationMatrix(target.matrix).normalize();
    const { x, y, z } = frame.position;
    const round = (n, precision) => Math.round(n * precision) / precision;
    return latest = [timeMs, ...[x, y, z].map(n => round(n, 10000)),
      ...rotation.toArray().map(n => round(n, 1000000)), round(frame.horizontalFovDegrees, 10000)];
  }
  function save() {
    if (rows.at(-1)?.[0] !== timeMs) rows.push(pack());
  }
  return {
    update(elapsed, input) {
      const changed = frame && (previousState !== input.stateCode || previousAction8 !== input.action8 ||
        previousMode !== input.motionMode);
      // Preserve both edges of an action transition; interpolation must not
      // spread a newly engaged boost backwards over a whole sample interval.
      if (changed) save();
      frame = drive.update(input);
      timeMs = elapsed;
      latest = null;
      if (regularAt === undefined || elapsed - regularAt >= 64) {
        save();
        regularAt = elapsed;
      } else if (changed) save();
      previousState = input.stateCode;
      previousAction8 = input.action8;
      previousMode = input.motionMode;
    },
    inverseRotation() {
      pack();
      return inverse.copy(rotation).invert();
    },
    snapshot(full = true) {
      let first = 0;
      if (!full) {
        first = rows.length - 1;
        while (first > 0 && rows[first][0] > timeMs - 2048) first--;
      }
      const samples = rows.slice(first);
      if (samples.at(-1)[0] !== timeMs) samples.push(pack());
      return { source, near: frame.near, far: frame.far, rows: samples };
    },
  };
}

const statusCodes = [0, 3, 4, 2, 18, 13, 14, 1];
let modules;
export async function cameraFromPoses(poses) {
  if (!poses?.length) return null;
  modules ??= Promise.all(['formats', 'world', 'vendor'].map(name =>
    import(pathToFileURL(path.join(KARTSIM, 'client/src/generated', name + '.js')).href)))
    .then(parts => Object.assign({}, ...parts));
  const runtime = await modules;
  const recorder = cameraRecorder(runtime, 'replay-poses');
  const body = runtime.kL();
  const motion = { body, motionMode: 0, wheelContact: true, motorcycleType: false,
    mrContact: false, hwContact: false, averageWheelHitNormal: body.up,
    effectiveReverseScalar: 1, eventScaleSecondary: { x: 1, y: 1, z: 1 } };
  for (let i = 0; i < poses.length; i++) {
    const [t, x, z, y, w, qx, qy, qz, status] = poses[i];
    // The native ghost decoder takes original game coordinates (x, -z, y).
    runtime.LL({ x, y: -z, z: y, quaternion: { w, x: qx, y: qy, z: qz } }, body);
    const prev = poses[i - 1];
    const rate = prev && t > prev[0] ? 1000 / (t - prev[0]) : 0;
    body.linearVelocity = { x: (x - (prev?.[1] ?? x)) * rate,
      y: (y - (prev?.[3] ?? y)) * rate, z: (z - (prev?.[2] ?? z)) * rate };
    motion.timestampMs = t;
    motion.stateCode = status & 8192 && !(status & 4096) ? 10 : statusCodes[status & 7];
    motion.action8 = !!(status & 32768);
    recorder.update(t, motion);
  }
  return recorder.snapshot();
}
