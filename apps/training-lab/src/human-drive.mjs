import { humanExceedCues } from './exceed-reference.mjs';
import { encodeTicks, keyboardInput, restoreTicks } from './keyboard-input.mjs';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync, truncateSync } from 'node:fs';
import path from 'node:path';
import { validateConfig } from './config.mjs';
import { ReferencePath } from './reference.mjs';
import { loadTrack } from './simulator.mjs';
import { createRecordedEnvironment } from './recording.mjs';
import { decodeReplayFile, exportSimulationKsv, importReplay, replayList, replayDir } from './replays.mjs';
import { atomicJson, readJson } from './storage.mjs';
import { dataDirectory, onlineUser } from './user-context.mjs';
import { replayCompression } from '../../../KartSim/client/src/timeattack/replay-file.ts';
import { encodeKsvFile } from '../../../KartSim/client/src/game/ghost/ksv-codec.ts';
import { TimeAttackLifecycle } from '../../../KartSim/client/src/timeattack/lifecycle.ts';
import { KartBodyAnimation, readKartSequence } from '../../../KartSim/client/src/generated/vehicle.js?race-air';
import { updateGhostVisualAnimation } from '../../../KartSim/client/src/timeattack/ghost-visual-motion.ts';

const keyNames = ['Throttle', 'Brake', 'Turn Left', 'Turn Right', 'Drift', 'Nitro', 'EX ACCELERATION'];
const actions = Array.from({ length: 128 }, (_, id) => ({
  id, name: keyNames.filter((_, i) => id & (1 << i)).join(' + ') || 'Coast',
  forward: id & 1, reverse: (id >> 1) & 1, steer: ((id >> 3) & 1) - ((id >> 2) & 1),
  drift: !!(id & 16), boost: !!(id & 32), ...(id & 64 ? { exceed: true } : {}),
}));
const file = (dir, name) => path.join(dir, name);
const makeError = (message, status) => Object.assign(new Error(message), { status });
const keyFile = dir => file(dir, 'keys.bin');
const metaFile = dir => file(dir, 'meta.json');
const root = () => path.join(dataDirectory(), 'demos');

const currentInputVersion = 5;
const vehicleAssets = new Map();
function driveAssets(vehicleId) {
  if (!vehicleAssets.has(vehicleId)) {
    const asset = name => readFileSync(new URL('../public/race-assets/' + name, import.meta.url));
    const { bodyAnimation: visual, boosters, physics } = JSON.parse(asset('kart-' + vehicleId + '.json'));
    const dualUse = boosters?.instances.some(i => i.kind === 'boosterDual' && i.family === 'booster');
    vehicleAssets.set(vehicleId, { physics, transform: visual ? { visual, dualUse, clips: visual.clips.map(n => n && asset(n)) } : null });
  }
  return vehicleAssets.get(vehicleId);
}
function kartTransform(resources, now) {
  if (!resources) return;
  // The client mutates sequence controllers. Each drive needs its own clock and parsed clips.
  // Empty scene nodes skip mesh updates while preserving the native transitions and durations.
  const animation = new KartBodyAnimation(resources.clips.map(bytes => bytes && readKartSequence(bytes)), { nodes: new Map() });
  const host = { animation, visual: resources.visual };
  animation.reset(now);
  let previousState = 0;
  return (vehicle, time) => {
    const input = vehicle.consumeKartAnimationInput();
    if (input) updateGhostVisualAnimation(host, time, input.physicsState, input.dualMode, input.displaySpeedKmh);
    else animation.updateCurrentState(time);
    const state = vehicle.audioState();
    if (state !== previousState && state === 10 && vehicle.dualBoosterMode() === 3 && resources.dualUse)
      animation.enterDualUse();
    previousState = state;
    vehicle.setAnimationSlot(animation.state);
  };
}

