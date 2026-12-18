import { AlwaysDepth, Scene } from 'three';
import { W1 as assemble, y9 as decode, YW as route } from '../../../../KartSim/client/src/generated/formats.js';
import { invisibleTrackGeometry } from '../../../../KartSim/client/src/resources/moving-obstacle.ts';
import { StaticTrackSurface } from '../../../../KartSim/client/src/world/static-track-surface.ts';

export async function loadTrackScene(id, asset) {
  const response = await fetch(asset(id + '.json'));
  if (!response.ok) throw Error('Track model not yet generated.');
  const { models, settings } = await response.json();
  const pending = new Map(), textures = new Map();
  function bytes(file) {
    if (!pending.has(file)) pending.set(file, fetch(asset(file)).then(async res => {
      if (!res.ok) throw Error('Missing track resources. ' + file);
      return new Uint8Array(await res.arrayBuffer());
    }));
    return pending.get(file);
  }
  let surface;
  async function load(part, sky) {
    const source = decode(await bytes(part.model));
    const root = source.root;
    if (!sky) {
      // The four admitted training tracks use static road collision. Shadow
      // probes use its four-unit grid and the same segment/triangle query as wheels.
      const data = route(source, 'strict');
      surface = new StaticTrackSurface(data.collisionTriangles, undefined, { roadDescriptorIssue: () => undefined });
    }
    const resolve = sampler => {
      const name = part.images[sampler.name];
      return name ? { status: 'found', entry: { virtualPath: name, extension: 'png',
        bytes: () => bytes(name) } } : { status: 'none' };
    };
    const model = await assemble(source, {}, id, resolve, { environment: {}, advanceEnvironment: false,
      hiddenNodes: invisibleTrackGeometry([root.kind === 'track' ? root.scene : root]),
      textureCache: textures, cameraCentered: sky, scale: sky ? 0.01 : 1 });
    model.reset(10000);
    if (sky) model.object.traverse(mesh => {
      if (mesh.isMesh) for (const m of [].concat(mesh.material)) { m.depthWrite = false; m.depthFunc = AlwaysDepth; }
    });
    return model;
  }
  const [course, sky] = await Promise.all([load(models.course, false), models.sky && load(models.sky, true)]);
  const skyScene = new Scene();
  if (sky) skyScene.add(sky.object);
  return { course, sky, skyScene, settings, rayQuery(origin, delta) {
    const f = surface.queryBest(origin, delta, false);
    return Number.isFinite(f) ? surface.buildHit(origin, delta, f) : null;
  } };
}
