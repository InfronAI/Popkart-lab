import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { dataDirectory } from './user-context.mjs';
import { config, pursuit, trainEntries, testEntries } from './bend-course.mjs';
import { createKeyboardDrive } from './human-drive.mjs';
import { atomicJson } from './storage.mjs';
import { chooseFollowup } from './repeat-training.mjs';

function practiceStart(route, offset) {
  const [x, z, y] = route[193];
  return { position: { x, y, z: z + offset }, forward: { x: -1, y: 0, z: 0 } };
}
// The second downhill crest before the start/finish line, followed by a right turn.
export async function runLanding(entry, choose, record = false) {
  const drive = await createKeyboardDrive(config, {
    inputVersion: 5,
    startBoosterWindow: true,
    practiceStart: (route) => practiceStart(route, entry.offset),
  });
  return driveLanding(drive, entry, choose, record);
}

export function driveLanding(drive, entry, choose, record = false) {
  const { env } = drive,
    v = env.vehicle,
    b = v.body;
  const initialCrashes = v.runtime.resultCrashCount;
  const deadline = env.elapsed + 13500;
  const target = pursuit(env.track.route.slice(193, 216));
  let previousGround = false,
    takeoff,
    landing,
    state,
    choice,
    request,
    physicalStart,
    tap,
    crossed = false;
  const contacts = [];
  while (!env.done && env.elapsed < deadline && v.runtime.resultCrashCount === initialCrashes) {
    const t = env.elapsed,
      p = b.position,
      ground = v.wheels.grounded,
      speed = v.displaySpeedKmh();
    if (ground !== previousGround) contacts.push({ ms: t, ground, x: p.x, y: p.y, z: p.z });
    if (previousGround && !ground && p.x < 239 && p.x > 220 && !takeoff) {
      takeoff = { ms: t, x: p.x, y: p.y, z: p.z, speed };
      state = { speed, offset: p.z - env.track.route[200][1], vertical: b.linearVelocity.y };
      choice = choose(state);
    }
    if (takeoff && !landing && ground) landing = t;
    if (
      landing &&
      ground &&
      request !== undefined &&
      physicalStart === undefined &&
      !v.runtime.delayedDriftRequest &&
      (v.runtime.activeDrift || v.runtime.triggerPhase)
    )
      physicalStart = t;
    if (landing && p.z <= -390) {
      crossed = p.x >= 88 && p.x <= 122;
      break;
    }
    const plan = choice?.plan;
    if (plan && request === undefined) {
      const anchor = plan.anchor === 'air' ? takeoff.ms : landing;
      if (anchor !== undefined && t - anchor >= plan.wait) request = t;
    }
    const head = Math.atan2(b.forward.x, -b.forward.z);
    const [tx, tz] = p.x > 260 ? [p.x - 28, env.track.route[200][1] + entry.offset] : target(p, 52);
    const angle = Math.atan2(tx - p.x, p.z - tz) - head;
    const err = Math.atan2(Math.sin(angle), Math.cos(angle));
    let mask = (takeoff || speed <= entry.speed ? 1 : 0) | (err > 0.025 ? 8 : err < -0.025 ? 4 : 0);
    if (p.x < 185 && p.z > -363 && speed > 118) mask = (mask & ~1) | 2;
    const onGroundSince = Math.max(landing ?? t, request ?? t);
    if (request !== undefined && t - onGroundSince < plan.hold) mask = 25;
    let tick = mask;
    if (
      request !== undefined &&
      !(mask & 16) &&
      mask & 1 &&
      tap === undefined &&
      v.runtime.driftLifecycleB50 > 0
    ) {
      tick = [mask & ~1, mask];
      tap = t;
    }
    previousGround = ground;
    drive.tick(tick);
  }
  const replay = drive.snapshot(true);
  const start = replay.controls.driftStarts.find((e) => e.timeMs === request);
  const short = tap !== undefined && replay.shortBoostActivations.includes(tap);
  const exit = !!landing && crossed && v.runtime.resultCrashCount === initialCrashes;
  return {
    exit,
    ms: takeoff ? env.elapsed - takeoff.ms : null,
    collisions: v.runtime.resultCrashCount - initialCrashes,
    takeoff,
    landing,
    state,
    request,
    physicalStart,
    outcome: start?.outcome,
    short,
    tap: short ? tap : undefined,
    kmh: v.displaySpeedKmh(),
    landingDrift: exit && physicalStart !== undefined && physicalStart - landing <= 96,
    ...(record && { replay, contacts }),
  };
}
const plans = [
  null,
  ...[
    ['air', 32],
    ['air', 96],
    ['ground', 0],
    ['ground', 48],
    ['ground', 96],
  ].flatMap(([anchor, wait]) => [96, 128, 160, 192, 224].map((hold) => ({ anchor, wait, hold }))),
];
export async function trainLanding(id, onProgress = () => {}) {
  const out = path.join(dataDirectory(), 'bend-training', id);
  const model = {
    format: 'kart-landing-knn-v1',
    plans,
    neighbors: 3,
    scales: { speed: 25, offset: 4, vertical: 2 },
    samples: [],
  };
  const rows = [];
  const progress = (index) =>
    onProgress({ mode: 'landing', iteration: index, total: trainEntries.length + testEntries.length });
  for (const [i, entry] of trainEntries.entries()) {
    const scores = [];
    let baseline;
    for (const plan of plans) {
      const r = await runLanding(entry, () => ({ plan }));
      if (!baseline) {
        if (!r.exit) throw Error('Landing Specific Normal Steering Comparison Did Not Reach Exit');
        baseline = r;
      }
      if (JSON.stringify(baseline.takeoff) !== JSON.stringify(r.takeoff)) throw Error('Inconsistent Slope Top Entrance');
      scores.push(r.exit ? (baseline.ms - r.ms) / 1000 : -10);
    }
    model.samples.push({ entry, state: baseline.state, scores: { pace: scores } });
    progress(i + 1);
  }
  for (const [j, entry] of testEntries.entries()) {
    const row = { entry };
    const central = entry.speed === 185 && entry.offset === 0;
    const policy = (s) => {
      const pick = chooseFollowup(model, s, 'pace');
      return { ...pick, plan: plans[pick.action] };
    };
    // The two timing controls use the same post-contact hold as the frozen model.
    // For a no-drift model choice use the predeclared 160 ms control duration.
    for (const mode of ['learned', 'normal', 'air', 'ground']) {
      let picked;
      const r = await runLanding(
        entry,
        (state) => {
          if (mode === 'learned') picked = policy(state);
          else if (mode === 'normal') picked = { plan: null };
          else
            picked = {
              plan: { anchor: mode, wait: mode === 'air' ? 32 : 0, hold: row.learned.plan?.hold ?? 160 },
            };
          return picked;
        },
        central,
      );
      const { replay, contacts, ...metrics } = r;
      if (!picked) throw Error('Practice Failed to Leave Ground at Target Slope Top');
      row[mode] = { ...metrics, ...picked };
      if (JSON.stringify(row.learned.takeoff) !== JSON.stringify(r.takeoff))
        throw Error('Inconsistent Grounded State Evaluation Left');
      if (central) {
        replay.controls.source = 'bend-skill-policy';
        replay.controls.skillEntry = entry;
        replay.controls.skillSection = 'landing';
        replay.controls.landingEvents = {
          takeoff: r.takeoff.ms,
          request: r.request,
          landing: r.landing,
          physicalStart: r.physicalStart,
          boost: r.tap,
        };
        replay.controls.skillDecisions = [{ phase: 3, ms: r.takeoff.ms, mode, state: r.state, ...picked }];
        atomicJson(path.join(out, 'landing-' + mode + '.json'), replay);
      }
    }
    rows.push(row);
    progress(trainEntries.length + j + 1);
  }
  const report = {
    id,
    kind: 'landing',
    version: 1,
    track: config.trackId,
    vehicle: config.vehicleId,
    model,
    rows,
    completedAt: new Date().toISOString(),
  };
  atomicJson(path.join(out, 'report.json'), report);
  return report;
}
if (parentPort && workerData?.kind === 'landing')
  await trainLanding(workerData.id, (p) => parentPort.postMessage(p));
