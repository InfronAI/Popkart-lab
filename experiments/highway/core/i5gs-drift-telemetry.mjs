// Match visible drift in the simulation to the driver's two-lap trajectory.
import assert from 'node:assert/strict';

export function driftEventTelemetry(replay, expectedHash, events, { meanError = false } = {}) {
  const {points, samples, hash: referenceHash} = replay.referenceComparison;
  assert.equal(referenceHash, expectedHash);
  assert.equal(samples.length, replay.poses.length);
  const windows = events.map(({event, start, end}) => {
    assert.ok(Number.isInteger(event) && end > start);
    return {event, start, end,
      samples: 0, windowMs: 0, visibleMs: 0, firstMs: null, lastMs: null, entryKph: null, exitKph: null,
      entryErrorM: null, ...(meanError && {meanErrorM: 0})};
  });
  for (let i = 0; i+1 < samples.length; i++) {
    const [time, index, fraction, deviation, speed] = samples[i];
    assert.equal(time, replay.poses[i][0]);
    const ref = points[index][2] + fraction * (points[index+1][2] - points[index][2]);
    for (const window of windows) {
      if (ref < window.start || ref >= window.end) continue;
      const next = samples[i+1];
      const dt = next[0] - time;
      window.samples++;
      window.windowMs += dt;
      if (replay.poses[i][8] & 128) window.visibleMs += dt;
      window.firstMs ??= time;
      window.lastMs = next[0];
      window.entryKph ??= speed * 3.6;
      window.entryErrorM ??= deviation;
      if (meanError) window.meanErrorM += deviation * dt;
      window.exitKph = next[4] * 3.6;
    }
  }
  if (meanError) {
    for (const window of windows) {
      window.meanErrorM = window.windowMs ? window.meanErrorM / window.windowMs : null;
    }
  }
  return windows;
}
