import { actionSteer, atTime } from '../../public/controls.js';
import { boostSoundAt } from '../../public/boost-audio.js';
import { effectTimeline, dualStageAt, dualWindowSample } from './effects.js';
import { frameInterval } from './frames.js';

// A replay can seek backwards or arrive as overlapping live windows. Store
// transitions on the simulation clock so drawing never advances rider state.
const riderRuns = new WeakMap();
const blendMs = [250, 400, 400, 100]; // f40 straight, f41/42 steering, f51 boost
const straight = [1, 0, 0, 0];
function poseWeights(segment, time) {
  const amount = Math.min(1, Math.max(0, (time - segment.time) / blendMs[segment.target]));
  return segment.from.map(
    (weight, index) => weight * (1 - amount) + (index === segment.target ? amount : 0),
  );
}
export function riderAt(run, time) {
  let segments = riderRuns.get(run);
  if (!segments) {
    const samples = run.controls?.samples;
    const directions = run.controls?.steering;
    const inputs = directions ?? (samples?.length ? samples : run.frames);
    const actionColumn = samples?.length ? 2 : 5;
    const effects = effectTimeline(run)?.states || [];
    const definitions = run.controls?.definitions;
    let i = 0,
      j = 0,
      steer = 0,
      boost = false;
    segments = [];
    while (i < inputs.length || j < effects.length) {
      const timestamp = Math.min(inputs[i]?.[0] ?? Infinity, effects[j]?.[0] ?? Infinity);
      if (inputs[i]?.[0] === timestamp) {
        const row = inputs[i++];
        const id = row[actionColumn], action = definitions?.[id];
        // Physics steering is positive for left. Keyboard/video definitions and
        // ordered keyboard samples already express the on-screen direction.
        if (directions) steer = row[1];
        else if (action && run.controls?.source !== 'simulator-decisions') steer = action.steer;
        else steer = -actionSteer(definitions, id);
      }
      if (effects[j]?.[0] === timestamp) boost = !!effects[j++][1];
      const target = boost ? 3 : steer < 0 ? 1 : steer > 0 ? 2 : 0;
      const prior = segments.at(-1);
      if (!prior || prior.target !== target)
        segments.push({
          time: timestamp,
          target,
          from: prior ? poseWeights(prior, timestamp) : straight,
        });
    }
    riderRuns.set(run, segments);
  }
  const segment = segments[atTime(segments, time, 'time')];
  return segment ? poseWeights(segment, time) : straight;
}
// Sample the already integrated camera path. Seeking cannot change the
// controller's history, and the last live keyframe never extrapolates.
export function cameraAt(track, time) {
  const rows = track?.rows;
  if (!rows?.length || !Number.isFinite(time) || time < rows[0][0]) return null;
  const i = atTime(rows, time), a = rows[i], b = rows[i + 1] ?? a;
  if (!a) return null;
  const t = Math.min(1, (time - a[0]) / (b[0] - a[0] || 1));
  const mix = (j) => a[j] + (b[j] - a[j]) * t;
  const sign = a[4] * b[4] + a[5] * b[5] + a[6] * b[6] + a[7] * b[7] < 0 ? -1 : 1;
  const rotation = [4, 5, 6, 7].map(j => a[j] + (sign * b[j] - a[j]) * t);
  const length = Math.hypot(...rotation);
  return { position: [mix(1), mix(2), mix(3)], rotation: rotation.map(n => n / length),
    horizontalFov: mix(8), near: track.near, far: track.far };
}
export function vehicleAt(run, time, route) {
  const rows = run?.frames;
  if (!rows?.length) return null;
  const { i, a, b, mix } = frameInterval(rows, time);
  const val = (j) => a[j] + (b[j] - a[j]) * mix;
  const decisions = run.decisions || [],
    idx = atTime(decisions, time, 'timeMs'),
    d = decisions[idx];
  const inventory = run.nitroInventory?.[atTime(run.nitroInventory, time)];
  const stockColumn = run.columns?.indexOf('nitroStock') ?? -1;
  const displayChargeColumn = run.columns?.indexOf('displayChargePct') ?? -1;
  const observed = d && time >= d.timeMs && time < d.endMs ? d.observation?.[4] : undefined;
  const stock = inventory?.[1] ?? (stockColumn >= 0 && time >= a[0] ? a[stockColumn] : undefined)
    ?? (Number.isFinite(observed) ? Math.round(observed * 3) : null);
  const gauge = time >= a[0] && Number.isFinite(a[7]) ? Math.round(a[7] * 100) : null;
  let heading;
  if (d && time <= d.endMs) {
    heading = d.heading;
    const next = decisions[idx + 1];
    if (next) {
      const delta = next.heading - heading;
      heading +=
        Math.atan2(Math.sin(delta), Math.cos(delta)) *
        Math.min(1, (time - d.timeMs) / (d.endMs - d.timeMs || 1));
    }
  }
  const pi = atTime(run.poses, time),
    pose = run.poses?.[pi];
  let motorSpeed = val(4) / 3.6;
  let attitude = null,
    pos = [val(1), val(3), val(2)];
  if (pose) {
    const next = run.poses[pi + 1] || pose;
    const prev = run.poses[pi - 1] ?? pose;
    if (next[0] > prev[0]) motorSpeed = 1000 * Math.hypot(next[1] - prev[1],
      next[2] - prev[2], next[3] - prev[3]) / (next[0] - prev[0]);
    const f = Math.min(1, (time - pose[0]) / (next[0] - pose[0] || 1));
    const sign = [4, 5, 6, 7].reduce((dot, j) => dot + pose[j] * next[j], 0) < 0 ? -1 : 1;
    const interp = (j) => pose[j] + f * (sign * next[j] - pose[j]);
    const q = [interp(5), interp(7), -interp(6), interp(4)];
    const length = Math.hypot(...q);
    attitude = q.map((n) => n / length);
    pos = [1, 3, 2].map((j) => pose[j] + f * (next[j] - pose[j]));
    const [x, y, z, w] = attitude;
    heading ??= Math.atan2(2 * (w * y + x * z), 1 - 2 * (x * x + y * y));
  }
  const timeline = effectTimeline(run), states = timeline?.states;
  const exceed = timeline?.exceed[atTime(timeline.exceed, time)];
  const exceedGauge = run.exceedGauge?.[atTime(run.exceedGauge, time)];
  const dualStage = dualStageAt(run, time);
  const driftEdge = timeline?.driftEdges[atTime(timeline.driftEdges, time)];
  const clippedDrift = run.liveId && run.poses?.[0]?.[0] > 0 && driftEdge?.[0] === run.poses[0][0];
  const ei = atTime(states, time),
    effect = pose && states?.[ei];
  if (!Number.isFinite(heading)) {
    const prev = rows[Math.max(0, i - 2)],
      after = rows[Math.min(rows.length - 1, i + 2)];
    heading =
      Math.hypot(after[1] - prev[1], after[2] - prev[2]) > 0.02
        ? Math.atan2(after[1] - prev[1], after[2] - prev[2])
        : route?.length > 1
          ? Math.atan2(route[1][0] - route[0][0], route[1][1] - route[0][1])
          : 0;
  }
  return {
    x: pos[0],
    y: pos[1],
    z: pos[2],
    attitude,
    camera: cameraAt(run.camera, time),
    time,
    riderWeights: riderAt(run, time),
    boosterStates: timeline?.boosterStates ?? [],
    dualStage, dualRemainingMs: dualStage?.kind === 'ready' ? dualWindowSample(run, dualStage, time)?.row[1] : null,
    exceedStartMs: exceed?.[1] ? exceed[0] : null,
    exceedPct: exceedGauge?.[1] ?? null, exceedReady: exceedGauge?.[2] ?? false,
    chargerState: run.chargerStates?.[atTime(run.chargerStates, time)],
    boostSound: boostSoundAt(run, timeline?.boosterStates ?? [], time),
    drifting: !!(pose?.[8] & 128),
    driftStartMs: driftEdge?.[1] && !clippedDrift ? driftEdge[0] : null,
    effect: effect ? effect[1] : null,
    effectTime: effect ? Math.max(0, time - effect[0]) : 0,
    effectRemaining: effect && states[ei + 1] ? Math.max(0, states[ei + 1][0] - time) : Infinity,
    nitroStock: stock, nitroSlots: inventory?.[3] ?? null, nitroCharge: inventory?.[2] ?? gauge,
    displayChargePct: time >= a[0] && Number.isFinite(a[displayChargeColumn]) ? a[displayChargeColumn] : null,
    speed: val(4), motorSpeed,
    heading,
    lap: Math.max(1, a[6]),
    collisions: run.countedImpacts?.[atTime(run.countedImpacts, time, 'timeMs')]?.total ?? a[8],
    landingContacts: run.landingContacts, landingSounds: run.landingSounds,
    collisionSound: run.collisionSounds?.[atTime(run.collisionSounds, time)],
    frameIndex: i,
  };
}
