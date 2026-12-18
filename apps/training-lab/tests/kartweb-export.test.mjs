import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  KARTWEB_TRAJECTORY_FORMAT,
  DRIVING_ACTION,
  auditKartwebCompatibility,
  buildKartwebTrajectory,
  buildExportFilename,
} from '../src/kartweb-export.mjs';
import { exportSimulationKsv, decodeReplayFile } from '../src/replays.mjs';
import { controlDocument } from '../public/controls.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const WR1636_REPLAY = path.join(ROOT, 'results/wr-1636/neural-wr1636/center-rollout.replay.json');

test('auditKartwebCompatibility distinguishes stock-ready vs non-standard physics and incomplete runs', () => {
  const readyReplay = {
    signature: { trackId: 'village_R01', vehicleId: 1636, laps: 2, frameMs: 16, tickMs: 8 },
    result: { completed: true, timeMs: 91296 },
    poses: [[0, 0, 0, 0, 1, 0, 0, 0, 0], [16, 1, 0, 0, 1, 0, 0, 0, 0]],
    controls: {
      format: 'kart-ai-controls-v1',
      complete: true,
      startOffset: 0,
      tickMs: 8,
      totalTicks: 2,
      dualBoostAuto: false,
      edgeTicks: [{ tick: 0, timeMs: 0, edges: [{ action: DRIVING_ACTION.Forward, down: true }] }],
      samples: [[0, 91296, 1]],
    },
    physicsProfile: 'stock-1636',
    physicsPatch: {},
  };
  const a1 = auditKartwebCompatibility(readyReplay);
  assert.equal(a1.level, 'ready');
  assert.equal(a1.eligible, true);
  assert.equal(a1.hasLosslessEdges, true);
  assert.equal(a1.canExportKsv, true);
  assert.equal(a1.canExportTrajectory, true);

  const petReplay = { ...readyReplay, physicsProfile: 'pet800', physicsPatch: { boosterAccel: 4755.56 } };
  const a2 = auditKartwebCompatibility(petReplay);
  assert.equal(a2.level, 'warn');
  assert.equal(a2.eligible, false);
  assert.ok(a2.warnings.some(w => w.includes('pet800')));

  const offsetReplay = { ...readyReplay, controls: { ...readyReplay.controls, startOffset: 0.75 } };
  const a3 = auditKartwebCompatibility(offsetReplay);
  assert.equal(a3.eligible, false);
  assert.ok(a3.warnings.some(w => w.includes('0.75')));

  const autoDualReplay = { ...readyReplay, controls: { ...readyReplay.controls, dualBoostAuto: true } };
  const aDual = auditKartwebCompatibility(autoDualReplay);
  assert.equal(aDual.eligible, false);
  assert.ok(aDual.warnings.some(w => w.includes('Automatic double boost')));

  const resetReplay = { ...readyReplay, result: { ...readyReplay.result, autoResets: 1 } };
  const aReset = auditKartwebCompatibility(resetReplay);
  assert.equal(aReset.eligible, false);
  assert.ok(aReset.warnings.some(w => w.includes('automatic reset')));

  const airWallReplay = { ...readyReplay, controls: { ...readyReplay.controls, airWall: true } };
  const aAir = auditKartwebCompatibility(airWallReplay);
  assert.equal(aAir.eligible, false);
  assert.ok(aAir.warnings.some(w => w.includes('air wall')));

  const ksvOnlyReplay = {
    signature: { trackId: 'village_R01', vehicleId: 1636, laps: 2 },
    result: { completed: true, timeMs: 91296 },
    poses: [[0, 0, 0, 0, 1, 0, 0, 0, 0], [100, 1, 0, 0, 1, 0, 0, 0, 0]],
    controls: { source: 'ksv' },
  };
  const a4 = auditKartwebCompatibility(ksvOnlyReplay);
  assert.equal(a4.canExportKsv, true);
  assert.equal(a4.canExportTrajectory, false);
});

