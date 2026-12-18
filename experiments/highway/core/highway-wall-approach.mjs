// Reconstruct pre-input physical frames from the native key journal.
import assert from 'node:assert/strict';
import { createKeyboardDrive } from '../../../apps/training-lab/src/human-drive.mjs';
import { config } from '../../../apps/training-lab/src/bend-course.mjs';
import { course, corners, raceHighway } from './highway-driving.mjs';

function firstWallContact(frames) {
  const i = frames.findIndex((frame, i) => i > 0 && frame.collisions > frames[i - 1].collisions);
  if (i < 0) return;
  // At a wall's end the ray can already see past it on the frame that reports impact.
  const left = Math.min(frames[i - 1].walls[0], frames[i].walls[0]);
  const right = Math.min(frames[i - 1].walls[6], frames[i].walls[6]);
  if (Math.min(left, right) >= 45) return;
  const side = right < left ? 1 : -1;
  return { frame: frames[i], side, ray: side > 0 ? 6 : 0 };
}

export async function traceWallApproach(plan, offset, key, includeFollowing = false) {
  const { keys, row, replay: recorded } = await raceHighway(plan, offset, true);
  const drive = await createKeyboardDrive(config, {
    startOffset: offset,
    inputVersion: 5,
    startBoosterWindow: true,
  });
  const { env } = drive,
    v = env.vehicle;
  const lapLength = course(env.track.route).length;
  const sector = row.sectors[key];
  const following = includeFollowing ? row.sectors[key + 1] : undefined;
  const last = following ?? sector;
  const frames = [];
  for (const tick of keys) {
    const ms = env.elapsed;
    if (ms >= sector.ms && ms <= last.ms + last.duration) {
      const sensors = env.observe();
      const { position, forward } = v.body;
      frames.push({
        ms,
        distance: env.courseProgress(),
        station: env.courseProgress() % lapLength,
        x: position.x,
        z: position.z,
        heading: Math.atan2(forward.x, -forward.z),
        speed: v.displaySpeedKmh(),
        lateralSpeed: v.runtime.localRightSpeed,
        grounded: v.wheels.grounded,
        walls: sensors.slice(18, 25).map((r) => r * 45),
        keys: tick,
        collisions: v.runtime.resultCrashCount,
      });
    }
    drive.tick(tick);
  }
  const replay = drive.snapshot(true);
  assert.equal(replay.result.timeMs, row.timeMs);
  assert.equal(replay.result.collisions, row.collisions);
  assert.equal(frames[0].speed, sector.speed);
  const releaseTimes = new Set(recorded.stockEvents.releases.map(ms => ms - 16));
  const stations = s => frames.filter(f => f.ms >= s.ms && f.ms < s.ms + s.duration && releaseTimes.has(f.ms))
    .map(f => f.station - corners[s.key % corners.length].start);
  const contact = firstWallContact(frames);
  const hit = contact?.frame;
  const release = hit && hit.ms < sector.ms + sector.duration && frames.findLast(f => f.ms < hit.ms && releaseTimes.has(f.ms));
  let wallNitro;
  if (release && hit.distance >= release.distance && hit.distance - release.distance <= 64) {
    const { side, ray } = contact;
    if (release.walls[ray] < 45) {
      const station = release.station - corners[key % corners.length].start;
      wallNitro = { side, within: Math.ceil(release.walls[ray] * 2) / 2, after: Math.ceil(station + 1.5) };
    }
  }
  const brakeDelays = [];
  let lastRelease;
  for (const f of frames) {
    if (f.ms >= sector.ms + sector.duration) break;
    if (releaseTimes.has(f.ms)) lastRelease = f.ms;
    const mask = Array.isArray(f.keys) ? f.keys.at(-1) : f.keys;
    if (lastRelease !== undefined && f.ms > lastRelease && (mask & 2)) {
      brakeDelays.push(f.ms - lastRelease);
      lastRelease = undefined;
    }
  }
  return { timeMs: row.timeMs, collisions: row.collisions, frames, nitroStations: stations(sector), brakeDelays,
    ...(wallNitro && { wallNitro }),
    ...(following && { followingNitroStations: stations(following) }) };
}

export function wallCheckpoints(frames, key, leads, beforeNextTurn = false) {
  const contact = firstWallContact(frames);
  if (!contact) return [];
  const { frame: hit, side, ray } = contact;
  const start = corners[key % corners.length].start;
  const stationOf = (frame) => frame.station ?? frame.distance;
  const next = corners[key % corners.length + 1];
  if (beforeNextTurn && (!next || stationOf(hit) < next.start || stationOf(hit) > next.start + 48)) return [];
  const origin = beforeNextTurn ? next.start : stationOf(hit);
  return leads.flatMap((lead) => {
    const station = Math.floor(origin - lead);
    if (station < start) return [];
    const f = frames.find((f) => stationOf(f) >= station);
    if (!f || (beforeNextTurn && stationOf(f) >= next.start) || f.walls[ray] >= 45) return [];
    return [{ after: station - start, within: Math.ceil(f.walls[ray] * 10) / 10, side, lateralSpeed: f.lateralSpeed }];
  });
}
