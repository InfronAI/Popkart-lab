import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

// Measure first passages on the simulator's course-distance clock. Pose and
// outcome agreement tie each split to the exact replay served by the report.
export function studySplits(env, directory, episode, perLap) {
  const { hash } = episode.trace;
  const replay = JSON.parse(gunzipSync(readFileSync(path.join(directory, 'study-replays', hash + '.json.gz'))));
  assert.deepEqual(replay.signature, env.signature);
  assert.ok(replay.result.completed && replay.controls.complete);
  assert.equal(replay.controls.startOffset, episode.offset);
  env.reset(episode.offset);
  const boundaries = [{ tick: 0, timeMs: 0, collisions: 0 }];
  const ticksPerLap = 1000, total = env.config.laps * ticksPerLap;
  const ticksPerSector = ticksPerLap / perLap;
  const ticksPerInterval = ticksPerSector / 5;
  assert.ok(Number.isInteger(ticksPerInterval));
  const arrivalTimes = [0], impacts = [];
  let previousCrashes = env.vehicle.runtime.resultCrashCount;
  const recordPose = env.recordPose;
  env.recordPose = function () {
    recordPose.call(this);
    const distance = this.courseProgress();
    const crashes = this.vehicle.runtime.resultCrashCount;
    if (crashes > previousCrashes) {
      impacts.push({ timeMs: this.elapsed, total: crashes, count: crashes - previousCrashes,
        tick: Math.max(0, Math.min(total, Math.floor(distance * ticksPerLap / this.track.length))) });
    }
    assert.ok(crashes >= previousCrashes);
    previousCrashes = crashes;
    // Keep only the first visit. A collision or a reverse manoeuvre can revisit
    // a threshold many times, and a single physics tick may cross several.
    for (let next = arrivalTimes.length; next < total; next++) {
      const crossed = next % ticksPerLap === 0
        ? this.world.getRouteState(this.vehicle).lap > next / ticksPerLap
        : distance >= this.track.length * next / ticksPerLap;
      if (!crossed) break;
      arrivalTimes.push(this.elapsed);
      if (next % ticksPerInterval === 0) boundaries.push({ tick: next, timeMs: this.elapsed, collisions: this.vehicle.runtime.resultCrashCount });
    }
  };
  try {
    for (const [start, end, action] of replay.controls.samples) {
      assert.equal(env.elapsed, start);
      env.step(action);
      assert.equal(env.elapsed, end);
    }
  } finally { env.recordPose = recordPose; }
  assert.equal(env.poses.length, replay.poses.length);
  env.poses.forEach((row, i) => {
    const savedPose = replay.poses[i];
    assert.ok(row.length === savedPose.length && row.every((value, j) => value === savedPose[j]),
      'Replay physics pose mismatch:' + row[0] + ' ms');
  });
  assert.deepEqual(env.result(), replay.result);
  assert.equal(boundaries.length, total / ticksPerInterval);
  // Only publish a distance clock if every interior threshold was reached.
  if (arrivalTimes.length === total) arrivalTimes.push(env.elapsed);
  boundaries.push({ tick: total, timeMs: env.elapsed, collisions: env.vehicle.runtime.resultCrashCount });
  const drifts = replay.controls.samples.filter(row => replay.controls.definitions[row[2]].drift);
  const uses = replay.controls.commands.filter(c => c.kind === 'use-item-or-booster' && c.stockAfter < c.stockBefore);
  function measure(from, to) {
    const start = from.timeMs, end = to.timeMs;
    const inSplit = time => time >= start && time < end;
    assert.ok(end > start);
    return { start, end, collisions: to.collisions - from.collisions,
      driftActions: drifts.filter(row => inSplit(row[0])).length, activations: uses.filter(c => inSplit(c.timeMs)).length };
  }
  const cues = replay.decisions?.length && replay.decisions.every(d => Number.isInteger(d.routeGuide))
    ? replay.decisions.filter(d => d.guide !== d.routeGuide)
    : null;
  if (Number.isInteger(episode.driftCues)) {
    assert.ok(cues);
    assert.equal(cues.length, episode.driftCues);
    assert.equal(cues.filter(d => d.action === d.guide).length, episode.adoptedDriftCues);
  }
  const intervals = boundaries.slice(1).map((boundary, i) => {
    const from = boundaries[i], interval = measure(from, boundary);
    let brakeMs = 0, driftMs = 0;
    for (const [start, end, id] of replay.controls.samples) {
      if (end <= interval.start) continue;
      if (start >= interval.end) break;
      const duration = Math.min(end, interval.end) - Math.max(start, interval.start);
      const action = replay.controls.definitions[id];
      if (action.reverse) brakeMs += duration;
      if (action.drift) driftMs += duration;
    }
    if (cues) {
      const here = cues.filter(d => d.timeMs >= interval.start && d.timeMs < interval.end);
      interval.cues = here.length;
      interval.adopted = here.filter(d => d.action === d.guide).length;
    }
    return { ...interval, tick: from.tick, brakeMs, driftMs };
  });
  const coarse = boundaries.filter(b => b.tick % ticksPerSector === 0);
  const splits = coarse.slice(1).map((boundary, i) => {
    const split = measure(coarse[i], boundary);
    const parts = intervals.slice(i * 5, (i + 1) * 5);
    for (const key of ['collisions', 'driftActions', 'activations'])
      assert.equal(parts.reduce((n, part) => n + part[key], 0), split[key]);
    return { ...split, intervals: parts };
  });
  assert.equal(env.elapsed, episode.timeMs);
  for (const [key, total] of Object.entries({ collisions: episode.collisions, driftActions: episode.driftActions ?? drifts.length,
    activations: episode.activations ?? uses.length })) assert.equal(splits.reduce((n, split) => n + split[key], 0), total);
  for (const split of splits) for (const interval of split.intervals) {
    // The sampled counter includes the physical step that arrives at the end gate.
    assert.equal(impacts.filter(e => interval.start < e.timeMs && e.timeMs <= interval.end)
      .reduce((n, event) => n + event.count, 0), interval.collisions);
  }
  return { hash, splits, impacts, ...(arrivalTimes.length === total + 1 && { arrivalTimes }) };
}
