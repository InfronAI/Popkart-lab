import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as T from '../../KartSim/client/node_modules/three/build/three.module.js';
import { Rho5Reader } from '../../KartSim/client/src/codecs/rho5.ts';
import { parseItemDefinitions, overlayItemTable } from '../../KartSim/client/src/resources/item-table.ts';
import { CharacterColorTable } from '../../KartSim/client/src/resources/character-color-table.ts';
import { projectTailLampDefinition } from '../../KartSim/client/src/vehicle/tail-lamp-effect.ts';
import { createDriftMarkSetup } from '../../KartSim/client/src/vehicle/drift-effect.ts';
import { CHARGER_EFFECT_PATH } from '../../KartSim/client/src/vehicle/charger-effect.ts';
import { KartBoosterEffectHost } from '../../KartSim/client/src/vehicle/kart-booster-effects.ts';
import { cv as vehicleVisualParameters } from '../../KartSim/client/src/generated/vehicle.js';
import { bundledVehicleSpecCatalog } from '../../KartSim/client/src/physics/bundled.ts';
import { N90 as WheelPresentation, oS as wheelAttachment, Tr, el as rootExtent, v90 as collisionShape } from '../../KartSim/client/src/generated/library.js';
import { J5 as kartModelRoot, Hl, vw as prepareAppearance, VY, x1, y9 } from '../../KartSim/client/src/generated/formats.js';
import { buildRider } from './prepare-rider-assets.mjs';
import { VEHICLES } from '../../apps/training-lab/src/config.mjs';