export async function createKeyboardDrive(config, { startBoosterWindow = false, nativeInput = true, inputVersion = nativeInput ? currentInputVersion : 1, practiceStart, startOffset = 0 } = {}) {
  const env = await createRecordedEnvironment(config);
  const assets = inputVersion >= 4 ? driveAssets(config.vehicleId) : null;
  if (inputVersion >= 5) {
    if (!assets.physics) throw Error('Car resource missing physics parameters, please rerun prepare-telemetry.mjs.');
    const { dimensions, visual } = assets.physics;
    // These two extents are read directly by tyre forces, wheel probes and wall contacts.
    // The remaining shape fields are runtime-backed getters on the native vehicle.
    env.vehicle.collisionShape.rawHalfWidth = dimensions.rawHalfWidth;
    env.vehicle.collisionShape.rawHalfLength = dimensions.rawHalfLength;
    Object.assign(env.vehicle.tuning, visual);
    env.signature = { ...env.signature, dimensions: 'kart-model-p3553', vehiclePhysics: assets.physics };
  }
  if (practiceStart) {
    const start = practiceStart(env.track.route);
    env.track = { ...env.track, data: { ...env.track.data, start: { ...env.track.data.start, ...start } } };
  }
  env.reset(startOffset);
  const raceClock = new TimeAttackLifecycle();
  if (startBoosterWindow) raceClock.startAtMs = env.now;
  const samples = [], commands = [], keys = [], driftStarts = [], shortBoostActivations = [];
  const stockGains = [], releases = [], uses = [], shortBoostWindow = [];
  const slots = () => env.vehicle.timeAttackSpeedSlots().filter(slot => slot >= 0).length;
  const record = () => { env.record(); env.frames.at(-1).push(slots()); };
  env.frames[0].push(slots());
  const keyboard = inputVersion >= 2 ? keyboardInput() : null, steering = [], edges = [];
  const supportsExKey = inputVersion >= 3;
  const bitNames = supportsExKey ? keyNames : keyNames.slice(0, 6);
  const definitions = supportsExKey ? actions : actions.slice(0, 64);
  const attempts = [];
  const vehicle = env.vehicle;
  const updateTransform = kartTransform(assets?.transform, env.now);
  const transformSlots = updateTransform ? [[0, vehicle.runtime.animationSlot]] : null;
  const thresholdPct = vehicle.tuning.instAccelGaugeLength > 0
    ? 100 * vehicle.tuning.instAccelGaugeMinUsable / vehicle.tuning.instAccelGaugeLength : null;
  function tick(entry) {
    const mask = Array.isArray(entry) ? entry.at(-1) : entry;
    const previous = env.previousInput, vehicle = env.vehicle, start = env.elapsed;
    function send(command, state) {
      const use = command.kind === 'use-item-or-booster', beforeUse = use && slots();
      const driftStart = command.kind === 'drift-start';
      const decay = driftStart ? vehicle.runtime.driftDecay : 0;
      const exceed = command.kind === 'instant-acceleration';
      const before = exceed && vehicle.timeAttackTachometerExceed();
      const chargePct = exceed && 100 * vehicle.timeAttackTachometerGauges().instantRatio;
      const shortWindow = command.kind === 'forward-down' && vehicle.runtime.driftLifecycleB50 > 0;
      vehicle.handleDrivingCommand(command, state);
      if (shortWindow && vehicle.runtime.physicsState === 2 && vehicle.runtime.driftLifecycleB50 === 0)
        shortBoostActivations.push(start);
      if (exceed) {
        const active = vehicle.timeAttackTachometerExceed().active;
        const outcome = thresholdPct === null ? 'unsupported' : before.active ? 'already-active' :
          active ? 'activated' : 'low-gauge';
        attempts.push({ timeMs: start, outcome, chargePct });
      }
      if (driftStart) {
        const outcome = vehicle.speedRaceMode?.kind === 'grip' ? 'grip' : decay > 0 ? 'cooldown'
          : vehicle.runtime.delayedDriftRequest ? 'pending-contact' : 'accepted';
        driftStarts.push({ timeMs: start, direction: command.direction, outcome,
          ...(outcome === 'cooldown' && { cooldownMs: decay * 1000 }) });
      }
      commands.push({ timeMs: start, ...command });
      if (use) {
        const afterUse = slots(), end = start + 16;
        if (afterUse < beforeUse) releases.push(end);
        // Several presses can share a physics tick. Expose their net spend before any refill.
        if (uses.at(-1)?.[0] === end) uses.at(-1)[2] = afterUse;
        else uses.push([end, beforeUse, afterUse]);
      }
      if ((command.kind === 'forward-down' || command.kind === 'forward-up') && raceClock.isStartBoosterWindow(env.now))
        vehicle.startRaceBooster();
    }
    let input;
    if (keyboard) {
      input = keyboard.apply(entry, send);
      const direction = -input.steer; // Presentation uses left = -1, client physics uses left = +1.
      if (!steering.length || steering.at(-1)[1] !== direction) steering.push([start, direction]);
      if (Array.isArray(entry)) edges.push([start, ...entry]);
    } else {
      // Resume old keyboard journals with the control rules used when the drive was created.
      const a = definitions[mask];
      input = { ...previous, forward: a.forward, reverse: a.reverse, steer: a.steer,
        rawSteer: a.steer, rawDriftHeld: a.drift, derivedDriftHeld: a.drift };
      if (previous.forward !== input.forward) send({ kind: input.forward ? 'forward-down' : 'forward-up' }, input);
      if (a.drift && (!previous.rawDriftHeld || previous.steer !== a.steer)) send({ kind: 'drift-start', direction: a.steer }, input);
      if (!a.drift && previous.rawDriftHeld) send({ kind: 'drift-stop', active: false }, input);
      if (a.boost && !(keys.at(-1) & 32)) send({ kind: 'use-item-or-booster' }, input);
    }
    env.previousInput = input; env.lastAction = mask;
    env.now += 16; env.elapsed += 16; env.steps++;
    env.coordinator.run(env.now, input);
    updateTransform?.(vehicle, env.now);
    if (transformSlots && transformSlots.at(-1)[1] !== vehicle.runtime.animationSlot)
      transformSlots.push([env.elapsed, vehicle.runtime.animationSlot]);
    const beforeRefill = slots();
    if (vehicle.updateModeInventory() && slots() > beforeRefill) stockGains.push(env.elapsed);
    env.recordPose();
    // At this tick boundary the next forward-down can consume the drift-exit window.
    const canShortBoost = vehicle.runtime.driftLifecycleB50 > 0 && vehicle.speedRaceMode?.kind !== 'grip';
    if (canShortBoost !== (shortBoostWindow.at(-1)?.[1] ?? false))
      shortBoostWindow.push([env.elapsed, canShortBoost]);
    keys.push(entry);
    if (samples.at(-1)?.[2] === mask) samples.at(-1)[1] = env.elapsed;
    else samples.push([start, env.elapsed, mask]);
    env.farthest = Math.max(env.farthest, env.courseProgress());
    if (env.world.getRouteState(vehicle).lap > config.laps && env.farthest > env.track.length * config.laps * 0.98)
      env.reason = 'finished';
    else if (env.elapsed >= config.maxEpisodeSeconds * 1000) env.reason = 'timeout';
    env.done = !!env.reason;
    if (env.steps % 4 === 0 || env.done) record();
  }
  function snapshot(full) {
    const run = env.replay(full);
    if (transformSlots) run.transformSlots = full ? transformSlots.slice() : transformSlots.slice(-16);
    run.stockEvents = { gains: full ? stockGains.slice() : stockGains.slice(-32),
      releases: full ? releases.slice() : releases.slice(-32), uses: full ? uses.slice() : uses.slice(-64) };
    run.shortBoostActivations = full ? shortBoostActivations.slice() : shortBoostActivations.slice(-32);
    run.shortBoostWindow = full ? shortBoostWindow.slice() : shortBoostWindow.slice(-64);
    run.columns.push('nitroStock');
    run.signature = { ...run.signature, action: 'human-keymask-v' + inputVersion, actionFrames: 1 };
    if (startBoosterWindow) run.startBoosterWindow = true;
    run.actions = definitions.map(a => a.name);
    run.controls = { ...run.controls, source: 'human-keyboard', definitions, samples: full ? samples : samples.slice(-32),
      commands: full ? commands : [], keyBits: bitNames, driftStarts: full ? driftStarts.slice() : driftStarts.slice(-32),
      ...(supportsExKey && { exceedThresholdPct: thresholdPct, exceedAttempts: full ? attempts.slice() : attempts.slice(-16) }),
      ...(keyboard && { steering: full ? steering : steering.slice(-32), orderedMasks: full ? edges : undefined }) };
    run.frames = full ? env.frames.slice() : env.frames.slice(-12);
    if (run.frames.at(-1)[0] !== env.elapsed) {
      record(); run.frames.push(env.frames.pop());
    }
    if (!full) {
      delete run.route;
      run.poses = run.poses.slice(-32);
      run.camera.rows = run.camera.rows.slice(-32);
      run.wheels.rows = run.wheels.rows.slice(-32);
      run.boosterStates = run.boosterStates.slice(-16);
    }
    return run;
  }
  return { tick, keys, env, snapshot, get lastNitroReleaseMs() { return releases.at(-1); } };
}

