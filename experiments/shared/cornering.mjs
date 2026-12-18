import assert from 'node:assert/strict';

// Each route point is a local displacement divided by its lookahead distance.
const distances = [8, 20, 40, 75];

function routeHeading(obs, lookahead) {
  const distance = Math.max(8, Math.min(75, lookahead));
  let segment = 0;
  while (segment < distances.length - 2 && distance > distances[segment + 1]) segment++;
  const blend = (distance - distances[segment]) / (distances[segment + 1] - distances[segment]);
  const i = 8 + 2 * segment;
  const lateral = (1 - blend) * obs[i] + blend * obs[i + 2];
  const forward = (1 - blend) * obs[i + 1] + blend * obs[i + 3];
  return Math.atan2(lateral, forward);
}

export function cornerAction(obs, tuning, techniques = true) {
  const speed = 100 * obs[0];
  const angle = routeHeading(obs, speed * tuning.look);
  const turn = Math.atan2(obs[14], obs[15]);
  const error = angle - tuning.yaw * obs[2] - tuning.slip * obs[1];
  const steer = Math.abs(error) < 0.04 ? 0 : Math.sign(error);
  if (techniques && steer && speed > 26 && steer * turn > tuning.turn &&
      steer * angle > 0.09 && Math.abs(obs[1]) < tuning.maxSlip) return steer < 0 ? 3 : 4;
  if (techniques && obs[4] > 0 && Math.abs(turn) < 0.32 && Math.abs(obs[2]) < 0.45) return steer < 0 ? 6 : steer > 0 ? 7 : 5;
  return steer < 0 ? 1 : steer > 0 ? 2 : 0;
}

// Estimate lateral clearance from three angled wall rays per side. Beyond the
// margin the steering correction is zero and the route follower takes over.
export function clearanceAction(obs, p) {
  const heading = i => Math.atan2(obs[i], obs[i + 1]);
  const near = heading(10), middle = heading(12), far = heading(14), distant = heading(16);
  const left = 45 * Math.min(0.97 * obs[18], 0.73 * obs[19], 0.44 * obs[20]);
  const right = 45 * Math.min(0.97 * obs[24], 0.73 * obs[23], 0.44 * obs[22]);
  const correction = Math.max(0, 1 - left / p.margin) - Math.max(0, 1 - right / p.margin);
  const speed = obs[0] * 100;
  const angle = p.look === undefined ? far * p.blend + middle * (1 - p.blend) : routeHeading(obs, speed * p.look);
  const error = angle + p.avoid * correction - p.yaw * obs[2] - p.slip * obs[1];
  const steer = Math.abs(error) < 0.04 ? 0 : Math.sign(error);
  const bend = Math.max(Math.abs(distant - middle), Math.abs(far - near) * 0.7);
  const tightBend = Math.max(Math.abs(far - near), Math.abs(distant - middle) * 0.85);
  const speedLimit = p.look === undefined ? p.base - p.slow * Math.min(1.6, bend) :
    Math.max(17, p.base - p.slow * Math.min(1.7, tightBend));
  if (speed > speedLimit) return steer < 0 ? 9 : steer > 0 ? 10 : 8;
  return steer < 0 ? 1 : steer > 0 ? 2 : 0;
}

export function teacherFromCalibration(calibration, signature, techniques = true) {
  assert.deepEqual(calibration.signature, signature);
  const tuning = calibration.selected?.tuning;
  const clearance = calibration.format === 'kart-clearance-calibration-v1';
  assert.ok(clearance || calibration.format === 'kart-corner-calibration-v1', 'Unsupported calibration file');
  const keys = clearance ? [tuning?.look === undefined ? 'blend' : 'look', 'yaw', 'slip', 'margin', 'avoid', 'base', 'slow'] :
    ['look', 'yaw', 'slip', 'turn', 'maxSlip'];
  for (const key of keys) assert.ok(Number.isFinite(tuning?.[key]), 'Missing valid calibration parameters ' + key);
  return clearance ? obs => clearanceAction(obs, tuning) : obs => cornerAction(obs, tuning, techniques);
}

// Count actual successful inventory consumption at the physics method boundary.
// A request can be rejected even with a populated slot while another boost is active.
export function countBoostActivations(vehicle) {
  const start = vehicle.startNormalBooster;
  let activations = 0;
  vehicle.startNormalBooster = function(input) {
    const accepted = start.call(this, input);
    if (accepted) activations++;
    return accepted;
  };
  return () => activations;
}

// Successful boost commands run at the start of a decision. Drift and collision
// transitions are sampled after its four physics frames (or the shortened finish).
export function replayDrivingEvents(env, replay, boosts) {
  assert.deepEqual(env.signature, replay.signature);
  assert.equal(replay.controls.complete, true);
  const events = [];
  let obs = env.reset(replay.controls.startOffset);
  for (const [startMs, endMs, action] of replay.controls.samples) {
    assert.equal(env.elapsed, startMs);
    const boostingBefore = boosts();
    const driftingBefore = obs[5];
    const collisionsBefore = env.vehicle.runtime.resultCrashCount;
    obs = env.step(action).observation;
    assert.equal(env.elapsed, endMs);
    if (boosts() > boostingBefore) events.push({ timeMs: startMs, type: 'boost-start' });
    if (driftingBefore !== obs[5]) events.push({ timeMs: endMs, type: obs[5] ? 'drift-active' : 'drift-inactive' });
    const collisions = env.vehicle.runtime.resultCrashCount - collisionsBefore;
    if (collisions) events.push({ timeMs: endMs, type: 'collision', count: collisions });
  }
  assert.ok(env.done);
  assert.deepEqual(env.result(), replay.result);
  assert.deepEqual(env.frames, replay.frames);
  return { format: 'kart-driving-events-v1', startOffset: replay.controls.startOffset,
    signature: env.signature, result: env.result(), events };
}
