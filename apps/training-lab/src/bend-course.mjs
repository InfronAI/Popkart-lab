// Native-keyboard exercises on two measured sections of village_R01.
import { createKeyboardDrive } from './human-drive.mjs';
import { validateConfig } from './config.mjs';
import { readJson } from './storage.mjs';
import { replayDir } from './replays.mjs';
import path from 'node:path';

export const sourceId = 'a5464d5badb575d3f13b6591';
export const onset = [null, 744, 752, 760, 768];
export const holds = [96, 160, 224, 288, 352];
export const config = validateConfig({ trackId: 'village_R01', vehicleId: 1587, laps: 2 });
export const trainEntries = [155, 178, 200].flatMap((speed) => [-2, 2].map((offset) => ({ speed, offset })));
export const testEntries = [162, 185, 195].flatMap((speed) =>
  [-3, 0, 3].map((offset) => ({ speed, offset })),
);

export function surveyPath() {
  const reference = readJson(path.join(replayDir(sourceId), 'visual.json'));
  const segment = reference.reviewSegments.find((s) => s.id === 'first-right-bend');
  if (!segment) throw Error('Village Highway first corner recording needs to be installed');
  const points = reference.poses.filter((p) => p[0] >= segment.from && p[0] <= segment.until);
  if (points.length < 3) throw Error('First corner recording missing available calibrated car position');
  const line = [[143.78, -725], ...points.map((p) => p.slice(1, 3))];
  // Extend the last surveyed tangent for steering lookahead beyond the exit gate.
  const last = line.at(-1),
    prev = line.at(-3),
    scale = 60 / Math.hypot(last[0] - prev[0], last[1] - prev[1]);
  line.push([last[0] + scale * (last[0] - prev[0]), last[1] + scale * (last[1] - prev[1])]);
  return line;
}

export function pursuit(line) {
  const stations = [0];
  for (let i = 1; i < line.length; i++)
    stations.push(stations[i - 1] + Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]));
  return (p, ahead = 45) => {
    let station = 0,
      nearest = Infinity;
    for (let i = 1; i < line.length; i++) {
      const a = line[i - 1],
        b = line[i],
        dx = b[0] - a[0],
        dz = b[1] - a[1],
        length = stations[i] - stations[i - 1];
      if (!length) continue;
      const u = Math.max(0, Math.min(1, ((p.x - a[0]) * dx + (p.z - a[1]) * dz) / (length * length)));
      const distance = (a[0] + u * dx - p.x) ** 2 + (a[1] + u * dz - p.z) ** 2;
      if (distance < nearest) {
        nearest = distance;
        station = stations[i - 1] + u * length;
      }
    }
    const look = Math.min(stations.at(-1), station + ahead);
    const i = Math.max(
        1,
        stations.findIndex((x) => x >= look),
      ),
      u = (look - stations[i - 1]) / (stations[i] - stations[i - 1]);
    return line[i].map((v, axis) => line[i - 1][axis] + u * (v - line[i - 1][axis]));
  };
}

const angleWrap = (angle) => Math.atan2(Math.sin(angle), Math.cos(angle));
const sharp = { x: 143.78, z: -725, forward: -1 };
const gentle = { x: 865.8, z: -600, forward: 1 };
function gentleStart(route) {
  const [x, z, y] = route[119];
  return { position: { x, y, z }, forward: { x: 0, y: 0, z: 1 } };
}
export function turnAhead(line, origin = sharp) {
  const point = pursuit(line)(origin, 100);
  const heading = Math.atan2(point[0] - origin.x, origin.z - point[1]);
  return angleWrap(heading - (origin.forward > 0 ? Math.PI : 0));
}
export function features(phase, speed, x, heading, lateral, z, curve) {
  const v = [
    1,
    (speed - 180) / 30,
    (x - 144) / 6,
    heading,
    lateral / 15,
    (-z - 725) / 50,
    (curve - 0.3) / 0.2,
  ];
  return phase === 0 ? [...v, ...v.map(() => 0)] : [...v.map(() => 0), ...v];
}

export async function runCorner(line, entry, choose, keepReplay = false, chooseRepeat, afterRelease) {
  const isGentle = entry.section === 'gentle';
  const drive = await createKeyboardDrive(config, {
    inputVersion: 5,
    startBoosterWindow: true,
    practiceStart: isGentle ? gentleStart : undefined,
  });
  return driveCorner(drive, line, entry, choose, { keepReplay, chooseRepeat, afterRelease });
}

