import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { KARTSIM, TRACK_IDS, VEHICLES, RULES, OBS_VERSION, ACTION_VERSION } from './config.mjs';
import { exceedCueAt } from './exceed-reference.mjs';
import { compatibleRuntimeHash, legacySourceHash, exceedSourceHash } from './training-compat.mjs';
import { canonicalCode } from './fingerprint.mjs';
import { ReferencePath } from './reference.mjs';

const load = p => import(pathToFileURL(path.join(KARTSIM, 'client/src', p)).href);
let runtimePromise;
async function runtime() {
  return runtimePromise ??= (async () => {
    const [manifest, index, rho, formats, world, driving, vendor, bundled, params, names, coordinator] = await Promise.all([
      load('resources/manifest.ts'), load('resources/archive-index.ts'), load('codecs/rho.ts'),
      load('generated/formats.js'), load('generated/world.js'), load('generated/driving.js'),
      load('generated/vendor.js'), load('physics/bundled.ts'), load('driving/physics-parameters.ts'),
      load('i18n/catalogs/tracks.ts'), load('vehicle/normal-race-coordinator.ts'),
    ]);
    const raw = await readFile(path.join(KARTSIM, 'mirror/__p3553/resources'), 'utf8');
    const m = manifest.parseResourceManifest(JSON.parse(raw), 'p3553');
    const b = await readFile(path.join(KARTSIM, 'mirror/__p3553/archive-index'));
    const indexes = await index.decodeArchiveIndex(Readable.toWeb(Readable.from([b])), m);
    // Fingerprint runtime code as well as track bytes: models refuse silent rule changes.
    const hash = createHash('sha256');
    const { readdir } = await import('node:fs/promises');
    for (const dir of ['driving', 'world', 'physics', 'input', 'vehicle']) {
      for (const file of (await readdir(path.join(KARTSIM, 'client/src', dir))).sort()) {
        if (!file.endsWith('.ts') || file.includes('.test.')) continue;
        hash.update(dir + '/' + file).update(canonicalCode(await readFile(path.join(KARTSIM, 'client/src', dir, file), 'utf8'), 'ts'));
      }
    }
    for (const file of ['driving.js', 'formats.js', 'world.js', 'vendor.js', 'library.js']) hash.update(canonicalCode(await readFile(path.join(KARTSIM, 'client/src/generated', file), 'utf8')));
    for (const file of (await readdir(path.join(KARTSIM, 'client/src/physics/data'))).sort())
      hash.update(file).update(file.endsWith('.json') ? JSON.stringify(JSON.parse(await readFile(path.join(KARTSIM, 'client/src/physics/data', file), 'utf8'))) : await readFile(path.join(KARTSIM, 'client/src/physics/data', file)));
    hash.update(JSON.stringify(VEHICLES.map(({ id, grade }) => [id, grade])));
    for (const file of ['./simulator.mjs', './policy.mjs', './reference.mjs', './exceed-reference.mjs'])
      hash.update(file).update(canonicalCode(await readFile(new URL(file, import.meta.url), 'utf8')));
    return { ...rho, ...formats, ...world, ...driving, ...vendor, ...bundled, ...params, ...coordinator,
      names: names.trackNames, indexes, sourceHash: compatibleRuntimeHash(hash.digest('hex')) };
  })();
}

const tracks = new Map();
export async function loadTrack(id) {
  try {
    return await readTrack(id);
  } catch (error) {
    // KartSim emits localized parser diagnostics. Keep the original as the cause.
    const message = String(error.message);
    if (!/\p{Script=Han}/u.test(message)) throw error;
    const object = message.match(/To\w+ [\w-]+/);
    const reason = object ? `Unsupported runtime object: ${object[0]}.`
      : message.includes('rail.bml') ? 'The track needs rail.bml, which is missing from the resource catalog.'
      : message.includes('road descriptor') ? 'The simulator does not support this road descriptor.'
      : 'KartSim could not load this track in strict mode.';
    throw new Error(reason, { cause: error });
  }
}

