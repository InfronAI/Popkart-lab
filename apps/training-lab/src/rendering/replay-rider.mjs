import { TR as buildCharacter } from '../../../../KartSim/client/src/generated/formats.js';
import { readKartModel, readRiderClip, RiderController } from '../../../../KartSim/client/src/generated/vehicle.js?race-air';
import { ToonEnvironmentTexture } from '../../../../KartSim/client/src/resources/toon-environment-texture.ts';
import { StageTextureBinding } from '../../../../KartSim/client/src/resources/coating-stage.ts';
import { riderPlayback } from './rider-motion.mjs';

export async function loadReplayRider(spec, reverse, url) {
  const files = new Map();
  function bytes(name) {
    if (!files.has(name)) files.set(name, fetch(url(name)).then(async response => {
      if (!response.ok) throw Error('Missing original driver resources. ' + name);
      return new Uint8Array(await response.arrayBuffer());
    }));
    return files.get(name);
  }
  const [model, body, high, environment, clipEntries, faceEntries] = await Promise.all([
    bytes(spec.model), bytes(spec.body), bytes(spec.high), bytes(spec.toon).then(data => ToonEnvironmentTexture.fromBytes(data)),
    Promise.all(Object.entries(spec.clips).map(async ([key, file]) => [key, readRiderClip(await bytes(file))])),
    Promise.all(spec.faces.map(async ([key, image, overlay]) =>
      [key, { image: await bytes(image), overlay: overlay && await bytes(overlay) }])),
  ]);
  const { base, ...clips } = Object.fromEntries(clipEntries);
  const controller = new RiderController(base, clips, reverse);
  const advance = riderPlayback(controller);
  let pose;
  const animation = { update: () => pose, face: () => controller.face(), reset: () => controller.reset() };
  const scene = await buildCharacter(readKartModel(model), body, new Map(faceEntries), animation, environment,
    new StageTextureBinding(), { convertClientCoordinates: false, highTextureBytes: high,
      primaryColor: spec.colors.primary, highColor: spec.colors.high });
  return {
    object: scene.object,
    draw(run, time, camera, width, height) {
      pose = advance(run, time);
      scene.update(10000 + time, camera, width, height);
    },
  };
}