const round = (n) => +n.toFixed(6);
export async function buildVehicles({ index, readPart, effects, skidTexture, plateArchive, riderArchive, out, python, vehicleAudio }) {
  const parts = new Map(),
    files = new Map();
  for (const pack of index.rho5) {
    const reader = new Rho5Reader(
      pack,
      pack.parts.map(({ name, size }) => ({
        name,
        size,
        slice(start, end) {
          return {
            async arrayBuffer() {
              if (!parts.has(name)) parts.set(name, readPart(name));
              return Uint8Array.from((await parts.get(name)).subarray(start, end)).buffer;
            },
          };
        },
      })),
    );
    for (const f of reader.files) files.set(f.path.toLowerCase(), () => reader.readRecord(f));
  }
  for (const file of plateArchive.files) files.set('stuff2_/plate/' + file.path.toLowerCase(), () => plateArchive.readRecord(file));
  const referenceAppearance = JSON.parse(await readFile(new URL('./presets/reference-paint.json', import.meta.url), 'utf8'));
  const get = (name) => {
    const read = files.get(name.toLowerCase());
    if (!read) throw Error('Missing car model resource ' + name);
    return read();
  };
  async function assetFile(bytes, extension = '.png') {
    const name = createHash('sha256').update(bytes).digest('hex') + extension;
    const target = path.join(out, name);
    if (!existsSync(target)) {
      const temp = target + '.' + randomUUID() + '.tmp';
      await writeFile(temp, bytes);
      await rename(temp, target);
    }
    return name;
  }
  const table = await get('etc_/itemTable.kml'),
    colors = CharacterColorTable.parse(table);
  const items = parseItemDefinitions(
    overlayItemTable(
      x1(table).root.children,
      x1(await get('etc_/itemTable@cn.xml')).root.children,
      () => true,
    ),
  );
  const names = JSON.parse(
    await readFile(
      new URL('../../KartSim/client/src/i18n/catalogs/item-name-sources.json', import.meta.url),
    ),
  );
  async function pngPixels(rgba, width, height) {
    const encoded = execFileSync(
      python,
      [
        '-c',
        'from PIL import Image; import sys; Image.frombytes("RGBA",(int(sys.argv[1]),int(sys.argv[2])),sys.stdin.buffer.read()).save(sys.stdout.buffer,format="PNG")',
        String(width),
        String(height),
      ],
      { input: rgba, maxBuffer: 8 * 1024 * 1024 },
    );
    return assetFile(encoded);
  }
  const rider = items.find((i) => i.kind === 'character' && i.itemId === 1);
  await buildRider({
    archive: riderArchive,
    item: rider,
    name: names['1:' + rider.itemId],
    colors: colors.resolve(rider.internalId),
    pngPixels, assetFile, toon: await assetFile(await get('etc_/toon.png')),
    out,
  });
  const effectFiles = new Map(effects.files.map((f) => [f.path.toLowerCase(), f]));
  function exactCanonicalCandidates(path) {
    const key = path.toLowerCase();
    const record = key.startsWith('effect/') && effectFiles.get(key.slice(7));
    const bytes = record ? () => effects.readRecord(record) : files.get(key);
    return bytes ? [{ virtualPath: key, bytes }] : [];
  }
  const library = { exactCanonicalCandidates }, descriptors = new Map();
  async function describeEffect(decoded, key, overrideFolder) {
    if (!descriptors.has(key)) {
      const root = decoded.root.kind === 'track' ? decoded.root.scene : decoded.root;
      const folder = key.slice(0, key.lastIndexOf('/') + 1);
      const override = overrideFolder && folder.replace(/[^/]+\/$/, overrideFolder + '/');
      const textures = {};
      async function visit(node) {
        const name = node.slotOccurrences[7]?.value?.name;
        if (name && !textures[name]) {
          const suffix = name + '.png';
          const [image] = [folder, override].filter(Boolean)
            .flatMap(dir => exactCanonicalCandidates(dir + suffix));
          if (!image) throw Error(key + ' Missing effect texture ' + name);
          textures[name] = await assetFile(await image.bytes());
        }
        for (const child of node.children) await visit(child);
      }
      await visit(root);
      const [file] = exactCanonicalCandidates(key);
      descriptors.set(key, { model: await assetFile(await file.bytes(), '.1s'),
        scale: root.scale, textures });
    }
    return descriptors.get(key);
  }
  const [chargerModel] = exactCanonicalCandidates(CHARGER_EFFECT_PATH);
  const charger = await describeEffect(y9(await chargerModel.bytes()), CHARGER_EFFECT_PATH);
  // Ask the client host which effect belongs on each real mount. Its selection
  // includes grade-specific filenames, optional flare layers and regional tables.
  async function boosterManifest(visual, grade, model) {
    const ports = new Map();
    for (const name of visual.attachments) {
      const node = model.getObjectByName(name);
      if (node) ports.set(name, { object: node });
    }
    const host = await KartBoosterEffectHost.load(library, visual, grade,
      { object: model, nodes: ports }, {}, null, 'driving', undefined, undefined, {
        decodeScene: y9, parseXml: x1,
        xmlChild: (node, name) => node.children.find(n => n.name === name),
        xmlAttribute: (node, name) => node.attributes.find(a => a.name === name)?.value,
        async buildScene(decoded, lib, key, identity) {
          await describeEffect(decoded, key, identity.folder);
          return { key, object: new T.Group(), dispose() {} };
        },
      });
    const resources = {}, mounts = {}, instances = [];
    for (const { kind, scene, family } of host.instances) {
      const mount = scene.object.parent;
      if (mount) mounts[mount.name] = mount.matrixWorld.toArray().map(round);
      resources[scene.key] = descriptors.get(scene.key);
      instances.push({ kind, family, resource: scene.key, mount: mount?.name });
      scene.object.removeFromParent();
    }
    return { anchor: model.matrixWorld.toArray().map(round), resources, mounts, instances };
  }
  const driftTextures = { 'stuff/skidmark/texture/default.png': await assetFile(skidTexture) };
  for (const name of ['drift', 'drift2', 'drift007', 'drift3', 'drift005']) {
    const key = 'effect/drift/' + name + '.png';
    const [texture] = exactCanonicalCandidates(key);
    driftTextures[key] = await assetFile(await texture.bytes());
  }
  const [airSource] = exactCanonicalCandidates('effect/zetAir/zetAir.png');
  if (!airSource) throw Error('Missing high-speed airflow texture.');
  const airTexture = await assetFile(await airSource.bytes());
  const [tailLampSource] = exactCanonicalCandidates('effect/tailLamp/tailLamp0.png');
  const tailLampTexture = await assetFile(await tailLampSource.bytes());
  for (const { id, grade } of VEHICLES) {
    const v = items.find((i) => i.kind === 'kart' && i.itemId === id),
      dir = 'kart_/' + v.internalId + '/';
    const modelBytes = await get(dir + 'model.1s');
    const source = new Tr().importVehicleRuntime(modelBytes, 'kart', []).model;
    const resolved = VY(source, new T.MeshBasicMaterial()),
      obj = resolved.object,
      root = new T.Group();
    Hl(root);
    root.add(obj);
    root.updateMatrixWorld(true);
    const meshes = [];
    const localized = dir + 'param@cn.xml',
      xml = x1(await get(files.has(localized.toLowerCase()) ? localized : dir + 'param.xml')).root;
    const body = xml.name === 'BodyParam' ? xml : xml.children.find((c) => c.name === 'BodyParam');
    if (!body) throw Error('Car model missing BodyParam ' + id);
    const params = Object.fromEntries(body.attributes.map((a) => [a.name, a.value]));
    const resources = { logicalModelPath: dir, parameter: { value: { body } }, find(names) {
      for (const name of names) {
        const [entry] = exactCanonicalCandidates(dir + name);
        if (entry) return entry;
      }
    } };
    async function paintTexture(colorId) {
      const palette = colors.resolveColor(colorId);
      const image = await prepareAppearance(library, resources, v.textureKey, v.fixedPlateId,
        palette.primary, palette.high);
      return pngPixels(image.pixels, image.width, image.height);
    }
    const texture = await paintTexture(v.orgColorId);
    const paints = id === referenceAppearance.vehicleId ? {
      [referenceAppearance.paintId]: await paintTexture(referenceAppearance.paintId),
    } : undefined;
    const visual = vehicleVisualParameters({ body });
    let bodyAnimation;
    if (files.has(dir.toLowerCase() + 'f00.1s')) {
      const clips = await Promise.all(Array.from({ length: 7 }, async (_, i) => {
        const name = (dir + 'f0' + i + '.1s').toLowerCase();
        return files.has(name) ? assetFile(await get(name), '.1s') : null;
      }));
      bodyAnimation = { model: await assetFile(modelBytes, '.1s'), clips,
        transformTime: visual.transformTime, isTransformAutoCharge: visual.isTransformAutoCharge,
        autoChargeLowSpeed: visual.autoChargeLowSpeed };
    }
    await vehicleAudio(id, grade, visual.engineSound || undefined);
    const wheelRig = new WheelPresentation(source, resolved, visual);
    const parts = [wheelRig.handle, ...wheelRig.mainWheels];
    const spec = bundledVehicleSpecCatalog().lookup(id, 7).spec;
    let motionBlur;
    if (visual.boosterBlur) {
      const masks = {};
      for (const name of ['blurMask', 'blurMask2']) {
        const file = 'effect/boosterBlur/' + name + '.png';
        const [entry] = exactCanonicalCandidates(file);
        masks[file] = await assetFile(await entry.bytes());
      }
      motionBlur = { boosterBlur: true, boostBlurColorSource: visual.boostBlurColorSource,
        duration: spec.normalBoosterTime, masks };
    }
    const wheels = { fixed: visual.wheelFixed, ignoreSteer: visual.ignoreWheelSteer,
      maxSteerDeg: spec.maxSteerDeg, steerConstraint: spec.steerConstraint };
    root.traverseVisible((mesh) => {
      if (!mesh.isMesh) return;
      const g = mesh.geometry,
        positions = [],
        uv = [],
        indices = [],
        unique = new Map(),
        vec = new T.Vector3();
      const slot = parts.findIndex(binding => binding.object === mesh);
      // Articulated vertices stay in the original wheel/handle coordinates.
      const pos = g.getAttribute('position'),
        uvs = g.getAttribute('uv');
      for (let j = 0; j < (g.index?.count ?? pos.count); j++) {
        const i = g.index ? g.index.getX(j) : j;
        vec.fromBufferAttribute(pos, i);
        if (slot < 0) vec.applyMatrix4(mesh.matrixWorld);
        const xyz = vec.toArray().map(round);
        const coords = [round(uvs.getX(i)), round(uvs.getY(i))],
          key = [...xyz, ...coords].join(',');
        if (!unique.has(key)) {
          unique.set(key, unique.size);
          positions.push(...xyz);
          uv.push(...coords);
        }
        indices.push(unique.get(key));
      }
      let part = mesh;
      while (!part.name && part.parent) part = part.parent;
      const articulation = slot < 0 ? undefined : {
        slot, parent: mesh.parent.matrixWorld.toArray().map(round),
        translation: parts[slot].source.transform.translation, scale: parts[slot].source.transform.scale,
      };
      let module = mesh;
      while (module && !/^mod[0-9]/.test(module.name)) module = module.parent;
      const bodyBinding = bodyAnimation && module && slot < 0 ? { name: module.name,
        inverse: module.matrixWorld.clone().invert().toArray().map(round) } : undefined;
      meshes.push({ name: part.name, positions, indices, uv, articulation, bodyBinding });
    });
    const tailLamps = { texture: tailLampTexture, anchor: obj.matrixWorld.toArray().map(round),
      tailLampSize: visual.tailLampSize, tailLampColorSource: visual.tailLampColorSource,
      shortTrailTailLampSize: visual.shortTrailTailLampSize, shortTrailTailLampColorSource: visual.shortTrailTailLampColorSource,
      shortTrailAttachmentSlots: visual.shortTrailAttachmentSlots, attachments: visual.attachments, mounts: {} };
    for (const record of projectTailLampDefinition(visual).records) {
      const name = visual.attachments[record.attachmentSlot], binding = resolved.nodes.get(name);
      if (!binding) continue;
      const rigid = record.source === 'tail-lamp' && binding.source.children[0]?.value;
      const lamp = rigid?.className === 'ReToonRigid' ? resolved.bySource.get(rigid) ?? binding.object : binding.object;
      tailLamps.mounts[name] = lamp.matrixWorld.toArray().map(round);
    }
    const boosters = await boosterManifest(visual, grade, obj);
    if (!Object.keys(boosters.mounts).length) throw Error('Car model missing nozzle ' + id);
    const mount = resolved.bySource.get(source.root.value.children[6]?.value);
    if (!v.hideChar && !mount) throw Error('Missing original character attachment point ' + id);
    const riderScale = Number(params.OnCharacterSize ?? 1);
    const riderMount = v.hideChar
      ? null
      : mount.matrixWorld
          .clone()
          .scale(new T.Vector3(riderScale, riderScale, riderScale))
          .toArray()
          .map(round);
    const target = path.join(out, 'kart-' + id + '.json');
    const temp = target + '.' + process.pid + '.tmp';
    await writeFile(
      temp,
      JSON.stringify({
        id,
        name: names['3:' + id],
        meshes,
        physics: {
          dimensions: collisionShape(rootExtent(kartModelRoot(source).rootBounds, spec.footprintExtent0, spec.footprintExtent1),
            { scaleX: 1, scaleY: 1, height: 1 }),
          visual: { autoChargeLowSpeed: visual.autoChargeLowSpeed, driftGaugeReset: visual.driftGaugeReset, wheelPosition: visual.wheelPosition },
        },
        bodyAnimation, wheels, motionBlur,
        boosters, charger, tailLamps,
        drift: { textures: driftTextures, setup: createDriftMarkSetup(source, resolved, !!spec.motorcycleType, spec.effectSetupSelectorByte, wheelAttachment) },
        airTexture,
        shadow: { rectangle: source.root.value.simpleShadow, anchor: obj.matrixWorld.toArray().map(round),
          texture: await assetFile(await get(dir + 'shadow.png')) },
        texture, paints,
        rider: riderMount ? { id: rider.itemId, matrix: riderMount, reverse: visual.reverse, standard: !v.characterAniType && !v.linkCharacterId && !spec.motorcycleType } : null,
      }),
    );
    await rename(temp, target);
    console.log(
      id,
      names['3:' + id],
      meshes.length + ' Assemble car body mesh',
      Object.keys(boosters.mounts).length + ' Nozzles',
      boosters.instances.length + ' Assemble acceleration effects',
    );
  }
  return x1(await get('etc_/ppl.xml')).root;
}