async function readTrack(id) {
  if (!TRACK_IDS.includes(id)) throw new Error('Track is not on the allowed list.');
  if (tracks.has(id)) return tracks.get(id);
  const r = await runtime();
  const name = `track_${id}.rho`;
  const b = await readFile(path.join(KARTSIM, 'mirror/p3553', name));
  if (b.subarray(0, 50).toString().includes('git-lfs')) throw new Error('Track is still a Git LFS pointer; please pull resources first.');
  const idx = r.indexes.rho.find(entry => entry.name === name);
  if (!idx) throw new Error('Resource index is missing this track.');
  const copy = a => Uint8Array.from(a).buffer;
  const reader = new r.RhoReader({ name, size: b.length, arrayBuffer: async () => copy(b),
    slice: (s = 0, e = b.length) => ({ arrayBuffer: async () => copy(b.subarray(s, e)) }) }, idx);
  const file = reader.files.find(f => f.path.toLowerCase() === 'track.1s');
  if (!file) throw new Error('Missing track.1s.');
  const raw = await reader.readRecord(file);
  const parsed = r.y9(raw);
  // Strict admission rejects dynamic scene objects: no renderer is running in training.
  const data = r.YW(parsed, 'strict');
  data.resourceVersion = 'p3553'; data.trackId = id;
  const validationWorld = new r._L(data, new r.T2());
  if (data.sections.some(s => s.outgoing.length !== 1 || s.incoming.length !== 1))
    throw new Error('Route contains forks; current training rules only accept single closed-loop tracks.');
  const visited = new Set(); let cursor = data.firstSection;
  while (!visited.has(cursor)) { visited.add(cursor); cursor = data.sections[cursor].outgoing[0].section; }
  if (cursor !== data.firstSection || visited.size !== data.sections.length) throw new Error('Route is not a complete closed loop.');
  const route = [...visited].flatMap(i => data.sections[i].frames.map(f => [f.position.x, f.position.z, f.position.y]));
  const gapBefore = {}, gaps = {}; let totalGap = 0;
  for (const i of visited) {
    const section = data.sections[i], tail = section.frames.at(-1).position;
    const next = data.sections[section.outgoing[0].section].frames[0].position;
    gapBefore[i] = totalGap;
    gaps[i] = Math.hypot(next.x - tail.x, next.y - tail.y, next.z - tail.z);
    totalGap += gaps[i];
  }
  const length = data.sections.reduce((sum, s) => sum + s.length, 0) + totalGap;
  if (!Number.isFinite(length) || length < 10) throw new Error('Invalid track length.');
  const start = data.start.position;
  const hit = validationWorld.rayQuery({ x: start.x, y: start.y + 5, z: start.z }, { x: 0, y: -15, z: 0 }, false);
  if (!hit) throw new Error('No road surface detected below start.');
  const value = { data, route, length, gapBefore, gaps, totalGap, id, name: r.names[id]?.[1] || id,
    trackHash: createHash('sha256').update(raw).digest('hex'), sourceHash: r.sourceHash };
  tracks.set(id, value); return value;
}

export async function catalog() {
  const r = await runtime();
  const result = [];
  for (const id of TRACK_IDS) {
    try {
      const t = await loadTrack(id);
      result.push({ id, name: t.name, available: true, length: t.length, route: t.route,
        sections: t.data.sections.length, triangles: t.data.collisionTriangles.length,
        note: 'Static geometry, closed loop, and start check passed; full race requires training evaluation validation.' });
    } catch (e) { result.push({ id, name: r.names[id]?.[1] || id, available: false,
      reason: e.code === 'ENOENT' ? 'Local track resources missing.' : e.message }); }
  }
  const vehicles = VEHICLES.filter(v => { try { r.bundledVehicleSpecCatalog().lookup(v.id, 7); return true; } catch { return false; } });
  return { tracks: result, vehicles, sourceHash: legacySourceHash(r.sourceHash), exceedSourceHash: exceedSourceHash(r.sourceHash), fadeSourceHash: r.sourceHash };
}

