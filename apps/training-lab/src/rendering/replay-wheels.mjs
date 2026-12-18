import { actionIndexAt, actionSteer, atTime } from '../../public/controls.js';

// Legacy replays have no measured suspension. Use signed body-forward speed
// and the recorded input interval to estimate the steering force's speed gate.
const legacy = new WeakMap();
function legacyWheelRows(run, spec) {
  if (legacy.has(run)) return legacy.get(run);
  const poses = run.poses?.length ? run.poses : null, points = poses ?? run.frames;
  const samples = run.controls?.samples, definitions = run.controls?.definitions;
  let distance = 0, envelope = 0;
  const rows = points.map((p, i) => {
    if (i === 0) return [p[0], 0, 0, 0, 0, 0, 0];
    const prev = points[i - 1], dt = (p[0] - prev[0]) / 1000;
    const dx = p[1] - prev[1], dy = p[3] - prev[3], dz = p[2] - prev[2];
    const travelled = Math.hypot(dx, dy, dz);
    distance += travelled;
    let forward = dt > 0 ? travelled / dt : 0;
    if (poses && dt > 0) {
      const [, , , , w, x, nz, y] = prev, z = -nz;
      forward = (dx * 2 * (x * z + w * y) + dy * 2 * (y * z - w * x) +
        dz * (1 - 2 * (x * x + y * y))) / dt;
    }
    const control = samples?.[actionIndexAt(samples, prev[0])];
    const endFrame = Math.min(run.frames.length - 1, atTime(run.frames, prev[0]) + 1);
    const id = control?.[2] ?? run.frames[endFrame][5];
    const action = definitions?.[id];
    let steer = actionSteer(definitions, id);
    if (run.controls?.source === 'video-hud' || ['human-keymask-v2', 'human-keymask-v3', 'human-keymask-v4', 'human-keymask-v5'].includes(run.signature?.action)) {
      const changes = run.controls?.steering;
      const direction = changes?.[atTime(changes, prev[0])]?.[1] ?? steer;
      steer = -direction;
    }
    const angle = steer * spec.maxSteerDeg * Math.PI / 180 * Math.exp(-Math.abs(forward / spec.steerConstraint));
    const throttle = action?.forward ?? (id >= 0 && id <= 7);
    if (!(throttle && envelope * angle > 0 && Math.abs(envelope) < Math.abs(angle))) envelope = angle;
    return [p[0], distance, envelope, 0, 0, 0, 0];
  });
  legacy.set(run, rows);
  return rows;
}
export function wheelsAt(run, time, spec) {
  const rows = run.wheels?.rows ?? legacyWheelRows(run, spec);
  const i = Math.max(0, atTime(rows, time)), a = rows[i], b = rows[i + 1] ?? a;
  const t = Math.max(0, Math.min(1, (time - a[0]) / (b[0] - a[0] || 1)));
  const mix = j => a[j] + t * (b[j] - a[j]);
  return { roll: mix(1), steer: spec.ignoreSteer ? 0 : 3 * mix(2),
    travel: [3, 4, 5, 6].map(j => spec.fixed ? 0 : mix(j)) };
}

export function poseWheel(mesh, binding, state) {
  const wheel = binding.slot - 1;
  // Source geometry uses Z-up and X across the axle; the anchor is its
  // original parent in the already converted Three.js vehicle coordinates.
  mesh.rotation.set(wheel < 0 ? 0 : state.roll, 0, wheel < 2 ? state.steer : 0, 'ZYX');
  if (wheel >= 0) mesh.position.set(0, 0, state.travel[wheel]);
}
