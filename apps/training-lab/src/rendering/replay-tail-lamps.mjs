import { KartTailLamps } from '../../../../KartSim/client/src/generated/vehicle.js?race-air';
import { T2 as Object3D, s5 as Quaternion } from '../../../../KartSim/client/src/generated/vendor.js';
import { atTime } from '../../public/controls.js';

export async function loadTailLamps(definition, asset) {
  const body = new Object3D(), nodes = new Map();
  function mount(matrix) {
    const part = new Object3D();
    part.matrixAutoUpdate = false;
    part.matrix.fromArray(matrix);
    body.add(part);
    return part;
  }
  for (const [name, matrix] of Object.entries(definition.mounts))
    nodes.set(name, { object: mount(matrix), source: { children: [] } });
  const archive = { exactCanonicalCandidates: () => [{ bytes: async () => {
    const res = await fetch(asset(definition.texture));
    if (!res.ok) throw Error('Missing taillight trail texture.');
    return new Uint8Array(await res.arrayBuffer());
  } }] };
  const effect = await KartTailLamps.load(archive, definition,
    { object: mount(definition.anchor), nodes, bySource: new Map() });
  return tailLampPlayback(effect, body);
}

export function tailLampPlayback(effect, body) {
  const nextRotation = new Quaternion();
  const transitions = new WeakMap();
  function activation(states, time) {
    if (!transitions.has(states)) {
      let active = false;
      const changes = [];
      for (const [ms, state] of states) {
        // Start boost and drift mini-boost preserve the previous lamp state in the client.
        if (state === 1 || state === 2 || active === !!state) continue;
        active = !!state;
        changes.push([ms, active]);
      }
      transitions.set(states, changes);
    }
    const changes = transitions.get(states), last = changes[atTime(changes, time)];
    return last?.[1] ? last[0] : null;
  }
  function sample(poses, time, camera, modelOffsetY) {
    const index = Math.max(0, atTime(poses, time)), a = poses[index], b = poses[index + 1] ?? a;
    const f = Math.max(0, Math.min(1, (time - a[0]) / (b[0] - a[0] || 1)));
    const mix = j => a[j] + (b[j] - a[j]) * f;
    body.position.set(mix(1), mix(3) + modelOffsetY, mix(2));
    nextRotation.set(b[5], b[7], -b[6], b[4]).normalize();
    body.quaternion.set(a[5], a[7], -a[6], a[4]).normalize().slerp(nextRotation, f);
    body.updateMatrixWorld(true);
    effect.update(10000 + time, camera, true);
  }
  return { object: effect.object, draw(poses, states, time, camera, modelOffsetY = 0) {
    const start = poses?.length && states?.length ? activation(states, time) : null;
    // Rebuild only the visible ribbon on a fixed simulation clock. Its native lifetime is
    // 90 ms and activation takes 100 ms. Pause, seek and slow playback use identical geometry.
    effect.setState(0, 10000 + time);
    effect.object.visible = start !== null && time >= start + 100 && effect.records.length > 0;
    if (!effect.object.visible) return;
    effect.setState(3, 10000 + start);
    const first = Math.max(start + 100, poses[0][0], time - 112);
    for (let t = Math.ceil(first / 16) * 16; t < time; t += 16) sample(poses, t, camera, modelOffsetY);
    sample(poses, time, camera, modelOffsetY);
  } };
}