// Append new actions only; these IDs are part of every checkpoint's contract.
export const ACTIONS = Object.freeze([
  { name: 'Throttle', steer: 0, forward: 1 },
  { name: 'Throttle + Left', steer: -1, forward: 1 },
  { name: 'Throttle + Right', steer: 1, forward: 1 },
  { name: 'Left drift', steer: -1, forward: 1, drift: true },
  { name: 'Right drift', steer: 1, forward: 1, drift: true },
  { name: 'Nitro', steer: 0, forward: 1, boost: true },
  { name: 'Nitro + Left', steer: -1, forward: 1, boost: true },
  { name: 'Nitro + Right', steer: 1, forward: 1, boost: true },
  { name: 'Brake', steer: 0, reverse: 1 },
  { name: 'Brake + Left', steer: -1, reverse: 1 },
  { name: 'Brake + Right', steer: 1, reverse: 1 },
  { name: 'Coast', steer: 0 },
]);
export const EX_ACTIONS = Object.freeze([...ACTIONS, ...ACTIONS.slice(0, 3).map(a => ({ ...a, name: a.name + ' + EX', exceed: true }))]);
export const OBS_SIZE = 28;
export const EX_OBS_SIZE = 33;
const clamp = (v, min = -1, max = 1) => Math.max(min, Math.min(max, v));
const neutral = { forward: 0, reverse: 0, steer: 0, rawSteer: 0,
  steeringInverted: false, rawDriftHeld: false, derivedDriftHeld: false, actionMarkerWord: 0 };

export function projectSegment(position, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
  const fraction = clamp(((position.x - a.x) * dx + (position.z - a.z) * dz) / (dx * dx + dz * dz || 1), 0, 1);
  return { fraction, lateral: Math.hypot(position.x - a.x - dx * fraction, position.z - a.z - dz * fraction),
    height: Math.abs(position.y - a.y - dy * fraction) };
}

export class KartEnvironment {
  static async create(config) {
    const env = new KartEnvironment(); env.config = config;
    env.r = await runtime(); env.track = await loadTrack(config.trackId);
    env.world = new env.r._L({ ...env.track.data, lapTarget: config.laps }, new env.r.T2());
    const spec = env.r.bundledVehicleSpecCatalog().lookup(config.vehicleId, 7).spec;
    const tuning = env.r.vehiclePhysicsParameters(spec,
      { autoChargeLowSpeed: 100, driftGaugeReset: true, wheelPosition: 0.85 },
      VEHICLES.find(v => v.id === config.vehicleId).grade);
    env.vehicle = new env.r.AL(tuning, { rawHalfWidth: 0.9, rawHalfLength: 1.5, scaleX: 1, scaleY: 1, rawHeight: 1 });
    env.reference = config.referenceId ? new ReferencePath(config, env.track.data.start.position) : null;
    env.actions = config.exceedPolicy ? EX_ACTIONS : ACTIONS;
    env.signature = { rules: RULES, observation: config.exceedPolicy ? 'route-ex-33-v1' : OBS_VERSION,
      action: config.exceedPolicy ? 'kart-ex-15-v1' : ACTION_VERSION,
      trackId: config.trackId, vehicleId: config.vehicleId, laps: config.laps,
      trackHash: env.track.trackHash, sourceHash: config.exceedFadeSteps ? env.track.sourceHash : config.exceedPolicy ? exceedSourceHash(env.track.sourceHash) : legacySourceHash(env.track.sourceHash), frameMs: 16, actionFrames: 4,
      ...(config.exceedPolicy && { exceedReferenceHash: env.reference?.exceed.hash || null }),
      dimensions: 'standard-0.9x1.5x1', speed: 7, referenceHash: env.reference?.hash || null };
    env.reset(); return env;
  }

