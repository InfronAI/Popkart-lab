import { KartDriftEffect, ClientRandom } from '../../../../KartSim/client/src/generated/vehicle.js?race-air';
import { s5 as Quaternion, H as Vector3 } from '../../../../KartSim/client/src/generated/vendor.js';
import { atTime } from '../../public/controls.js';

export async function replayDrift(definition, asset) {
  const archive = { exactCanonicalCandidates(path) {
    const name = definition.textures[path.toLowerCase()];
    if (!name) return [];
    return [{ virtualPath: path, bytes: async () => {
      const response = await fetch(asset(name));
      if (!response.ok) throw Error('Missing drift texture. ' + path);
      return new Uint8Array(await response.arrayBuffer());
    } }];
  } };
  const effect = await KartDriftEffect.load(archive, new ClientRandom(1), definition.setup);
  return driftPlayback(effect);
}

// The native skid can extend for 100 ms after the last drift tick. Keep its
// inputs through that tail, plus movement modes that emit without a drift.
export function driftRecorder() {
  const rows = [];
  let tailUntil = -1, time = 0;
  return {
    update(t, view) {
      time = t;
      const slip = view.roadSurface === 'slip';
      if (view.active || view.motionMode === 2 || view.motionMode === 3 || slip) tailUntil = t + 128;
      if (t > tailUntil) return;
      const flags = +view.contact | (+view.obstacleWheelHit << 1) | (+view.fullPhysicsBypass << 2) | (+slip << 3);
      const f = view.presentationForward, round = n => Math.round(n * 1000000) / 1000000;
      // Timing and gates retain native precision. The last three optional columns
      // preserve scaled vehicle attachments without expanding ordinary race records.
      const row = [t, flags, view.motionMode, view.speedKmh, view.forwardSpeed,
        ...view.rearWheelCompression.map(c => Math.fround(c - view.wheelCompressionBaseline)),
        round(f.x), round(f.y), round(f.z)];
      const scale = view.visualScale;
      if (scale && (scale.x !== 1 || scale.y !== 1 || scale.z !== 1)) row.push(scale.x, scale.y, scale.z);
      rows.push(row);
    },
    snapshot(full) { return full ? rows.slice() : rows.slice(atTime(rows, time - 2048 - 1) + 1); },
  };
}

// Integrate each recorded pose once on the replay clock. Rewind replays the
// emitter from the same seed. Upload only the final geometry on a long seek.
export function driftPlayback(effect) {
  const initialSeed = effect.random.state, rotation = new Quaternion();
  const position = new Vector3(), right = new Vector3(), forward = new Vector3(), up = new Vector3();
  const travel = new Vector3(), across = new Vector3(), scale = new Vector3();
  const frame = { position, right, forward, presentationRight: across, presentationForward: travel,
    presentationUp: up, rearWheelCompression: [0, 0], wheelCompressionBaseline: 0,
    obstacleWheelHit: false, fullPhysicsBypass: false, contact: true, motionMode: 0 };
  const upload = [effect.writeSkidGeometry, effect.writeDriftGeometry, effect.writeDrift2Geometry];
  effect.writeSkidGeometry = effect.writeDriftGeometry = effect.writeDrift2Geometry = () => {};
  let scope, last = -Infinity;
  return { object: effect.object, draw(run, time, track) {
    effect.skidMesh.material.color.setScalar(run?.appearance?.skidTintLinear ?? 1);
    const poses = run?.poses || [], id = run?.liveId || run?.artifactId || run;
    if (id !== scope || time < last || (Number.isFinite(last) && poses[0]?.[0] > last + 200)) {
      effect.reset(); effect.random.state = initialSeed;
      last = -Infinity; scope = id;
    }
    let changed = false;
    for (let i = atTime(poses, last) + 1; i < poses.length && poses[i][0] <= time; i++) {
      const p = poses[i], prev = poses[i - 1] ?? p;
      const flight = run.videoCues?.airborne?.[atTime(run.videoCues.airborne, p[0])];
      const airborne = flight && p[0] < flight[1];
      // Stop the native 100 ms skid tail at lift-off. A missed near-wheel
      // ray would otherwise leave its fallback point hanging in the air.
      if (airborne) for (const [channel, trail] of effect.activeSkids.entries()) {
        if (trail) { effect.finishSkid(channel, trail); changed = true; }
      }
      frame.active = !airborne && !!(p[8] & 128);
      const input = run.driftInputs?.[atTime(run.driftInputs, p[0])];
      const sample = input?.[0] === p[0] ? input : null;
      const flags = sample?.[1] ?? 1;
      frame.contact = !airborne && !!(flags & 1);
      frame.obstacleWheelHit = !!(flags & 2);
      frame.fullPhysicsBypass = !!(flags & 4);
      frame.roadSurface = flags & 8 ? 'slip' : undefined;
      frame.motionMode = sample?.[2] ?? 0;
      if (!frame.active && !frame.roadSurface && !frame.motionMode && !effect.driftMode &&
        !effect.particles.length && !effect.activeSkids.some(Boolean)) continue;
      changed = true;
      rotation.set(p[5], p[7], -p[6], p[4]).normalize();
      right.set(1, 0, 0).applyQuaternion(rotation);
      forward.set(0, 0, 1).applyQuaternion(rotation);
      up.set(0, 1, 0).applyQuaternion(rotation);
      position.set(p[1], p[3], p[2]);
      const dt = (p[0] - prev[0]) / 1000, dx = p[1] - prev[1], dy = p[3] - prev[3], dz = p[2] - prev[2];
      const sourceFrame = run.controls?.source === 'video-hud' ? run.frames?.[i] : null;
      const reportedSpeed = sourceFrame?.[0] === p[0] ? sourceFrame[4] : null;
      frame.speedKmh = sample?.[3] ?? reportedSpeed ?? (dt ? 3.6 * Math.hypot(dx, dy, dz) / dt : 0);
      frame.forwardSpeed = sample?.[4] ?? (dt ? (dx * forward.x + dy * forward.y + dz * forward.z) / dt : 0);
      frame.rearWheelCompression[0] = sample?.[5] ?? 0;
      frame.rearWheelCompression[1] = sample?.[6] ?? 0;
      frame.visualScale = sample?.length > 10 ? scale.fromArray(sample, 10) : undefined;
      if (sample) travel.fromArray(sample, 7);
      else if (dx || dy || dz) travel.set(dx, dy, dz).normalize();
      else travel.copy(forward);
      across.crossVectors(up, travel);
      effect.update(10000 + p[0], frame, track, true);
      // A video reference may have smaller wheel sparks. Scale each new
      // particle at its wheel, keeping the emitter positions and skid width.
      const sparkScale = run.appearance?.driftSparkScale;
      if (Number.isFinite(sparkScale) && sparkScale >= 0 && sparkScale !== 1 && effect.driftMode === 0) {
        for (const particle of effect.particles) {
          if (particle.age !== 1) continue;
          particle.renderScale *= sparkScale;
          particle.scale *= sparkScale;
        }
      }
    }
    if (changed) for (const write of upload) write.call(effect);
    last = time;
  } };
}
