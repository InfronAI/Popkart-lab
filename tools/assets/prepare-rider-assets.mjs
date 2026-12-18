// Bake the same model, skin and animation clips used by KartSim's driving client.
import * as T from '../../KartSim/client/node_modules/three/build/three.module.js';
import { FI, xa } from '../../KartSim/client/src/generated/library.js';
import { SR, TR, xR } from '../../KartSim/client/src/generated/formats.js';
import { bS as SingleClip } from '../../KartSim/client/src/generated/vehicle.js';
import { rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

const motions = { straight: 'f40', right: 'f41', left: 'f42', boost: 'f51' };
function encodeTriples(attribute, transform) {
  const bytes = Buffer.alloc(attribute.count * 6);
  const vector = new T.Vector3();
  for (let i = 0; i < attribute.count; i++) {
    transform(vector.fromBufferAttribute(attribute, i));
    for (const [j, component] of vector.toArray().entries()) {
      if (!Number.isFinite(component)) throw Error('Character pose data invalid');
      bytes.writeInt16LE(Math.round(component * 10000), i * 6 + j * 2);
    }
  }
  return bytes.toString('base64');
}

export async function buildRider({ archive, item, name, colors, pngPixels, assetFile, toon, out }) {
  const byPath = new Map(archive.files.map((f) => [f.path.toLowerCase(), f]));
  const read = (file) => archive.readRecord(byPath.get(file));
  const files = [...byPath.keys()];
  const model = xa(await read('model.1s'));
  const clips = new Map();
  for (const [kind, file] of Object.entries(motions)) clips.set(kind, FI(await read(file + '.1s')));
  const drivingClips = {};
  const faceClips = [];
  for (const [state, file] of Object.entries({ base: 'f00', 3: 'f40', 4: 'f41', 5: 'f42',
    8: 'f45', 9: 'f46', 10: 'f47', 11: 'f48', 12: 'f49', 13: 'f50', 14: 'f51' })) {
    const bytes = await read(file + '.1s');
    drivingClips[state] = await assetFile(bytes, '.1s');
    faceClips.push(FI(bytes));
  }
  const native = { model: await assetFile(await read('model.1s'), '.1s'), clips: drivingClips,
    body: await assetFile(await read('1.png')), high: await assetFile(await read('0.png')),
    colors, toon, faces: [] };
  const faces = new Map();
  for (const [index, source] of SR(files, { faceFolder: '' }, xR(faceClips))) {
    faces.set(index, {
      image: await read(source.base ?? source.image),
      overlay: source.overlay && (await read(source.overlay)),
    });
    const face = faces.get(index);
    native.faces.push([index, await assetFile(face.image), face.overlay ? await assetFile(face.overlay) : null]);
  }
  const body = await read('1.png'),
    high = await read('0.png');
  const camera = new T.PerspectiveCamera(55, 1, 0.01, 100);
  camera.position.set(0, -5, 2);
  camera.lookAt(0, 0, 0.6);
  camera.updateMatrixWorld(true);
  const textures = {},
    meshes = [],
    animations = {};
  let totalFrames = 0;
  for (const [kind, clip] of clips) {
    const duration = clip.root.value.header[1] - clip.root.value.header[0];
    const count = Math.max(1, Math.ceil(duration / 80));
    const anim = new SingleClip(clip, clip, 0);
    const scene = await TR(
      model,
      body,
      faces,
      anim,
      null,
      { request: () => null },
      {
        convertClientCoordinates: false,
        highTextureBytes: high,
        primaryColor: colors.primary,
        highColor: colors.high,
      },
    );
    try {
      const update = (t) => scene.update(t, camera, 512, 512, undefined, { outlines: false });
      update(0);
      animations[kind] = { first: totalFrames, count, duration, materials: [] };
      for (let frame = 0; frame < count; frame++) {
        // The native sequencer starts at elapsed=1, then blends for 250 ms.
        update(249 + Math.round((frame * duration) / count));
        for (const [i, { mesh }] of scene.rootMaterialBindings.entries()) {
          const g = mesh.geometry,
            uv = g.getAttribute('uv');
          if (!meshes[i])
            meshes[i] = {
              uv: Array.from(uv.array),
              indices: g.index ? Array.from(g.index.array) : null,
              frames: [],
            };
          const tex = mesh.material.uniforms.baseMap.value;
          if (!textures[tex.name])
            textures[tex.name] = await pngPixels(tex.image.data, tex.image.width, tex.image.height);
          animations[kind].materials[i] = tex.name;
          const normal = new T.Matrix3().getNormalMatrix(mesh.matrixWorld);
          meshes[i].frames.push({
            position: encodeTriples(g.getAttribute('position'), (v) => v.applyMatrix4(mesh.matrixWorld)),
            normal: encodeTriples(g.getAttribute('normal'), (v) => v.applyNormalMatrix(normal)),
          });
        }
      }
      totalFrames += count;
    } finally {
      scene.dispose();
    }
  }
  const target = path.join(out, 'rider-' + item.itemId + '.json'),
    temp = target + '.' + process.pid + '.tmp';
  await writeFile(temp, JSON.stringify({ id: item.itemId, name, textures, meshes, animations, native }));
  await rename(temp, target);
  console.log(name, meshes.length + ' Group character meshes', totalFrames + ' Frame raw character actions');
}