  reset(offset = 0) {
    const { vehicle: v, world: w } = this;
    const s = this.track.data.start;
    v.reset(s.position.x + s.forward.z * offset, s.position.y + 0.3,
      s.position.z - s.forward.x * offset, Math.atan2(s.forward.x, s.forward.z));
    w.resetRouteState(v, v.body.position);
    this.now = 10000; this.elapsed = 0; this.previousInput = neutral; this.steps = 0;
    this.coordinator = new this.r.NormalRaceCoordinator('training', w, v, undefined,
      { isSoloMode: t => t === 'training', isMultiplayerMode: () => false });
    this.coordinator.run(this.now, neutral);
    this.previousDistance = this.courseProgress();
    this.farthest = this.previousDistance; this.lastProgressAt = 0;
    this.rewardSum = 0; this.done = false; this.reason = ''; this.lastAction = 0;
    this.reference?.reset(); this.reference?.locate(v.body.position);
    this.referenceError = 0; this.referenceSamples = 0;
    this.frames = []; this.poses = []; this.recordPose(); this.record(); return this.observe();
  }

  courseProgress() {
    const route = this.world.getRouteState(this.vehicle), section = this.world.sections[route.section];
    const next = this.world.sections[section.outgoing[0].section].frames[0].position;
    const gap = projectSegment(this.vehicle.body.position, section.frames.at(-1).position, next);
    // Some original sections end well before their outgoing gate (highway: ~110m).
    // Account for the connecting corridor without modifying KartSim's gate/lap state.
    const extension = route.localDistance >= section.length - 0.01 ? gap.fraction * this.track.gaps[route.section] : 0;
    return route.distance + (route.lap - 1) * this.track.totalGap + this.track.gapBefore[route.section] + extension;
  }

  corridorDistance() {
    const route = this.world.getRouteState(this.vehicle), section = this.world.sections[route.section];
    const points = [...section.frames.map(f => f.position), this.world.sections[section.outgoing[0].section].frames[0].position];
    let nearest = { lateral: Infinity, height: Infinity };
    for (let i = 1; i < points.length; i++) {
      const projected = projectSegment(this.vehicle.body.position, points[i - 1], points[i]);
      if (projected.lateral < nearest.lateral) nearest = projected;
    }
    return nearest;
  }

  observe() {
    const v = this.vehicle, w = this.world, b = v.body, rt = v.runtime;
    const forward = b.forward, right = b.right, velocity = b.linearVelocity;
    const route = w.getRouteState(v), speed = Math.hypot(velocity.x, velocity.z);
    const obs = [clamp(speed / 100), clamp((velocity.x * right.x + velocity.z * right.z) / 30),
      clamp(b.angularVelocity.y / 3), clamp(v.mainGaugeRatio(), 0, 1),
      clamp(v.timeAttackSpeedSlots().filter(s => s >= 0).length / 3, 0, 1), rt.activeDrift ? 1 : 0,
      clamp(route.localDistance / Math.max(w.sections[route.section].length, 1), 0, 1), clamp(route.lap / this.config.laps, 0, 1)];
    for (const ahead of [8, 20, 40, 75, 120]) {
      const referencePoint = this.reference?.ahead(ahead);
      const sample = referencePoint ? { sampled: true, point: referencePoint } : w.sampleRoute(v, ahead);
      if (!sample.sampled) { obs.push(0, 0); continue; }
      const dx = sample.point.x - b.position.x, dz = sample.point.z - b.position.z;
      obs.push(clamp((dx * right.x + dz * right.z) / ahead), clamp((dx * forward.x + dz * forward.z) / ahead));
    }
    // Seven wall rays and three ground probes in the vehicle's current local frame.
    for (const angle of [-1.3, -0.8, -0.4, 0, 0.4, 0.8, 1.3]) {
      const dx = (forward.x * Math.cos(angle) + right.x * Math.sin(angle)) * 45;
      const dz = (forward.z * Math.cos(angle) + right.z * Math.sin(angle)) * 45;
      const hit = w.rayQuery({ x: b.position.x, y: b.position.y + 0.5, z: b.position.z }, { x: dx, y: 0, z: dz }, true);
      obs.push(hit ? clamp(Math.hypot(hit.point.x - b.position.x, hit.point.z - b.position.z) / 45, 0, 1) : 1);
    }
    for (const side of [-4, 0, 4]) {
      const hit = w.rayQuery({ x: b.position.x + right.x * side + forward.x * 8, y: b.position.y + 4,
        z: b.position.z + right.z * side + forward.z * 8 }, { x: 0, y: -12, z: 0 }, false);
      obs.push(hit ? 1 : 0);
    }
    if (this.config.exceedPolicy) {
      const ex = v.timeAttackTachometerExceed(), cue = exceedCueAt(this.reference);
      obs.push(v.timeAttackTachometerGauges().instantRatio, Number(ex.usable && !ex.active),
        Number(ex.active), Number(!!cue), cue?.[1] ?? -1);
    }
    if (obs.length !== (this.config.exceedPolicy ? EX_OBS_SIZE : OBS_SIZE) || obs.some(x => !Number.isFinite(x))) throw new Error('Observation contains non-finite values.');
    return obs;
  }

