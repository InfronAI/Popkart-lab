import { ACTIONS } from '../../apps/training-lab/src/simulator.mjs';

// Keep the model's throttle, brake, drift and boost command. The stock coasting
// action has no steered counterpart and passes through unchanged.
const steerMap = [-1, 1].map(direction => ACTIONS.map((a, i) => {
  const id = ACTIONS.findIndex(b => b.steer === direction &&
    ['forward', 'reverse', 'drift', 'boost'].every(k => a[k] === b[k]));
  return id < 0 ? i : id;
}));
export const steerAction = (action, direction) => steerMap[direction === -1 ? 0 : 1][action];

export const protocols = {
  development: { offsets: [-0.55, 0.55], distances: [1380, 3120, 3520], lengths: [4, 8] },
  test: { offsets: [-0.62, 0.62], distances: [1400, 3140, 3540], lengths: [4, 8] },
};
export const tolerances = { positionMeters: 1.5, speedKmh: 10, sustainedMs: 512 };

function sample(env) {
  const { x, z } = env.vehicle.body.position;
  return { timeMs: env.elapsed, distance: env.previousDistance, x, z, speedKmh: env.vehicle.displaySpeedKmh() };
}

export function nominalRace(env, drive, offset) {
  let obs = env.reset(offset);
  const path = [sample(env)];
  while (!env.done) {
    obs = env.step(drive(obs)).observation;
    const row = sample(env);
    if (row.distance > path.at(-1).distance) path.push(row);
  }
  return { offset, result: env.result(), path };
}

// Interpolate the nominal car's coordinates and speed at equal course progress.
function deviation(row, path) {
  if (row.distance < path[0].distance || row.distance > path.at(-1).distance || path.length < 2) return null;
  let lo = 0, hi = path.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if (path[mid].distance <= row.distance) lo = mid;
    else hi = mid;
  }
  const a = path[lo], b = path[hi];
  const t = (row.distance - a.distance) / (b.distance - a.distance);
  const diff = k => row[k] - (a[k] + t * (b[k] - a[k]));
  return { positionMeters: Math.hypot(diff('x'), diff('z')), speedKmh: Math.abs(diff('speedKmh')) };
}

export function disturbedRace(env, drive, nominal, scenario) {
  const { offset, distance, direction, decisions } = scenario;
  let obs = env.reset(offset);
  let start = null, release = null, withinSince = null, recoveryMs = null, within = null;
  const inputs = [], contacts = [];
  let previousHits = env.vehicle.runtime.resultCrashCount;
  while (!env.done) {
    let action = drive(obs);
    if (!start && env.previousDistance >= distance) start = sample(env);
    if (start && inputs.length < decisions) {
      const applied = steerAction(action, direction);
      inputs.push({ timeMs: env.elapsed, predicted: action, applied });
      action = applied;
    }
    obs = env.step(action).observation;
    const hits = env.vehicle.runtime.resultCrashCount;
    if (hits > previousHits) contacts.push({ ...sample(env), count: hits - previousHits });
    previousHits = hits;
    if (inputs.length === decisions && !release) release = sample(env);
    if (release && recoveryMs === null) {
      const row = sample(env), error = deviation(row, nominal.path);
      if (error && error.positionMeters <= tolerances.positionMeters && error.speedKmh <= tolerances.speedKmh) {
        withinSince ??= env.elapsed;
        if (env.elapsed - withinSince >= tolerances.sustainedMs) {
          recoveryMs = env.elapsed - release.timeMs;
          within = { sinceMs: withinSince, confirmedMs: env.elapsed, ...error };
        }
      } else withinSince = null;
    }
  }
  const result = env.result();
  return { offset, distance, direction, decisions, start, release, inputs, changedDecisions: inputs.filter(i => i.predicted !== i.applied).length,
    recoveryMs, within, contacts, result, extraContacts: result.collisions - nominal.result.collisions,
    deltaMs: result.completed && nominal.result.completed ? result.timeMs - nominal.result.timeMs : null };
}
