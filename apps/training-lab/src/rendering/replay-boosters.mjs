import { T2 as Group } from '../../../../KartSim/client/src/generated/vendor.js';
import { atTime } from '../../public/controls.js';
import { ChargerEffect, CHARGER_EFFECT_PATH } from '../../../../KartSim/client/src/vehicle/charger-effect.ts';
import { prepareChargerTextures, configureChargerMaterials } from '../../../../KartSim/client/src/generated/vehicle.js?race-air';
import { W1 as assembleScene, y9 as decodeScene, ie as configureMesh } from '../../../../KartSim/client/src/generated/formats.js';
import { KartBoosterEffectHost } from '../../../../KartSim/client/src/vehicle/kart-booster-effects.ts';

function mount(matrix) {
  const group = new Group();
  group.matrixAutoUpdate = false;
  group.matrix.fromArray(matrix);
  return group;
}

// Each port needs its own animated scene. Decoded sources and original textures
// can be shared, just as in the client; cloned meshes lose the material callbacks.
export async function loadBoosters(definition, asset, chargerDefinition) {
  const anchor = new Group(), root = mount(definition.anchor);
  anchor.add(root);
  const ports = new Map();
  for (const [name, matrix] of Object.entries(definition.mounts)) {
    const port = mount(matrix);
    anchor.add(port);
    ports.set(name, port);
  }
  const pending = new Map(), parsed = new Map(), textures = new Map();
  function bytes(name) {
    if (!pending.has(name)) pending.set(name, fetch(asset(name)).then(async res => {
      if (!res.ok) throw Error('Missing acceleration effect resources. ' + name);
      return new Uint8Array(await res.arrayBuffer());
    }));
    return pending.get(name);
  }
  await Promise.all(Object.values(definition.resources).flatMap(({ model, textures }) =>
    [model, ...Object.values(textures)].map(bytes)));
  function resolver(images) {
    return sampler => {
      const name = images[sampler.name];
      return name ? { status: 'found', entry: { extension: 'png', virtualPath: name,
        bytes: () => bytes(name) } } : { status: 'none' };
    };
  }
  let charger;
  if (chargerDefinition) {
    const archive = { exactCanonicalCandidates: path => path === CHARGER_EFFECT_PATH
      ? [{ virtualPath: path, bytes: () => bytes(chargerDefinition.model) }] : [] };
    charger = await ChargerEffect.load(archive, { object: root }, {}, undefined, {
      decodeModel: decodeScene, configureMesh, prepareTexture: prepareChargerTextures,
      configureMaterials: configureChargerMaterials,
      loadModel: (model, lib, path, identity, options) =>
        assembleScene(model, lib, identity.id, resolver(chargerDefinition.textures), options),
    });
  }
  const instances = [];
  for (const { kind, family, resource, mount: port } of definition.instances) {
    const { model, scale, textures: images } = definition.resources[resource];
    if (!parsed.has(resource)) {
      const decoded = decodeScene(await bytes(model));
      const root = decoded.root.kind === 'track' ? decoded.root.scene : decoded.root;
      root.scale = scale; // Includes the native booster's root scaling.
      parsed.set(resource, decoded);
    }
    const scene = await assembleScene(parsed.get(resource), {}, resource, resolver(images), {
      environment: {}, convertClientCoordinates: false, advanceEnvironment: false, textureCache: textures,
    });
    scene.object.visible = false;
    scene.pruneWorldMatrixRecursion();
    if (port) ports.get(port).add(scene.object);
    instances.push({ kind, family, scene });
  }
  const host = new KartBoosterEffectHost(instances, root, textures);
  const drawBoost = boosterPlayback(host);
  let lastStart, lastDuration;
  return { anchor, ports, draw(run, rows, time, camera, width, height) {
    drawBoost(run, rows, time, camera, width, height);
    if (!charger) return;
    const edge = run.chargerStates?.[atTime(run.chargerStates, time)];
    const [start, duration] = edge ?? [0, 0];
    const now = 10000 + time;
    if (duration && (lastStart !== start || lastDuration !== duration)) {
      charger.reset(now);
      charger.update(10000 + start, true, duration, camera, width, height);
    }
    charger.update(now, !!duration, duration, camera, width, height);
    lastStart = start;
    lastDuration = duration;
  } };
}

export function boosterPlayback(host) {
  // Scene controllers expect a nonzero client clock. Replaying just the sparse
  // transitions restores both independently timed layers and the dual-use flavor.
  const epoch = 10000;
  let lastRun, lastEdge, lastTime = -1;
  return (run, rows, time, camera, width, height) => {
    const id = run?.artifactId || (run?.boosterStates && run.liveId) || run;
    if (id !== lastRun || time < lastTime) {
      host.setState(0, 0, false, false, epoch);
      lastEdge = null;
    }
    // Live snapshots drop old transitions, so the same index can acquire a new timestamp.
    let cursor = 0;
    if (lastEdge) {
      cursor = atTime(rows, lastEdge[0]) + 1;
      // Chained tanks can append an ignition at the exact time of the preceding stop.
      while (cursor && rows[cursor - 1][0] === lastEdge[0] &&
        !rows[cursor - 1].every((v, i) => v === lastEdge[i])) cursor--;
    }
    while (cursor < rows.length && rows[cursor][0] <= time) {
      lastEdge = rows[cursor++];
      const [start, state, mode, team, exceed] = lastEdge;
      host.setState(state, mode, !!team, !!exceed, epoch + start);
    }
    host.update(epoch + time, camera, width, height);
    lastRun = id;
    lastTime = time;
  };
}