  step(actionId) {
    if (this.done) throw new Error('Must reset after episode.');
    const a = this.actions[actionId]; if (!a) throw new Error('Invalid action.');
    const v = this.vehicle, beforeCrashes = v.runtime.resultCrashCount;
    const input = { ...neutral, forward: a.forward || 0, reverse: a.reverse || 0,
      steer: a.steer, rawSteer: a.steer, rawDriftHeld: !!a.drift, derivedDriftHeld: !!a.drift };
    if (input.forward !== this.previousInput.forward) v.handleDrivingCommand({ kind: input.forward ? 'forward-down' : 'forward-up' }, input);
    if (input.rawDriftHeld && (!this.previousInput.rawDriftHeld || input.steer !== this.previousInput.steer))
      v.handleDrivingCommand({ kind: 'drift-start', direction: input.steer }, input);
    if (!input.rawDriftHeld && this.previousInput.rawDriftHeld) v.handleDrivingCommand({ kind: 'drift-stop', active: false }, input);
    if (a.exceed) v.handleDrivingCommand({ kind: 'instant-acceleration' }, input);
    if (a.boost) v.handleDrivingCommand({ kind: 'use-item-or-booster' }, input);
    this.previousInput = input; this.lastAction = actionId;
    for (let i = 0; i < 4; i++) {
      this.now += 16; this.elapsed += 16;
      this.coordinator.run(this.now, input); v.updateModeInventory();
      this.recordPose();
      const route = this.world.getRouteState(v);
      if (route.lap > this.config.laps && this.courseProgress() > this.track.length * this.config.laps * 0.98) {
        this.done = true; this.reason = 'finished'; break;
      }
    }
    this.steps++;
    const p = v.body.position, distance = this.courseProgress();
    const delta = clamp(distance - this.previousDistance, -15, 15);
    this.previousDistance = distance;
    if (distance > this.farthest + 1) { this.farthest = distance; this.lastProgressAt = this.elapsed; }
    const corridor = this.corridorDistance();
    const offTrack = corridor.height > 20 || corridor.lateral > 70;
    if (!this.done) {
      if (![p.x, p.y, p.z, v.displaySpeedKmh()].every(Number.isFinite)) this.reason = 'invalid-state';
      else if (offTrack) this.reason = 'off-track';
      else if (this.elapsed - this.lastProgressAt > 8000) this.reason = 'stuck';
      else if (this.elapsed >= this.config.maxEpisodeSeconds * 1000) this.reason = 'timeout';
      this.done = !!this.reason;
    }
    const crashes = v.runtime.resultCrashCount - beforeCrashes;
    let reward = delta * this.config.progressReward - 0.006 - crashes * this.config.collisionPenalty;
    if (this.reference) {
      const match = this.reference.locate(p);
      if (match.distance < this.reference.length - 1) {
        this.referenceError += match.deviation; this.referenceSamples++;
        const speed = Math.hypot(v.body.linearVelocity.x, v.body.linearVelocity.z);
        const speedError = Math.min(2, Math.abs(speed - match.speed) / 50);
        // Negative imitation cost is minimized by following the recorded line and speed.
        reward -= this.config.imitationWeight * (Math.min(4, match.deviation / 5) + speedError * 0.25);
      }
    }
    if (this.done) reward += this.reason === 'finished' ? 20 : -5;
    this.rewardSum += reward; if (this.steps % 2 === 0 || this.done) this.record();
    return { observation: this.observe(), reward, done: this.done, truncated: this.reason === 'timeout', result: this.done ? this.result() : undefined };
  }

