// Evaluate an inference-time change on the fixed second-lap 80–85% interval.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRecordedEnvironment } from '../../apps/training-lab/src/recording.mjs';
import { guideAction, OBS_SIZE } from '../../apps/training-lab/src/simulator.mjs';

export async function runWindowPair({ config, policy, steps, iteration, episode, guidedObservation, saveReplay, original }) {
  async function run(disable) {
    const world = await createRecordedEnvironment(config);
    let obs = world.reset(episode.offset);
    const gates = [], prefix = createHash('sha256');
    const record = world.recordPose.bind(world);
    world.recordPose = () => {
      record();
      if (gates.length < 2 && world.courseProgress() >= world.track.length * [1.80, 1.85][gates.length]) {
        gates.push({ time: world.elapsed, collisions: world.vehicle.runtime.resultCrashCount });
      }
    };
    let offered = 0, applied = 0, adopted = 0;
    while (!world.done) {
      const input = guidedObservation(world, obs, true);
      const inside = gates.length === 1;
      const decisionStartsBeforeEntry = !gates.length;
      const route = guideAction(obs);
      if (inside && input[OBS_SIZE] !== route) {
        offered++;
        if (disable) input[OBS_SIZE] = route;
        else applied++;
      }
      const tick = world.drive(policy, input, true, steps, iteration);
      if (inside && input[OBS_SIZE] !== route && tick.decision.action === input[OBS_SIZE]) adopted++;
      if (decisionStartsBeforeEntry) prefix.update(JSON.stringify([input, tick.decision]));
      obs = tick.transition.observation;
    }
    const replay = world.replay();
    for (const d of replay.decisions) {
      d.routeGuide = d.guide;
      d.guide = d.observation[OBS_SIZE];
      d.observation = d.observation.slice(0, OBS_SIZE);
    }
    const [start, end] = gates;
    assert.ok(start, 'Round did not reach experiment entry');
    const entryPoses = replay.poses.filter(p => p[0] <= start.time);
    prefix.update(JSON.stringify(entryPoses));
    const result = { entryMs: start.time, exitMs: end?.time ?? null, entryDigest: prefix.digest('hex'),
      segmentMs: end ? end.time - start.time : null, segmentCrashes: end ? end.collisions - start.collisions : null,
      offered, applied, adopted, completed: replay.result.completed, reason: replay.result.reason,
      raceMs: replay.result.timeMs, totalCrashes: replay.result.collisions };
    if (!disable) {
      for (const [key, value] of Object.entries(replay.result)) assert.equal(value, episode[key], key);
      if (original) {
        // Compare in the saved JSON representation (which encodes -0 as 0).
        const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
        for (const key of ['decisions', 'poses', 'controls']) {
          assert.equal(digest(replay[key]), digest(original[key]), 'Replay inconsistency:' + key);
        }
        result.trace = episode.trace.hash;
      }
    } else if (original) result.trace = saveReplay(replay, episode.offset, world.lastProgressAt);
    return result;
  }
  const on = await run(false), off = await run(true);
  assert.equal(on.entryMs, off.entryMs);
  assert.equal(on.entryDigest, off.entryDigest, 'Decisions and physics states before entry must match for both trials');
  assert.equal(off.applied, 0);
  return { offset: episode.offset, on, off };
}