export function driveCorner(drive, line, entry, choose, { keepReplay, chooseRepeat, afterRelease } = {}) {
  const isGentle = entry.section === 'gentle';
  const origin = isGentle ? gentle : sharp;
  const { env } = drive,
    vehicle = env.vehicle,
    body = vehicle.body;
  const initialCrashes = vehicle.runtime.resultCrashCount;
  const deadline = env.elapsed + 18000;
  const road = isGentle ? env.track.route.slice(124, 133) : line;
  const target = pursuit(road);
  const curve = turnAhead(road, origin);
  const decisions = [];
  let repeat,
    firstRelease,
    repeatAt,
    repeatTapped = false,
    gaugeAtEntry,
    releaseState,
    firstTapMs,
    repeatTapMs,
    gate,
    plan,
    holdMs,
    driftAt,
    priorMask = 0,
    tapped = false,
    exit = false;
  while (!env.done && env.elapsed < deadline) {
    const p = body.position,
      speed = vehicle.displaySpeedKmh(),
      heading = Math.atan2(body.forward.x, -body.forward.z);
    const depth = (p.z - origin.z) * origin.forward;
    const decide = (phase) => {
      const obs = features(
        phase,
        speed,
        isGentle ? 144 + origin.x - p.x : p.x,
        isGentle ? angleWrap(heading - Math.PI) : heading,
        vehicle.runtime.localRightSpeed,
        -725 - depth,
        curve,
      );
      const pick = choose(phase, obs);
      if (!Number.isInteger(pick.action) || pick.action < 0 || pick.action >= onset.length)
        throw Error('Invalid skill action');
      decisions.push({ ...pick, obs, phase, ms: env.elapsed });
      return pick.action;
    };
    if (!gate && depth >= 0) {
      if (vehicle.runtime.resultCrashCount > initialCrashes) throw Error('Collision during entry preparation phase');
      gate = { time: env.elapsed, x: p.x, z: p.z, speed, heading };
      gaugeAtEntry = vehicle.mainGaugeRatio();
      plan = onset[decide(0)];
    }
    const crossed = isGentle ? p.z >= -432 : p.x >= 310;
    if (gate && (vehicle.runtime.resultCrashCount > initialCrashes || crossed)) {
      const inside = isGentle ? Math.abs(p.x - 842) <= 15 : p.z >= -840 && p.z <= -804;
      exit = vehicle.runtime.resultCrashCount === initialCrashes && crossed && inside;
      break;
    }
    if (gate && plan && driftAt === undefined && depth >= plan - 725) {
      driftAt = env.elapsed;
      holdMs = holds[decide(1)];
    }
    const [tx, tz] = gate ? target(p) : [origin.x - origin.forward * entry.offset, p.z + origin.forward * 25];
    const angle = Math.atan2(tx - p.x, p.z - tz) - heading,
      err = Math.atan2(Math.sin(angle), Math.cos(angle));
    const throttle = gate || speed <= entry.speed ? 1 : 0;
    let mask = throttle | (err > 0.025 ? 8 : err < -0.025 ? 4 : 0);
    const drifting = driftAt !== undefined && env.elapsed - driftAt < holdMs;
    if ((chooseRepeat || afterRelease) && driftAt !== undefined && !drifting && firstRelease === undefined) {
      firstRelease = env.elapsed;
      releaseState = {
        speed,
        lateral: vehicle.runtime.localRightSpeed,
        turn: err,
        cooldownMs: 1000 * vehicle.runtime.driftDecay,
        holdMs,
        gauge: vehicle.mainGaugeRatio(),
        ...(afterRelease && { x: p.x, z: p.z }),
      };
      repeat = chooseRepeat?.(releaseState);
      afterRelease?.release(releaseState, env.elapsed);
    }
    if (repeat && repeatAt === undefined && env.elapsed - firstRelease >= repeat.waitMs)
      repeatAt = env.elapsed;
    const repeating = repeatAt !== undefined && env.elapsed - repeatAt < repeat.holdMs;
    if (drifting || repeating) mask = 25;

    if (afterRelease?.steer && firstRelease !== undefined) mask = afterRelease.steer(mask, env.elapsed - firstRelease);
    let tick = mask;
    if (afterRelease?.tick && firstRelease !== undefined) {
      tick = afterRelease.tick(mask, env.elapsed, vehicle, priorMask);
      mask = Array.isArray(tick) ? tick.at(-1) : tick;
    } else if (
      driftAt !== undefined &&
      !drifting &&
      !repeating &&
      (repeatAt === undefined ? !tapped : !repeatTapped) &&
      vehicle.runtime.driftLifecycleB50 > 0
    ) {
      if (priorMask & 1) tick = [mask & ~1, mask];
      if (repeatAt === undefined) firstTapMs = env.elapsed;
      else repeatTapMs = env.elapsed;
      if (repeatAt === undefined) tapped = true;
      else repeatTapped = true;
    }
    drive.tick(tick);
    if (afterRelease?.sample && firstRelease !== undefined) afterRelease.sample(vehicle, env.elapsed, mask);
    priorMask = mask;
  }
  if (!gate) throw Error('Did not reach practice corner entrance');
  const replay = drive.snapshot(true);
  const short = replay.boosterStates.some(([t, state]) => t >= gate.time && state === 2);
  const accepted = replay.controls.driftStarts.filter(
    (e) => e.timeMs >= gate.time && e.outcome === 'accepted',
  ).length;
  return {
    gate,
    exit,
    ms: env.elapsed - gate.time,
    kmh: vehicle.displaySpeedKmh(),
    collisions: vehicle.runtime.resultCrashCount - initialCrashes,
    short,
    accepted,
    skill: exit && accepted === 1 && short,
    decisions,
    ...((chooseRepeat || afterRelease) && {
      repeatAt,
      firstRelease,
      releaseState,
      firstTapMs,
      repeatTapMs,
      gaugeAtEntry,
      gaugeAtExit: vehicle.mainGaugeRatio(),
      refills: replay.stockEvents.gains.filter((t) => t > gate.time).length,
      requests: replay.controls.driftStarts.filter((e) => e.timeMs >= gate.time),
      boosts: replay.shortBoostActivations.filter((t) => t >= gate.time),
    }),
    ...(keepReplay && { replay }),
  };
}