  result() {
    return { completed: this.reason === 'finished', reason: this.reason, timeMs: this.elapsed,
      progress: clamp(this.farthest / (this.track.length * this.config.laps), 0, 1),
      distance: Math.max(0, this.farthest), collisions: this.vehicle.runtime.resultCrashCount,
      reward: this.rewardSum, steps: this.steps,
      referenceErrorMeters: this.referenceSamples ? this.referenceError / this.referenceSamples : null,
      referenceSamples: this.referenceSamples };
  }

  recordPose() {
    const v = this.vehicle, b = v.body, q = this.r.PL(b), camera = v.driveCameraRuntime();
    const codes = { 1: 7, 2: 3, 3: 1, 4: 2, 5: 1, 6: 1, 7: 1, 8: 1, 13: 5, 14: 6, 18: 4 };
    const status = (codes[camera.stateCode] || 0) | (v.driftVisualRuntime().active ? 128 : 0)
      | (camera.stateCode === 10 ? 8192 : 0) | (camera.action8 ? 32768 : 0);
    this.poses.push([this.elapsed, b.position.x, b.position.z, b.position.y, q.w, q.x, q.y, q.z, status]);
  }

  record() {
    const v = this.vehicle, p = v.body.position;
    this.frames.push([this.elapsed, p.x, p.z, p.y, v.displaySpeedKmh(), this.lastAction,
      this.world.getRouteState(v).lap, v.mainGaugeRatio(), v.runtime.resultCrashCount]);
  }

  replay(includePoses = true) {
    return { format: 'kart-ai-replay-v1', signature: this.signature, result: this.result(),
      columns: ['timeMs', 'x', 'z', 'y', 'speedKmh', 'action', 'lap', 'gauge', 'collisions'],
      route: this.track.route, frames: this.frames, actions: this.actions.map(a => a.name),
      ...(includePoses ? { poseColumns: ['timeMs', 'x', 'z', 'y', 'w', 'qx', 'qy', 'qz', 'status'], poses: this.poses } : {}) };
  }
}

// A route-following prior, explicitly stored with the model. PPO learns corrections.
export function guideAction(observation) {
  const speed = observation[0] * 100;
  const index = speed < 18 ? 8 : speed < 45 ? 10 : 12;
  const lateral = observation[index], ahead = observation[index + 1];
  const angle = Math.atan2(lateral, ahead);
  const steer = Math.abs(angle) < 0.045 ? 0 : Math.sign(angle);
  const turn = Math.abs(Math.atan2(observation[14], observation[15]));
  if ((turn > 0.8 && speed > 30) || (Math.abs(angle) > 0.7 && speed > 18)) return steer < 0 ? 9 : steer > 0 ? 10 : 8;
  if (observation[29] === 1 && observation[31] === 1) return steer < 0 ? 13 : steer > 0 ? 14 : 12;
  if (steer === 0 && observation[4] > 0 && turn < 0.12) return 5;
  return steer < 0 ? 1 : steer > 0 ? 2 : 0;
}