function trainingRoute(meta,start) {
  try {
    const path = new ReferencePath({ ...meta.config, referenceId:meta.referenceId, referencePlayer:0 },start);
    return { ready:true, meters:path.length };
  } catch (error) {
    return { ready:false, reason:error.message };
  }
}

// The input journal is authoritative. Evicted sessions can be resumed after a restart.
export function createHumanDrives(resources) {
  const cache = new Map(), pending = new Map();
  async function session(dir, meta) {
    let active = cache.get(dir);
    if (!active) {
      active = await createKeyboardDrive(meta.config, { startBoosterWindow: meta.startBoosterWindow === true, inputVersion: meta.inputVersion ?? 1 });
      const bytes = readFileSync(keyFile(dir)), committed = restoreTicks(bytes, active.tick);
      if (committed < bytes.length) truncateSync(keyFile(dir), committed);
    }
    cache.delete(dir); cache.set(dir, active);
    if (cache.size > 5) cache.delete(cache.keys().next().value);
    return active;
  }
  function tickCount(dir, meta) {
    if (!(meta.inputVersion >= 2)) return statSync(keyFile(dir)).size;
    return cache.get(dir)?.keys.length ?? readFileSync(keyFile(dir)).reduce((n, b) => n + Number(b < 128), 0);
  }
  function list() {
    if (!existsSync(root())) return [];
    return readdirSync(root()).flatMap(id => {
      const dir = file(root(), id), meta = readJson(metaFile(dir), null);
      return meta ? [{ ...meta, ticks: tickCount(dir, meta) }] : [];
    }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  function save(dir, meta, s) {
    const run = s.snapshot(true);
    if (!run.result.reason) run.result.reason = 'manual';
    atomicJson(file(dir, 'run.json'), run);
    const saved = { ...meta, status: 'saved', timeMs: s.env.elapsed, completed: run.result.completed };
    try {
      if (onlineUser() && replayList().length >= 30) throw Error('Video learning library full.');
      const { recording, zCeiling } = decodeReplayFile(exportSimulationKsv(run));
      recording.players[0].playerName = 'Human demo';
      recording.recordTitle = 'Web Trial · Human Demo.';
      recording.description = 'Human drive ' + meta.id;
      const bytes = encodeKsvFile(recording, zCeiling, replayCompression);
      const artifact = importReplay(bytes, 'Trial Demo-' + meta.config.trackId + '-' + meta.id.slice(0, 8) + '.ksv');
      if (run.controls.exceedAttempts)
        atomicJson(file(replayDir(artifact.id), 'exceed-input.json'), humanExceedCues(run.controls.exceedAttempts));
      saved.referenceId = artifact.id;
      saved.trainingRoute = trainingRoute(saved,s.env.track.data.start.position);
    } catch (error) { saved.exportError = error.message; }
    atomicJson(metaFile(dir), saved);
    cache.delete(dir);
    return saved;
  }
  return async function handle(method, route, input) {
    if (route === '/api/drives' && method === 'GET') return list();
    if (route === '/api/drives' && method === 'POST') {
      const config = validateConfig({ trackId: input.trackId, vehicleId: input.vehicleId, laps: input.laps,
        maxEpisodeSeconds: 600 }, resources.tracks.filter(t => t.available).map(t => t.id));
      if (onlineUser() && list().length >= 30) throw makeError('Trial video reached account limit.', 429);
      const meta = { id: randomUUID(), config, inputVersion: currentInputVersion, ...(input.startBoosterWindow === true && { startBoosterWindow: true }), createdAt: new Date().toISOString(), status: 'recording' };
      const dir = file(root(), meta.id);
      atomicJson(metaFile(dir), meta);
      appendFileSync(keyFile(dir), Buffer.alloc(0), { mode: 0o600 });
      const s = await session(dir, meta);
      return { meta, ticks: 0, run: s.snapshot(false) };
    }
    const match = /^\/api\/drives\/([a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})(?:\/(input|finish|keys))?$/.exec(route);
    if (!match) throw makeError('No such trial address.', 404);
    const dir = file(root(), match[1]), action = match[2];
    async function execute() {
      const meta = readJson(metaFile(dir));
      if (method === 'GET' && !action && meta.status === 'saved') {
        if (meta.referenceId && !meta.trainingRoute) {
          const track=await loadTrack(meta.config.trackId);
          meta.trainingRoute=trainingRoute(meta,track.data.start.position);
        }
        return { meta, ticks: tickCount(dir, meta), run: readJson(file(dir, 'run.json')) };
      }
      if (method === 'GET' && action === 'keys') {
        const run = readJson(file(dir, 'run.json'));
        return { id: meta.id, signature: run.signature, result: run.result, ...run.controls };
      }
      if (meta.status === 'saved' && method === 'POST' && ['input', 'finish'].includes(action))
        return { meta, ticks: tickCount(dir, meta) };
      const s = await session(dir, meta);
      if (method === 'POST' && action === 'input') {
        const { from, keys } = input;
        const maxMask = meta.inputVersion >= 3 ? 127 : 63;
        const isMask = k => Number.isInteger(k) && k >= 0 && k <= maxMask;
        const isTick = k => isMask(k) || (meta.inputVersion >= 2 && Array.isArray(k) &&
          k.length >= 2 && k.length <= 256 && k.every(isMask));
        if (!Number.isSafeInteger(from) || from < 0 || !Array.isArray(keys) || keys.length > 32 ||
          !keys.length || keys.some(k => !isTick(k)))
          throw makeError('Invalid keypress sequence.', 400);
        if (from > s.keys.length || keys.some((k, i) => from + i < s.keys.length && JSON.stringify(s.keys[from + i]) !== JSON.stringify(k)))
          throw makeError('Keypress progress conflict, please reopen this trial.', 409);
        const start = s.keys.length;
        try {
          for (const mask of keys.slice(start - from)) { if (s.env.done) break; s.tick(mask); }
          if (s.keys.length > start) appendFileSync(keyFile(dir), encodeTicks(s.keys.slice(start)));
        } catch (e) { cache.delete(dir); throw e; }
      } else if (!(method === 'GET' && !action) && !(method === 'POST' && action === 'finish')) {
        throw makeError('No such trial operation.', 404);
      }
      if (s.env.done || action === 'finish') return { meta: save(dir, meta, s), ticks: s.keys.length };
      return { meta, ticks: s.keys.length, run: s.snapshot(false) };
    }
    const next = (pending.get(dir) || Promise.resolve()).catch(() => {}).then(execute);
    pending.set(dir, next);
    try { return await next; } finally { if (pending.get(dir) === next) pending.delete(dir); }
  };
}
