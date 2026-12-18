import { KartAirEffect, ClientRandom } from '../../../../KartSim/client/src/generated/vehicle.js?race-air';
import { a5 as Camera, H as Vector3, s5 as Quaternion } from '../../../../KartSim/client/src/generated/vendor.js';
import { atTime } from '../../public/controls.js';

const epoch = 10000, seed = 1;
const cameraAtOrigin = new Camera();
// Use the release's emitter, particle movement and renderer. A seek can skip
// uploading intermediate triangles, since only the final tick will be drawn.
export class ReplayAir extends KartAirEffect {
  constructor(texture) {
    super(new ClientRandom(seed), texture);
    this.emitting = false;
    this.velocity = new Vector3();
  }
  writeGeometry() { this.emitting = true; }
  advance([time, speed, x, y, z]) {
    this.emitting = false;
    this.velocity.set(x ?? 0, y ?? 0, z ?? 0);
    this.update(epoch + time, speed, this.velocity, cameraAtOrigin, true);
  }
  draw(camera) {
    this.copyCameraPose(camera);
    if (this.emitting) super.writeGeometry();
    else this.object.geometry.setDrawRange(0, 0);
  }
  checkpoint(time) {
    return { time, random: this.random.state, emission: this.lastEmissionTick, emitting: this.emitting,
      particles: this.particles.map(p => [p.angle, p.frame, ...p.position.toArray()]) };
  }
  restore(checkpoint) {
    this.random.state = checkpoint?.random ?? seed;
    this.previousUpdateTick = undefined;
    this.lastEmissionTick = checkpoint?.emission ?? 0;
    this.emitting = checkpoint?.emitting ?? false;
    this.particles = (checkpoint?.particles ?? []).map(([angle, frame, x, y, z]) =>
      ({ angle, frame, position: new Vector3(x, y, z) }));
    this.reset();
  }
}

// Save the motion input in camera coordinates. The release normalizes it before
// moving the particles; the same quantized input drives full and live playback.
export function airInput(time, speed, velocity, inverseCamera) {
  if (Math.fround(speed) <= 170) return [time, 0];
  const v = new Vector3(velocity.x, velocity.y, velocity.z).applyQuaternion(inverseCamera);
  const round = n => Math.round(n * 10000) / 10000;
  return [time, speed, round(v.x), round(v.y), round(v.z)];
}

export function airRecorder() {
  const air = new ReplayAir(null), rows = [], checkpoints = [];
  let time = 0, checkpointAt = -Infinity;
  return {
    update(t, speed, velocity, camera) {
      time = t;
      if (speed > 170 || rows.at(-1)?.[1] !== 0) {
        const row = speed > 170 ? airInput(t, speed, velocity, camera()) : [t, 0];
        air.advance(row);
        rows.push(row);
      }
      if (time - checkpointAt >= 512) {
        checkpoints.push(air.checkpoint(time));
        if (checkpoints.length > 6) checkpoints.shift();
        checkpointAt = time;
      }
    },
    snapshot(full) {
      if (full) return { source: 'physics', rows: rows.slice() };
      const base = checkpoints.findLast(point => point.time <= time - 2048) ?? checkpoints[0];
      return { source: 'physics', base, rows: rows.slice(atTime(rows, base.time) + 1) };
    },
  };
}

const legacy = new WeakMap();
function legacyInputs(run) {
  if (legacy.has(run)) return legacy.get(run);
  const rows = [], poses = run.poses ?? [], cameras = run.camera?.rows ?? [];
  let fi = 0, ci = 0;
  const orientation = new Quaternion(), bq = new Quaternion(), velocity = new Vector3();
  for (let i = 0; i < poses.length && cameras.length && run.frames.length; i++) {
    const pose = poses[i], t = pose[0];
    while (run.frames[fi + 1]?.[0] <= t) fi++;
    const a = run.frames[fi], b = run.frames[fi + 1] ?? a;
    const blend = Math.max(0, Math.min(1, (t - a[0]) / (b[0] - a[0] || 1)));
    const speed = a[4] + (b[4] - a[4]) * blend;
    if (speed <= 170 && rows.at(-1)?.[1] === 0) continue;
    while (cameras[ci + 1]?.[0] <= t) ci++;
    const c = cameras[ci], d = cameras[ci + 1] ?? c;
    orientation.fromArray(c, 4).slerp(bq.fromArray(d, 4),
      Math.min(1, Math.max(0, (t - c[0]) / (d[0] - c[0] || 1)))).invert();
    const prev = poses[i - 1] ?? pose, dt = 1000 / (t - prev[0] || 1);
    velocity.set((pose[1] - prev[1]) * dt, (pose[3] - prev[3]) * dt, (pose[2] - prev[2]) * dt);
    rows.push(airInput(t, speed, velocity, orientation));
  }
  legacy.set(run, rows);
  return rows;
}

export function replayAir(texture) {
  const air = new ReplayAir(texture);
  let lastRun, lastTime = -Infinity;
  return { object: air.object, draw(run, time, camera) {
    const id = run?.liveId || run?.artifactId || run;
    const base = run?.air?.base;
    const rows = run?.air?.rows ?? (run ? legacyInputs(run) : []);
    if (lastRun !== id || time < lastTime || (base && lastTime < base.time)) {
      air.restore(base && time >= base.time ? base : undefined);
      lastTime = base?.time ?? -Infinity;
    }
    for (let i = atTime(rows, lastTime) + 1; i < rows.length && rows[i][0] <= time; i++)
      air.advance(rows[i]);
    air.draw(camera);
    lastRun = id;
    lastTime = time;
  } };
}