test('buildKartwebTrajectory converts 16ms samples fallback (PPO kart-12-v1) into valid edge stream', () => {
  const sampleReplay = {
    signature: { trackId: 'village_R01', vehicleId: 373, laps: 2, frameMs: 16, action: 'kart-12-v1' },
    result: { completed: true, timeMs: 64, collisions: 0 },
    frames: [[0, 0, 0, 0, 0, 0, 1, 0, 0, 0], [64, 1, 0, 0, 180, 5, 1, 0, 0, 1]],
    controls: {
      format: 'kart-ai-controls-v1',
      source: 'simulator-decisions',
      complete: true,
      startOffset: 0,
      definitions: [
        { id: 0, name: 'Throttle', forward: 1, reverse: 0, steer: 0, drift: false, boost: false },
        { id: 1, name: 'Throttle + Right', forward: 1, reverse: 0, steer: -1, drift: false, boost: false },
        { id: 2, name: 'Throttle + Left', forward: 1, reverse: 0, steer: 1, drift: false, boost: false },
        { id: 3, name: 'Right drift', forward: 1, reverse: 0, steer: -1, drift: true, boost: false },
        { id: 4, name: 'Left drift', forward: 1, reverse: 0, steer: 1, drift: true, boost: false },
        { id: 5, name: 'Nitro', forward: 1, reverse: 0, steer: 0, drift: false, boost: true },
      ],
      samples: [[0, 16, 0], [16, 32, 1], [32, 48, 3], [48, 64, 5]],
      commands: [],
    },
  };
  const doc = buildKartwebTrajectory(sampleReplay);
  assert.equal(doc.format, KARTWEB_TRAJECTORY_FORMAT);
  assert.equal(doc.timing.tickMs, 16);
  assert.equal(doc.timing.totalTicks, 4);
  assert.equal(doc.race.kart.itemId, 373);
  assert.equal(doc.race.kart.name, 'Sharp Peak');
  assert.deepEqual(doc.ticks[0].edges, [{ action: DRIVING_ACTION.Forward, down: true }]);
  assert.deepEqual(doc.ticks[1].edges, [{ action: DRIVING_ACTION.SteerRight, down: true }]);
  assert.deepEqual(doc.ticks[2].edges, [{ action: DRIVING_ACTION.Drift, down: true }]);
  assert.deepEqual(doc.ticks[3].edges, [
    { action: DRIVING_ACTION.SteerRight, down: false },
    { action: DRIVING_ACTION.Drift, down: false },
    { action: DRIVING_ACTION.UseItemOrBooster, down: true },
    { action: DRIVING_ACTION.UseItemOrBooster, down: false },
  ]);
});

test('1636 neural-wr1636 replay exports lossless kartweb trajectory, v12 KSV, and clean actions', { skip: !fs.existsSync(WR1636_REPLAY) }, async () => {
  const replay = JSON.parse(fs.readFileSync(WR1636_REPLAY, 'utf8'));

  // 1. controlDocument succeeds without timeline errors
  const actionsDoc = controlDocument(replay);
  assert.equal(actionsDoc.durationMs, 91296);
  assert.ok(actionsDoc.operations.length > 500);

  // 2. kartweb compatibility audit is ready
  const audit = auditKartwebCompatibility(replay);
  assert.equal(audit.level, 'ready');
  assert.equal(audit.eligible, true);
  assert.equal(audit.hasLosslessEdges, true);

  // 3. filename builder produces clean kartweb-friendly name
  assert.match(buildExportFilename(replay, '.ksv'), /^village_R01_kart1636_1m31s296_.*\.ksv$/);
  assert.match(buildExportFilename(replay, '.trajectory.json'), /^village_R01_kart1636_1m31s296_.*\.trajectory\.json$/);

  // 4. v12 KSV export round-trips cleanly through KartSim decodeReplayFile
  const ksv = exportSimulationKsv(replay);
  const decoded = decodeReplayFile(ksv);
  assert.equal(decoded.recording.headerVersion, 12);
  assert.equal(decoded.zCeiling, 1500);
  assert.equal(decoded.recording.trackName, 'village_R01');
  assert.equal(decoded.recording.bestTimeMs, 91296);
  assert.equal(decoded.recording.players[0].equipment.kart, 1636);

  // 5. kart-ai-live-trajectory-v1 round-trips through KartSim with 0.000000m error
  const traj = buildKartwebTrajectory(replay);
  assert.equal(traj.format, KARTWEB_TRAJECTORY_FORMAT);
  assert.equal(traj.timing.tickMs, 8);
  assert.equal(traj.timing.durationMs, 91296);
  assert.equal(traj.conversion.dualBoostAuto, false);
  assert.equal(traj.conversion.kartwebEligible, true);

  const { replayWr1636EdgeTicks } = await import(path.join(ROOT, 'experiments/highway/core/wr1636-runtime.mjs'));
  const session = await replayWr1636EdgeTicks(traj.ticks, { startOffset: 0, recordReplay: true, stopOnFinish: true });
  assert.equal(session.vehicle.dualBoostAuto, false);
  const sum = session.summary();
  assert.equal(sum.finishMs, 91296);
  assert.equal(sum.hardCrashes, 0);
  assert.equal(sum.autoResets, 0);
  const reReplay = session.buildWebReplayJson();
  let maxErr = 0;
  for (let i = 0; i < Math.min(replay.poses.length, reReplay.poses.length); i++) {
    const a = replay.poses[i], b = reReplay.poses[i];
    maxErr = Math.max(maxErr, Math.hypot(a[1] - b[1], a[2] - b[2], a[3] - b[3]));
  }
  assert.equal(maxErr, 0);
});
