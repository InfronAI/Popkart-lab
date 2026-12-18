import * as T from 'three';
import { loadReplayRider } from './replay-rider.mjs';
import { blurPlayback } from './replay-blur.mjs';
import { loadTailLamps } from './replay-tail-lamps.mjs';
import { replayDrift } from './replay-drift.mjs';
import { replayAir } from './replay-air.mjs';
import { loadTrackScene } from './replay-track.mjs';
import { ca as tagMesh, e4 as prepareScene, jm as sortTransparent, yo as renderPass } from '../../../../KartSim/client/src/generated/formats.js';
import { KartShadow, KartBlur, loadKartAirTexture } from '../../../../KartSim/client/src/generated/vehicle.js?race-air';
import { loadBodyAnimation, bindReplayBody } from './replay-body.mjs';
import { loadBoosters } from './replay-boosters.mjs';
import { wheelsAt, poseWheel } from './replay-wheels.mjs';
import { installTrackFogChunks } from '../../../../KartSim/client/src/resources/fog-shader-chunks.ts';

const asset = (filename) => new URL('./' + filename, import.meta.url).href;
const riders = new Map();
const riderMotions = ['straight', 'left', 'right', 'boost'];
function unpackAttribute(encoded) {
  const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  const source = new DataView(bytes.buffer),
    values = new Float32Array(bytes.length / 2);
  for (let i = 0; i < values.length; i++) values[i] = source.getInt16(i * 2, true) / 10000;
  return new T.BufferAttribute(values, 3);
}
async function loadRider(id) {
  if (!riders.has(id))
    riders.set(
      id,
      (async () => {
        const res = await fetch(asset('rider-' + id + '.json'));
        if (!res.ok) throw Error('Missing driver resources.');
        const { name, meshes, animations, textures, native } = await res.json();
        const loader = new T.TextureLoader(),
          materials = {};
        await Promise.all(
          Object.entries(textures).map(async ([key, file]) => {
            const map = await loader.loadAsync(asset(file));
            map.flipY = false;
            map.colorSpace = T.SRGBColorSpace;
            materials[key] = new T.MeshLambertMaterial({ map, alphaTest: 0.4, side: T.DoubleSide });
          }),
        );
        const root = new T.Group();
        root.name = 'driver';
        for (const [i, m] of meshes.entries()) {
          const g = new T.BufferGeometry();
          for (const attribute of ['position', 'normal']) {
            const frames = m.frames.map((f) => unpackAttribute(f[attribute]));
            g.setAttribute(attribute, frames[0]);
            g.morphAttributes[attribute] = frames;
          }
          g.setAttribute('uv', new T.Float32BufferAttribute(m.uv, 2));
          if (m.indices) g.setIndex(m.indices);
          g.computeBoundingSphere();
          root.add(new T.Mesh(g, materials[animations.straight.materials[i]]));
        }
        return { root, name, materials, animations, native };
      })(),
    );
  try {
    return await riders.get(id);
  } catch (e) {
    riders.delete(id);
    throw e;
  }
}
function drawRider(root, asset, weights, time) {
  let dominant = 0;
  for (let k = 1; k < weights.length; k++) if (weights[k] > weights[dominant]) dominant = k;
  for (const [i, mesh] of root.children.entries()) {
    const influences = mesh.morphTargetInfluences;
    influences.fill(0);
    for (const [index, kind] of riderMotions.entries()) {
      if (!weights[index]) continue;
      const { first, count, duration } = asset.animations[kind];
      const frame = ((time % duration) * count) / duration;
      const k = Math.floor(frame),
        fraction = frame - k;
      influences[first + k] += weights[index] * (1 - fraction);
      influences[first + ((k + 1) % count)] += weights[index] * fraction;
    }
    mesh.material = asset.materials[asset.animations[riderMotions[dominant]].materials[i]];
  }
}
const vehicleCache = new Map();
async function loadVehicle(id) {
  if (!vehicleCache.has(id))
    vehicleCache.set(
      id,
      (async () => {
        const res = await fetch(asset('kart-' + id + '.json'));
        if (!res.ok) throw Error('Vehicle resources missing.');
        const data = await res.json(),
          images = new Map(),
          loader = new T.TextureLoader();
        function texture(name) {
          if (!images.has(name))
            images.set(
              name,
              loader.loadAsync(asset(name)).then((map) => {
                map.flipY = false;
                map.colorSpace = T.SRGBColorSpace;
                map.wrapS = map.wrapT = T.RepeatWrapping;
                return map;
              }),
            );
          return images.get(name);
        }
        const car = new T.Group();
        function geometry(m) {
          const g = new T.BufferGeometry();
          g.setAttribute('position', new T.Float32BufferAttribute(m.positions, 3));
          g.setAttribute('uv', new T.Float32BufferAttribute(m.uv, 2));
          g.setIndex(m.indices);
          return g;
        }
        const bodyMaterial = new T.MeshLambertMaterial({
          map: await texture(data.texture),
          alphaTest: 0.4,
          side: T.DoubleSide,
        });
        const paints = new Map([[undefined, bodyMaterial]]);
        for (const [id, file] of Object.entries(data.paints ?? {})) {
          const material = bodyMaterial.clone();
          material.map = await texture(file);
          paints.set(Number(id), material);
        }
        for (const mesh of data.meshes) {
          const g = geometry(mesh);
          g.computeVertexNormals();
          const part = new T.Mesh(g, bodyMaterial);
          part.userData.chassis = true;
          if (mesh.bodyBinding) part.userData.bodyBinding = mesh.bodyBinding;
          const binding = mesh.articulation;
          if (binding) {
            const parent = new T.Group();
            parent.matrixAutoUpdate = false;
            parent.matrix.fromArray(binding.parent);
            part.name = mesh.name;
            part.userData.wheelBinding = binding;
            part.position.fromArray(binding.translation);
            part.scale.fromArray(binding.scale);
            parent.add(part);
            car.add(parent);
          } else car.add(part);
        }
        let rider;
        if (data.rider) {
          rider = await loadRider(data.rider.id);
          const mount = rider.root.clone();
          mount.matrixAutoUpdate = false;
          mount.matrix.fromArray(data.rider.matrix);
          car.add(mount);
        }
        return { car, paints, riderMount: data.rider, bodyAnimation: await loadBodyAnimation(data.bodyAnimation, asset), name: data.name, rider, wheels: data.wheels, boosters: data.boosters, charger: data.charger, drift: data.drift, motionBlur: data.motionBlur, tailLamps: data.tailLamps, shadow: data.shadow, airTexture: data.airTexture };
      })(),
    );
  try {
    return await vehicleCache.get(id);
  } catch (e) {
    vehicleCache.delete(id);
    throw e;
  }
}
export async function makeRenderer(canvas) {
  installTrackFogChunks();
  const renderer = new T.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: false,
    powerPreference: 'low-power',
  });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.65));
  const scene = new T.Scene();
  renderer.setClearColor(0xa7c8db);
  renderer.autoClear = false;
  renderer.setTransparentSort(sortTransparent);
  const courses = new Map(), shadows = new Map(), riderScenes = new Map();
  const blurAssets = new Map();
  const boosterAssets = new Map(), driftAssets = new Map(), tailLampAssets = new Map();
  let airPromise, air, shadow, blur;
  const camera = new T.PerspectiveCamera(62, 1, 0.09, 2200);
  let car,
    chassis, paints, lastPaint,
    riderRoot, nativeRider,
    rider,
    boosters, drift, tailLamps, drawBody,
    wheelSpec,
    wheelParts;
  scene.add(new T.HemisphereLight(0xffffff, 0xa5a9a2, 1.65));
  const sun = new T.DirectionalLight(0xfff3df, 1.2);
  sun.position.set(10, 25, 6);
  scene.add(sun);
  let active = '',
    generation = 0,
    track = null,
    sky = null,
    settings = null,
    lastRearDetail = false,
    lastW = 0,
    lastH = 0;
  return {
    async track(id, vehicleId) {
      const key = id + '/' + vehicleId;
      if (key === active) return;
      active = key;
      const token = ++generation;
      if (track) scene.remove(track.course.object);
      if (shadow) scene.remove(shadow.object);
      if (drift) scene.remove(drift.object);
      if (tailLamps) scene.remove(tailLamps.object);
      track = null;
      sky = null;
      try {
        if (!courses.has(id)) courses.set(id, loadTrackScene(id, asset).catch(e => { courses.delete(id); throw e; }));
        const [loaded, vehicle] = await Promise.all([courses.get(id), loadVehicle(vehicleId)]);
        if (token !== generation) return;
        const definition = vehicle.motionBlur;
        if (definition && !blurAssets.has(vehicleId)) {
          const archive = { exactCanonicalCandidates(path) {
            const file = definition.masks[path];
            return file ? [{ bytes: async () => {
              const res = await fetch(asset(file));
              if (!res.ok) throw Error('Missing nitro blur mask.');
              return new Uint8Array(await res.arrayBuffer());
            } }] : [];
          } };
          blurAssets.set(vehicleId, KartBlur.load(archive, definition, definition.duration)
            .then(blurPlayback).catch(() => { blurAssets.delete(vehicleId); return null; }));
        }
        if (!boosterAssets.has(vehicleId))
          boosterAssets.set(vehicleId, loadBoosters(vehicle.boosters, asset, vehicle.charger).catch(error => {
            boosterAssets.delete(vehicleId);
            throw error;
          }));
        if (!driftAssets.has(vehicleId))
          driftAssets.set(vehicleId, replayDrift(vehicle.drift, asset).catch(error => {
            driftAssets.delete(vehicleId); throw error;
          }));
        if (!tailLampAssets.has(vehicleId))
          tailLampAssets.set(vehicleId, loadTailLamps(vehicle.tailLamps, asset).catch(error => {
            tailLampAssets.delete(vehicleId); throw error;
          }));
        airPromise ??= loadKartAirTexture({ exactCanonicalCandidates: () => [{ bytes: async () => {
          const res = await fetch(asset(vehicle.airTexture));
          if (!res.ok) throw Error('Missing high-speed airflow texture.');
          return new Uint8Array(await res.arrayBuffer());
        } }] }).then(replayAir).catch(error => { airPromise = null; throw error; });
        if (!shadows.has(vehicleId)) {
          const anchor = new T.Group();
          anchor.matrixAutoUpdate = false;
          anchor.matrix.fromArray(vehicle.shadow.anchor);
          const file = vehicle.shadow.texture;
          shadows.set(vehicleId, KartShadow.load({ virtualPath: file, bytes: async () => {
            const response = await fetch(asset(file));
            if (!response.ok) throw Error('Vehicle missing shadow texture.');
            return new Uint8Array(await response.arrayBuffer());
          } }, vehicle.shadow.rectangle, anchor, true).catch(e => { shadows.delete(vehicleId); throw e; }));
        }
        if (vehicle.riderMount?.standard && vehicle.rider.native && !riderScenes.has(vehicleId))
          riderScenes.set(vehicleId, loadReplayRider(vehicle.rider.native, vehicle.riderMount.reverse, asset)
            .catch(e => { riderScenes.delete(vehicleId); throw e; }));
        const [kartBoosters, loadedAir, kartShadow, kartDrift, kartTailLamps, kartBlur, loadedRider] = await Promise.all([
          boosterAssets.get(vehicleId), airPromise, shadows.get(vehicleId), driftAssets.get(vehicleId), tailLampAssets.get(vehicleId), blurAssets.get(vehicleId), riderScenes.get(vehicleId)]);
        if (token !== generation) return;
        blur = kartBlur;
        track = loaded;
        sky = loaded.sky;
        shadow = kartShadow;
        settings = loaded.settings;
        const fog = settings?.fog;
        if (Array.isArray(fog?.color)) {
          const color = new T.Color().fromArray(fog.color);
          scene.fog = fog.density === undefined
            ? new T.Fog(color, fog.near, fog.far)
            : new T.FogExp2(color, fog.density);
        } else scene.fog = null;
        if (car) scene.remove(car);
        car = vehicle.car.clone();
        paints = vehicle.paints;
        lastPaint = paints.get(undefined);
        chassis = [];
        car.traverse(part => {
          if (part.userData.chassis) chassis.push(part);
          if (part.isMesh) tagMesh(part, 0);
        });
        car.add(shadow.rootAnchor);
        boosters = kartBoosters; drift = kartDrift; tailLamps = kartTailLamps;
        car.add(boosters.anchor);
        drawBody = bindReplayBody(vehicle.bodyAnimation, car, boosters.ports);
        wheelSpec = vehicle.wheels;
        wheelParts = [];
        car.traverse(part => { if (part.userData.wheelBinding) wheelParts.push(part); });
        rider = vehicle.rider;
        riderRoot = car.getObjectByName('driver');
        nativeRider = loadedRider;
        if (nativeRider) {
          // Keep the character scene's intrinsic orientation below the seat transform.
          const seat = new T.Group();
          seat.matrixAutoUpdate = false;
          seat.matrix.copy(riderRoot.matrix);
          seat.add(nativeRider.object);
          car.add(seat);
        }
        canvas.setAttribute(
          'aria-label',
          vehicle.name + (rider ? ' · ' + rider.name : '') + ' 3D follow camera.',
        );
        canvas.dataset.vehicleId = String(vehicleId);
        air = loadedAir;
        scene.add(track.course.object, car, air.object, shadow.object, drift.object, tailLamps.object);
      } catch (e) {
        if (token === generation) active = '';
        throw e;
      }
    },
    get supportsBlur() { return !!(track && blur); },
    draw(carState, run, showBlur = false, rearDetail = false) {
      if (!track || !carState) return false;
      const w = canvas.parentElement.clientWidth,
        h = canvas.parentElement.clientHeight;
      if (!w || !h) return false;
      if (rearDetail !== lastRearDetail || w !== lastW || h !== lastH) {
        // The same 2× crop as the source video (CSS transform origin 50% 75%).
        if (rearDetail) camera.setViewOffset(w, h, w / 4, h * 3 / 8, w / 2, h / 2);
        else if (lastRearDetail) camera.clearViewOffset();
        if (lastRearDetail !== rearDetail) blur?.(renderer, run, carState.boosterStates, carState.time, false);
        lastRearDetail = rearDetail;

        renderer.setSize(w, h, false);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        lastW = w;
        lastH = h;
      }
      const material = paints.get(run?.appearance?.paintId) ?? paints.get(undefined);
      if (material !== lastPaint) {
        for (const part of chassis) part.material = material;
        lastPaint = material;
      }
      const { x, y, z, heading } = carState,
        dx = Math.sin(heading),
        dz = Math.cos(heading);
      // The client mounts the model at the recorded rigid body origin. Video
      // reconstruction and legacy frame-only tracks use estimated ground heights.
      const modelOffsetY = run?.poses?.length && !run.videoCues ? 0 : -0.14;
      car.position.set(x, y + modelOffsetY, z);
      if (carState.attitude) car.quaternion.fromArray(carState.attitude);
      else car.rotation.set(0, heading, 0);
      if (wheelSpec && run) {
        const state = wheelsAt(run, carState.time, wheelSpec);
        for (const part of wheelParts) poseWheel(part, part.userData.wheelBinding, state);
      }
      const useNativeRider = !!nativeRider && run?.riderMotion?.[0]?.[0] === 0;
      if (nativeRider) nativeRider.object.visible = useNativeRider;
      if (riderRoot) riderRoot.visible = !useNativeRider;
      if (riderRoot?.visible)
        drawRider(riderRoot, rider, carState.riderWeights ?? [1, 0, 0, 0], carState.time ?? 0);
      const view = carState.camera;
      const far = settings?.cameraFar ?? view?.far ?? 2200;
      const near = view?.near ?? 0.09;
      let fov;
      if (view) {
        camera.position.fromArray(view.position);
        camera.quaternion.fromArray(view.rotation);
        fov = T.MathUtils.radToDeg(2 * Math.atan(Math.tan(T.MathUtils.degToRad(view.horizontalFov) / 2) / camera.aspect));
      } else {
        // Older, frame-only records have no body pose for the chase controller.
        camera.position.set(x - dx * 5.2, y + 2.45, z - dz * 5.2);
        camera.lookAt(x + dx * 9, y + 0.42, z + dz * 9);
        fov = 62;
      }
      if (camera.fov !== fov || camera.near !== near || camera.far !== far) {
        camera.fov = fov;
        camera.near = near;
        camera.far = far;
        camera.updateProjectionMatrix();
      }
      camera.updateMatrixWorld();
      drawBody?.(run, carState.boosterStates, carState.time);
      car.updateWorldMatrix(true, true);
      if (useNativeRider) nativeRider.draw(run, carState.time, camera, w, h);
      boosters.draw(run, carState.boosterStates, carState.time, camera, w, h);
      tailLamps.draw(run.poses, run.tailLampStates ?? carState.boosterStates, carState.time, camera, modelOffsetY);
      air.draw(run, carState.time, camera);
      drift.draw(run, carState.time, track);
      shadow.object.material.color.setScalar(run.appearance?.shadowTintLinear ?? 1);
      shadow.update(track, true);
      const now = 10000 + carState.time;
      track.course.update(now, camera, w, h);
      renderer.clear();
      if (sky) {
        sky.update(now, camera, w, h);
        prepareScene(track.skyScene, camera);
        renderPass(renderer, () => renderer.render(track.skyScene, camera));
        renderer.clearDepth();
      }
      prepareScene(scene, camera, false);
      renderPass(renderer, () => renderer.render(scene, camera));
      blur?.(renderer, run, carState.boosterStates, carState.time, showBlur);
      return true;
    },
  };
}
