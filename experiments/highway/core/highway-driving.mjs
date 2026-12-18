import { wallDistance, wallSteering } from './highway-wall-steering.mjs';
import { createKeyboardDrive } from '../../../apps/training-lab/src/human-drive.mjs';
import { config } from '../../../apps/training-lab/src/bend-course.mjs';
import { linkControl } from '../../../apps/training-lab/src/link-training.mjs';

// Distance along the closed village_R01 centreline in metres. Tight linked bends
// have separate entries so a late exit can affect the next entry in the same race.
export const corners = [
  [0, 290, 'Start straight and first right turn'],
  [405, 646, 'Left hairpin'],
  [730, 805, 'Right hairpin'],
  [980, 1140, 'Post-slope left turn'],
  [1205, 1280, 'Post-slope right turn'],
  [1400, 1560, 'On-bridge right turn'],
  [1725, 1800, 'Bridgehead left kink'],
  [1815, 1830, 'Bridgehead right kink'],
  [1950, 2250, 'Long slope right kink'],
  [2290, 2390, 'On-bridge slight right turn'],
  [2400, 2530, 'Off-bridge long right turn'],
  [2620, 2710, 'Overpass right kink'],
  [2750, 2830, 'Overpass left turn'],
  [2875, 2920, 'Ring entrance'],
  [2990, 3050, 'Ring exit'],
  [3155, 3200, 'Pre-descent left hairpin'],
  [3300, 3570, 'Landing right turn'],
  [3600, 3660, 'Pre-finish right kink'],
  [3675, 3700, 'Pre-finish left kink'],
].map(([start, apex, name]) => ({ start, apex, name }));
export const baseSetup = {
  look: 0.5,
  line: 2,
  grip: 29,
  brake: 23,
  lead: 10,
  hold: 0,
  technique: 'grip',
  boost: 0.45,
  ex: true,
  linkHold: 128,
  counter: 16,
  entryLine: 0,
};
export const initialPlan = () => corners.map(() => ({ ...baseSetup }));
const clip = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));

export function course(route) {
  const line = [{ s: 0, p: route[0] }];
  for (const p of route.slice(1)) {
    const last = line.at(-1),
      d = Math.hypot(...p.map((v, i) => v - last.p[i]));
    if (d > 0.001) line.push({ s: last.s + d, p });
  }
  const length = line.at(-1).s;
  function point(station) {
    const s = ((station % length) + length) % length;
    let lo = 0,
      hi = line.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (line[mid].s <= s) lo = mid;
      else hi = mid;
    }
    const a = line[lo],
      b = line[hi],
      u = (s - a.s) / (b.s - a.s);
    return [a.p[0] + (b.p[0] - a.p[0]) * u, a.p[1] + (b.p[1] - a.p[1]) * u];
  }
  const count = Math.ceil(length / 2),
    step = length / count,
    samples = [];
  for (let i = 0; i < count; i++) {
    const s = i * step,
      [x, z] = point(s),
      a = point(s - 5),
      b = point(s + 5);
    samples.push({ x, z, heading: Math.atan2(b[0] - a[0], a[1] - b[1]) });
  }
  const sample = (s) => samples[((Math.round(s / step) % count) + count) % count];
  for (let i = 0; i < count; i++) {
    const s = i * step,
      q = samples[i];
    q.curve = wrap(sample(s + 14).heading - sample(s - 14).heading) / 28;
  }
  return { length, sample };
}
let road;
const mirror = (mask) => (mask & ~12) | ((mask & 4) << 1) | ((mask & 8) >> 1);

