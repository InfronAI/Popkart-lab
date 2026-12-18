// Use the client's transform sequences for both the chassis pieces and their exhaust ports.
import { Hl as convertCoordinates, NY as makeRig } from '../../../../KartSim/client/src/generated/formats.js';
import { T2 as Group } from '../../../../KartSim/client/src/generated/vendor.js';
import { KartBodyAnimation, readKartModel, readKartSequence } from '../../../../KartSim/client/src/generated/vehicle.js?race-air';
import { atTime } from '../../public/controls.js';
import { updateGhostVisualAnimation } from '../../../../KartSim/client/src/timeattack/ghost-visual-motion.ts';

export async function loadBodyAnimation(definition, asset) {
  if (!definition) return null;
  async function read(name) {
    const res = await fetch(asset(name));
    if (!res.ok) throw Error('Missing vehicle deformation resources. ' + name);
    return new Uint8Array(await res.arrayBuffer());
  }
  const [model, ...clips] = await Promise.all([read(definition.model).then(readKartModel),
    ...definition.clips.map(name => name ? read(name).then(readKartSequence) : undefined)]);
  return { model, clips, visual: definition };
}

export function bindReplayBody(definition, car, ports) {
  if (!definition) return null;
  const scene = makeRig(definition.model), root = new Group();
  convertCoordinates(root);
  root.add(scene.object);
  for (const mesh of [...car.children]) {
    const binding = mesh.userData.bodyBinding;
    if (!binding) continue;
    mesh.matrixAutoUpdate = false;
    mesh.matrix.fromArray(binding.inverse);
    scene.nodes.get(binding.name).object.add(mesh);
  }
  for (const [name, port] of ports) {
    scene.nodes.get(name).object.add(port);
    port.matrix.identity();
    port.matrixWorldNeedsUpdate = true;
  }
  car.add(root);
  const animation = new KartBodyAnimation(definition.clips, scene);
  return replayBodyClock(animation, definition.visual);
}

export function replayBodyClock(animation, visual) {
  const host = { animation, visual }, epoch = 10000;
  let previousRun, lastTime = -1;
  return function draw(run, states, time) {
    const frames = run?.frames;
    if (!frames?.length) return;
    const id = run.liveId || run.artifactId || run;
    if (id !== previousRun || time < lastTime) {
      animation.reset(epoch);
      lastTime = -1;
      previousRun = id;
    }
    // Process the same 16 ms steps and booster edges on direct seeks and continuous
    // playback, using the final booster state at a shared stop/start time.
    const begin = Math.max(lastTime, frames[0][0] - 1);
    let frame = Math.max(0, atTime(frames, begin)), edge = atTime(states, begin);
    let tick = Math.max(frames[0][0], 16 * (Math.floor(begin / 16) + 1));
    while (true) {
      const t = Math.min(tick, states[edge + 1]?.[0] ?? Infinity);
      if (t > time) break;
      if (t === tick) tick = 16 * (Math.floor(t / 16) + 1);
      while (states[edge + 1]?.[0] === t) edge++;
      while (frames[frame + 1]?.[0] <= t) frame++;
      const a = frames[frame], b = frames[frame + 1];
      const speed = b ? a[4] + (b[4] - a[4]) * (t - a[0]) / (b[0] - a[0] || 1) : a[4];
      const booster = states[edge];
      updateGhostVisualAnimation(host, epoch + t, booster?.[1] ?? 0, booster?.[2] ?? 0, speed);
    }
    lastTime = time;
  };
}