export async function raceHighway(plan, offset, record = false) {
  if (![corners.length, 2 * corners.length].includes(plan.length))
    throw Error('Run must cover all corner sections for one or two laps');
  const drive = await createKeyboardDrive(config, {
    inputVersion: 5,
    startBoosterWindow: true,
    startOffset: offset,
  });
  const { env } = drive,
    v = env.vehicle;
  road ??= course(env.track.route);
  const sectors = [],
    lapEnds = [];
  const wallState = record ? { checks: [] } : {};
  const entrySpeeds = [], activeSetups = [];
  const carriedNitro = plan.some(g => g.deferredNitroAfter > 0 || g.fastLine?.deferredNitroAfter > 0) ? [] : null;
  let heldNitroKey = -1;
  let wallHoldKey = -1;
  let releaseKey = -1, releaseMs = -Infinity;
  let prevGround = false,
    airKey = -1,
    drift = null,
    priorMask = 0,
    lastPulse = -Infinity,
    attempted = -1,
    lastLap = 0,
    lastGate = -1;
  while (!env.done) {
    const t = env.elapsed,
      p = v.body.position,
      speed = v.displaySpeedKmh() / 3.6;
    // Distance includes the original track's connecting corridors and the lap count.
    const progress = clip(env.courseProgress(), 0, road.length * 2 - 0.01);
    const s = progress % road.length,
      lap = Math.floor(progress / road.length);
    const idx = corners.findLastIndex((c) => c.start <= s),
      key = lap * corners.length + idx;
    const base = plan.length === corners.length ? plan[idx] : plan[key];
    if (key > lastGate) {
      const entry = { key, ms: t, speed: v.displaySpeedKmh(), collisions: v.runtime.resultCrashCount };
      entrySpeeds[key] = entry.speed;
      if (base.fastLine) {
        const { fromCorner, minKmh, ...overrides } = base.fastLine;
        const measured = entrySpeeds[lap * corners.length + fromCorner];
        const applied = measured >= minKmh;
        if (applied) activeSetups[key] = { ...base, ...overrides };
        entry.fastLine = { fromCorner, minKmh, measured: measured ?? null, applied };
      }
      const setup = activeSetups[key] ?? base;
      if (carriedNitro && key > 0 && heldNitroKey === key - 1 && setup.deferredNitroAfter > 0) {
        carriedNitro[key] = Math.max(setup.nitroAfter ?? 0, setup.deferredNitroAfter);
        entry.deferredNitroAfter = carriedNitro[key];
      }
      sectors.push(entry);
      lastGate = key;
    }
    const g = activeSetups[key] ?? base;
    const near = road.sample(s + 18);
    const look = clip(speed * g.look, 11, g.lookMax ?? 60),
      target = road.sample(s + look);
    const lineShift =
      clip(target.curve * 55, -1, 1) * g.line -
      clip(road.sample(s + look + 35).curve * 55, -1, 1) * g.entryLine;
    const tx = target.x + Math.cos(target.heading) * lineShift,
      tz = target.z + Math.sin(target.heading) * lineShift;
    const error = wrap(Math.atan2(tx - p.x, p.z - tz) - Math.atan2(v.body.forward.x, -v.body.forward.z));
    const deadband = g.deadband ?? 0.023;
    const steer = error > deadband ? 8 : error < -deadband ? 4 : 0;
    let limit = 110;
    for (const ahead of [0, 12, 28, 50, 80, 115]) {
      const curve = Math.abs(road.sample(s + ahead).curve);
      const top = Math.sqrt(g.grip / Math.max(0.0001, curve));
      limit = Math.min(limit, Math.sqrt(top * top + 2 * g.brake * ahead));
    }
    const over = speed - limit - 1;
    let pedal = over <= 0 ? 1 : over > (g.coastBand ?? 0) ? 2 : 0;
    const exit = g.nitroPedal;
    if (pedal === 2 && exit && releaseKey === key && t - releaseMs <= exit.windowMs &&
        over <= exit.margin) pedal = exit.pedal;
    let mask = pedal | steer,
      tick;
    const ex = v.timeAttackTachometerExceed();
    if (t - lastPulse >= 128 && mask & 1 && Math.abs(error) < g.boost && speed < limit - 2) {
      const distanceIntoCorner = s - corners[idx].start;
      if (g.ex && ex.usable && !ex.active && distanceIntoCorner >= (g.exAfter ?? 0)) mask |= 64;
      if (v.timeAttackSpeedSlots().some(x => x >= 0)) {
        const nitroAfter = carriedNitro?.[key] ?? g.nitroAfter ?? 0;
        const wall = g.wallNitro;
        let closeToWall = false;
        if (wall && distanceIntoCorner >= nitroAfter && distanceIntoCorner < wall.after) {
          if (wall.armBefore === undefined) {
            closeToWall = wallDistance(env, wall.side) <= wall.within;
          } else {
            // Once an early stock request is held, keep it through the configured release station.
            if (distanceIntoCorner < wall.armBefore && wallDistance(env, wall.side) <= wall.within) wallHoldKey = key;
            closeToWall = wallHoldKey === key;
          }
        }
        if (distanceIntoCorner >= nitroAfter && !closeToWall) mask |= 32;
        else if (carriedNitro) heldNitroKey = key;
      }
      if (mask & 96) lastPulse = t;
    }
    if (g.wallSteer) {
      mask = wallSteering(env, g.wallSteer, wallState, key, s - corners[idx].start, t, mask);
    }
    const ground = v.wheels.grounded;
    if (prevGround && !ground) airKey = key;
    const onLanding = g.technique === 'landing' && ground && !prevGround && airKey === key;
    prevGround = ground;
    const onBend =
      g.technique !== 'grip' &&
      g.technique !== 'landing' &&
      Math.abs(near.curve) > (g.triggerCurve ?? 0.009) &&
      s >= corners[idx].apex - g.lead - 55 &&
      s <= corners[idx].apex;
    if (!drift && attempted !== key && speed > 22 && (onLanding || onBend)) {
      attempted = key;
      const dir = (onLanding ? road.sample(corners[idx].apex).curve : near.curve) > 0 ? 8 : 4;
      drift = { at: t, dir, release: g.driftRelease, start: corners[idx].start, hold: g.hold, technique: g.technique, linkHold: g.linkHold, counter: g.counter };
    }
    if (drift) {
      const age = t - drift.at,
        right = drift.dir === 8;
      const release = drift.release;
      if (release && drift.technique === 'single' && age === release.atMs && age < drift.hold) {
        const heading = road.sample(drift.start + release.station).heading;
        const velocity = v.body.linearVelocity;
        const across = velocity.x * Math.cos(heading) + velocity.z * Math.sin(heading);
        const score = release.xWeight * (p.x - release.x) + release.zWeight * (p.z - release.z) +
          release.headingWeight * (v.body.forward.x - release.forwardX) +
          release.speedWeight * (across - release.crossSpeed);
        if (score >= release.threshold) drift.hold = age;
      }
      if (age < drift.hold) mask = 1 | 16 | drift.dir;
      else if (drift.technique === 'link') {
        if (!drift.link) {
          drift.link = linkControl(() => ({
            plan: { wait: 0, hold: drift.linkHold, counter: drift.counter },
          }));
          drift.link.release({}, t);
        }
        const entry = drift.link.tick(
          right ? mask : mirror(mask),
          t,
          v,
          right ? priorMask : mirror(priorMask),
        );
        tick = right ? entry : Array.isArray(entry) ? entry.map(mirror) : mirror(entry);
        if (drift.link.result().secondPress !== undefined || age > 2400) drift = null;
      } else {
        if (drift.technique === 'drag' && age < drift.hold + 288)
          mask = (mask & ~12) | (age % 128 < 32 ? drift.dir : 0);
        if (v.runtime.driftLifecycleB50 > 0 && mask & 1) {
          tick = [mask & ~1, mask];
          drift = null;
        } else if (age > 2000) drift = null;
      }
    }
    tick ??= mask;
    priorMask = Array.isArray(tick) ? tick.at(-1) : tick;
    drive.tick(tick);
    if ((exit || carriedNitro) && drive.lastNitroReleaseMs === env.elapsed) {
      heldNitroKey = -1;
      if (exit) {
        releaseKey = key;
        releaseMs = t;
      }
    }
    const routeLap = env.world.getRouteState(v).lap;
    if (routeLap > lastLap && routeLap >= 2) lapEnds.push(env.elapsed);
    lastLap = routeLap;
  }
  const r = drive.snapshot(true);
  for (const [i, sector] of sectors.entries()) {
    const next = sectors[i + 1],
      end = next?.ms ?? env.elapsed;
    sector.duration = end - sector.ms;
    sector.contacts = (next?.collisions ?? r.result.collisions) - sector.collisions;
    sector.exitSpeed = next?.speed ?? v.displaySpeedKmh();
    sector.drifts = r.controls.driftStarts.filter(
      (e) => e.timeMs >= sector.ms && e.timeMs < end && e.outcome === 'accepted',
    ).length;
    sector.sprays = r.shortBoostActivations.filter((t) => t >= sector.ms && t < end).length;
  }
  const row = {
    offset,
    completed: r.result.completed,
    timeMs: r.result.timeMs,
    progress: r.result.progress,
    collisions: r.result.collisions,
    lapEnds,
    sectors,
    boosts: r.shortBoostActivations.length,
    driftStarts: r.controls.driftStarts.filter((d) => d.outcome === 'accepted').length,
    nitro: r.stockEvents.releases.length,
    exceed: r.controls.exceedAttempts.filter((e) => e.outcome === 'activated').length,
  };
  if (record) return { row, replay: r, keys: drive.keys, wallChecks: wallState.checks };
  return row;
}
