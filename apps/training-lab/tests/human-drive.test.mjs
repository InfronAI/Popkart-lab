import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const temp = mkdtempSync(path.join(tmpdir(), 'kart-human-test-'));
process.env.KART_AI_DATA = temp;
const { validateConfig } = await import('../src/config.mjs');
const { createHumanDrives, createKeyboardDrive } = await import('../src/human-drive.mjs');
const { decodeReplayFile, replayDir } = await import('../src/replays.mjs');
const { withUser } = await import('../src/user-context.mjs');
const { ReferencePath } = await import('../src/reference.mjs');
const { driveCueTimes, nitroFeedbackAt, humanDriveReview } = await import('../public/telemetry-scene.js');

test('Original keys light up then nitro is consumed; if nitro is not consumed, retain observation results, rewind to re-examine.', () => {
  const run = { frames: [0, 33, 67, 100, 133, 167, 200].map(t => [t]),
    videoCues: { nitro: [[67, 168]] }, controls: { source: 'video-hud',
      samples: [[0, 33, 0], [33, 67, 32], [67, 100, 0], [100, 200, 32]] } };
  assert.deepEqual([32, 33, 67, 100, 133, 167, 916, 917, 33].map(t => nitroFeedbackAt(run, t)),
    ['', 'Original Ctrl lights up.', 'Original nitro consumed.', 'Original Ctrl lights up.', 'Original Ctrl lights up.',
      'Original Ctrl lights up · Nitro not consumed.', 'Original Ctrl lights up · Nitro not consumed.', '', 'Original Ctrl lights up.']);
  const legacy = { stockEvents: { releases: [32] }, controls: { commands: [0, 16].map(timeMs => ({ timeMs, kind: 'use-item-or-booster' })) } };
  assert.equal(nitroFeedbackAt(legacy, 16), 'Ctrl pressed · Nitro not consumed this step.');
  assert.equal(nitroFeedbackAt(legacy, 32), 'Nitro used.');
  assert.equal(nitroFeedbackAt({ stockEvents: { uses: [[32, 2, 1]] } }, 32), 'Nitro used · 2 → 1 can.');
  const earned = { stockEvents: { gains: [16, 64], uses: [[64, 1, 0], [96, 1, 0]] },
    nitroInventory: [[0, 0, 99], [16, 1, 0], [64, 1, 0], [96, 0, 0]] };
  assert.deepEqual([15, 16, 64, 96, 846, 63].map(t => nitroFeedbackAt(earned, t)),
    ['', 'Nitro stored · 1 can in stock.', 'Nitro used · 1 → 0 cans, Nitro stored · 1 can in stock.',
      'Nitro used · 1 → 0 cans.', '', 'Nitro stored · 1 can in stock.']);
});

test('Demonstration positioning retains nitro consumption and storage from the same step, and restores events from valid stock changes in old replays.', () => {
  const run = { poses: [0, 128, 128, 0, 128].map((flag, i) => [i * 16, 0, 0, 0, 1, 0, 0, 0, flag]),
    controls: { samples: [[0, 64, 33]] }, nitroInventory: [[0, 1, 99], [32, 1, 0], [48, 2, 0], [64, 1, 0]] };
  assert.deepEqual(driveCueTimes({ ...run, stockEvents: { gains: [32, 48], releases: [32, 64] } }),
    { drifts: [16, 64], stockGains: [32, 48], nitro: [32, 64] });
  assert.deepEqual(driveCueTimes(run), { drifts: [16, 64], stockGains: [48], nitro: [64] });
  assert.deepEqual(driveCueTimes({ controls: run.controls, frames: [[0, 0], [64, 1], [128, 0]],
    columns: ['timeMs', 'nitroStock'] }), { drifts: [], stockGains: [64], nitro: [128] });
});

test('Trial replay distinguishes input steps from physics frames, while retaining empty cans, storage, and cooldown requests.', () => {
  const run={controls:{source:'human-keyboard',driftStarts:[{timeMs:16,outcome:'cooldown',direction:1,cooldownMs:120}],
    exceedAttempts:[{timeMs:32,outcome:'low-gauge',chargePct:3}]},
    stockEvents:{uses:[[16,0,0],[64,2,1]],gains:[64]},nitroInventory:[[64,2,0]],
    result:{timeMs:96},poses:[[0,0,0,0,1,0,0,0,0],[48,0,0,0,1,0,0,0,128],[80,0,0,0,1,0,0,0,0]]};
  const events=humanDriveReview(run);
  assert.deepEqual(events.map(e=>e.time),[16,16,32,48,64]);
  assert.deepEqual(events.filter(e=>e.type==='nitro').map(e=>[e.inputTime,e.label]),
    [[0,'Empty can · Drift can charge nitro.'],[48,'Nitro used · 2 → 1 can, Nitro stored · 2 cans in stock.']]);
  assert.match(events[0].label,/Left drift.*120 ms/);
  assert.deepEqual(events.filter(e=>e.type==='ex').map(e=>e.inputTime),[32]);
  assert.deepEqual(humanDriveReview({controls:{source:'video-hud'}}),[]);
});

test('Start window judged by throttle edge, no nitro consumed; resume driving uses initial rules.', async () => {
  const resources = { tracks: [{ id: 'village_R01', available: true }] };
  for (const [waitTicks, enabled, expectBoost] of [[6, true, true], [7, true, false], [0, false, false]]) {
    const service = createHumanDrives(resources);
    const config = { trackId: 'village_R01', vehicleId: 1587, laps: 2, startBoosterWindow: enabled };
    const { meta } = await service('POST', '/api/drives', config);
    const route = '/api/drives/' + meta.id;
    const { run } = await service('POST', route + '/input', { from: 0, keys: [...Array(waitTicks).fill(0), 1, 1] });
    assert.equal(run.boosterStates.some(row => row[1] === 1), expectBoost);
    assert.equal(run.nitroInventory.at(-1)[1], 0);
    const restored = await createHumanDrives(resources)('GET', route);
    assert.deepEqual(restored.run.boosterStates, run.boosterStates);
    assert.deepEqual(restored.run.poses, run.poses);
  }
});

test('New trial feeds Shadow Xun transformation state to the next physics step; trajectory is consistent after log restoration.', async () => {
  const resources = { tracks: [{ id: 'village_R01', available: true }] };
  const service = createHumanDrives(resources);
  const config = { trackId: 'village_R01', vehicleId: 1587, startBoosterWindow: true };
  const { meta } = await service('POST', '/api/drives', config);
  const route = '/api/drives/' + meta.id;
  const old = await createKeyboardDrive(meta.config, { startBoosterWindow: true, inputVersion: 3 });
  let run;
  for (let from = 0; from < 96; from += 32) {
    const keys = Array(32).fill(1);
    keys.forEach(k => old.tick(k));
    ({ run } = await service('POST', route + '/input', { from, keys }));
  }
  assert.equal(run.signature.action, 'human-keymask-v5');
  const profile = run.signature.vehiclePhysics;
  assert.equal(profile.dimensions.rawHalfWidth, Math.fround(0.720975));
  assert.equal(profile.dimensions.rawHalfLength, Math.fround(0.969122));
  assert.equal(profile.visual.wheelPosition, Math.fround(0.8));
  const legacy = await createKeyboardDrive(meta.config, { startBoosterWindow: true, inputVersion: 4 });
  assert.equal(legacy.env.vehicle.collisionShape.rawHalfWidth, 0.9);
  assert.equal(legacy.env.vehicle.collisionShape.rawHalfLength, 1.5);
  assert.equal(legacy.snapshot(true).signature.action, 'human-keymask-v4');
  assert.deepEqual(run.transformSlots.map(row => row[1]), [0, 1, 2]);
  assert.equal(old.env.vehicle.runtime.animationSlot, 0);
  assert.ok(run.frames.at(-1)[4] > old.snapshot(true).frames.at(-1)[4]);
  const restored = await createHumanDrives(resources)('GET', route);
  assert.deepEqual(restored.run.transformSlots, run.transformSlots);
  assert.deepEqual(restored.run.poses, run.poses);
});

test('Re-pressing Shift during drift cooldown retains direction and remaining time.', async () => {
  const drive = await createKeyboardDrive(validateConfig({ trackId: 'village_R01', vehicleId: 1587, laps: 2 }));
  for (let i = 0; i < 145; i++) drive.tick(1);
  drive.tick(21); // Left + Shift.
  drive.tick(1);
  const t = drive.env.elapsed, ms = drive.env.vehicle.runtime.driftDecay * 1000;
  assert.ok(ms > 0);
  drive.tick(25); // Right + Shift, before the cooldown expires.
  const full = drive.snapshot(true).controls.driftStarts;
  assert.deepEqual(full, [{ timeMs: t - 32, direction: 1, outcome: 'accepted' },
    { timeMs: t, direction: -1, outcome: 'cooldown', cooldownMs: ms }]);
  assert.deepEqual(drive.snapshot(false).controls.driftStarts, full);
  assert.equal(drive.env.vehicle.runtime.activeDrift, false);
});

test('Mini-boost window allows releasing and re-pressing throttle; holding will expire naturally.', async () => {
  const config = validateConfig({ trackId: 'village_R01', vehicleId: 1587, laps: 2 });
  for (const tap of [false, true]) {
    const drive = await createKeyboardDrive(config);
    for (let i = 0; i < 145; i++) drive.tick(1);
    for (let i = 0; i < 11; i++) drive.tick(21);
    for (let i = 0; i < 200 && drive.env.vehicle.runtime.driftLifecycleB50 <= 0; i++) drive.tick(1);
    assert.ok(drive.env.vehicle.runtime.driftLifecycleB50 > 0);
    const open = drive.env.elapsed;
    assert.deepEqual(drive.snapshot(false).shortBoostWindow, [[open, true]]);
    drive.tick(tap ? [0, 1] : 1);
    for (let i = 0; i < 40; i++) drive.tick(1);
    const run = drive.snapshot(true);
    const [[start, opened], [end, closed]] = run.shortBoostWindow;
    assert.deepEqual([start, opened, closed], [open, true, false]);
    if (tap) assert.equal(end, open + 16);
    else assert.ok(end - open >= 480);
    assert.equal(run.boosterStates.some(([t, state]) => t === open + 16 && state === 2), tap);
    assert.deepEqual(run.stockEvents.releases, []);
  }
});

test('Same physics step retains left/right key order; holding Shift only initiates drift once.', async () => {
  const resources = { tracks: [{ id: 'village_R01', available: true }] };
  const service = createHumanDrives(resources);
  const { meta } = await service('POST', '/api/drives', { trackId: 'village_R01', vehicleId: 1587, laps: 1 });
  const route = '/api/drives/' + meta.id;
  // Right then left with Shift held, release left, release Shift, tap Ctrl between ticks.
  const keys = [[16, 24, 28], 28, 24, 8, [40, 8]];
  const first = await service('POST', route + '/input', { from: 0, keys });
  assert.equal(first.ticks, 5);
  assert.deepEqual(first.run.stockEvents.uses, [[80, 0, 0]]);
  assert.equal(nitroFeedbackAt(first.run, 79), '');
  assert.equal(nitroFeedbackAt(first.run, 80), 'Empty can · Drift can charge nitro.');
  assert.deepEqual(first.run.controls.steering, [[0, -1], [32, 1]]);
  const resumed = createHumanDrives(resources);
  const retry = await resumed('POST', route + '/input', { from: 0, keys });
  assert.deepEqual(retry.run.poses, first.run.poses);
  assert.deepEqual(retry.run.stockEvents.uses, first.run.stockEvents.uses);
  await assert.rejects(resumed('POST', route + '/input', { from: 0, keys: [[16, 20, 28]] }), { status: 409 });
  await resumed('POST', route + '/finish', {});
  assert.deepEqual((await resumed('GET', route)).run.stockEvents.uses, [[80, 0, 0]]);
  const trace = await resumed('GET', route + '/keys');
  assert.deepEqual(trace.orderedMasks, [[0, 16, 24, 28], [64, 40, 8]]);
  assert.deepEqual(trace.commands.filter(c => c.kind === 'drift-start'), [{ timeMs: 0, kind: 'drift-start', direction: -1 }]);
  assert.equal(trace.commands.filter(c => c.kind === 'use-item-or-booster').length, 1);
});

test('EX short press activates by car threshold, retains same acceleration segment when restoring input log and KSV.', async () => {
  const resources = { tracks: [{ id: 'village_R01', available: true }] };
  const service = createHumanDrives(resources);
  const { meta } = await service('POST', '/api/drives', { trackId: 'village_R01', vehicleId: 1587 });
  const route = '/api/drives/' + meta.id;
  const send = (from, keys) => service('POST', route + '/input', { from, keys });
  let progress = await send(0, [[65, 1]]);
  assert.equal(progress.run.controls.exceedAttempts[0].outcome, 'low-gauge');
  assert.equal(progress.run.controls.exceedThresholdPct, 20);
  while (!progress.run.exceedGauge.at(-1)[2] && progress.ticks < 500)
    progress = await send(progress.ticks, Array(16).fill(1));
  assert.equal(progress.run.exceedGauge.at(-1)[2], true);
  const from = progress.ticks, keys = [[65, 1], 65, 65, 65];
  await send(from, keys);
  const resumed = createHumanDrives(resources);
  const retry = await resumed('POST', route + '/input', { from, keys });
  assert.deepEqual(retry.run.controls.exceedAttempts.map(a => a.outcome), ['low-gauge', 'activated', 'already-active']);
  assert.equal(retry.run.boosterStates.at(-1)[4], 1);
  await resumed('POST', route + '/input', { from: retry.ticks, keys: Array(32).fill(1) });
  const saved = await resumed('POST', route + '/finish', {});
  const { run } = await resumed('GET', route);
  assert.equal(run.boosterStates.at(-1)[4], 0);
  assert.equal(run.controls.commands.filter(c => c.kind === 'instant-acceleration').length, 3);
  assert.deepEqual(run.controls.orderedMasks, [[0, 65, 1], [from * 16, 65, 1]]);
  assert.equal(run.controls.definitions[65].exceed, true);
  assert.deepEqual(run.stockEvents.uses, []);
  const { referenceExceed, exceedCueAt } = await import('../src/exceed-reference.mjs');
  const dataset = JSON.parse(readFileSync(path.join(replayDir(saved.meta.referenceId), 'dataset.json')));
  const cues = referenceExceed(dataset, dataset.players[0]);
  const time = from * 16 + 7000, ratio = retry.run.controls.exceedAttempts[1].chargePct / 100;
  assert.equal(cues.source, 'human-input');
  assert.deepEqual(cues.cues, [[time, ratio]]);
  const sample = { length: 900, exceed: cues, current: { index: 0, distance: 8, deviation: 0 },
    points: [{ time: time - 50, distance: 7 }, { time: time + 50, distance: 9 }] };
  assert.deepEqual(exceedCueAt(sample), [time, ratio]);
  sample.current.deviation = 9;
  assert.equal(exceedCueAt(sample), null);
  const ghost = referenceExceed(dataset, { ...dataset.players[0], name: 'KSV only.' });
  assert.equal(ghost.source, 'ksv-status');
  assert.equal(ghost.cues.length, 1);
  assert.equal(ghost.cues[0][1], -1);
  const bytes = readFileSync(path.join(replayDir(saved.meta.referenceId), 'original.ksv'));
  assert.ok(decodeReplayFile(bytes).recording.records[0].stamps.some(s => s.status & 32768));
});

test('Existing six-key trial continues using original action definitions and input ranges.', async () => {
  const resources = { tracks: [{ id: 'village_R01', available: true }] };
  const service = createHumanDrives(resources);
  const { meta } = await service('POST', '/api/drives', { trackId: 'village_R01', vehicleId: 373 });
  const route = '/api/drives/' + meta.id;
  const dir = path.join(temp, 'demos', meta.id);
  for (const version of [1, 2]) {
    writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ ...meta, inputVersion: version }));
    const legacy = createHumanDrives(resources);
    await assert.rejects(legacy('POST', route + '/input', { from: 0, keys: [64] }), { status: 400 });
    const { run } = await legacy('POST', route + '/input', { from: 0, keys: [1] });
    assert.equal(run.controls.definitions.length, 64);
    assert.equal(run.signature.action, 'human-keymask-v' + version);
  }
});

test('human inputs survive retries and restart, produce drift charge and generate a learnable KSV', async t => {
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const resources = { tracks: [{ id: 'village_R01', available: true }] };
  let service = createHumanDrives(resources);
  const config = { trackId: 'village_R01', vehicleId: 373, laps: 2 };
  const start = await service('POST', '/api/drives', config);
  const route = '/api/drives/' + start.meta.id;
  const send = (from, keys) => service('POST', route + '/input', { from, keys });
  const throttle = Array(32).fill(1);
  const [a, b] = await Promise.all([send(0, throttle), send(0, throttle)]);
  assert.equal(a.ticks, 32); assert.deepEqual(b.run.poses, a.run.poses);
  await assert.rejects(send(31, [32]), { status: 409 });
  await assert.rejects(send(33, [1]), { status: 409 });
  for (let i = 1; i < 10; i++) await send(i * 32, throttle);
  const drift = await send(320, Array(32).fill(21));
  assert.ok(drift.run.frames.at(-1)[7] > 0);
  service = createHumanDrives(resources);
  const restored = await service('GET', route);
  assert.deepEqual(restored.run.poses, drift.run.poses);
  await send(352, [33, 33, 33, 0]);
  const saved = await service('POST', route + '/finish', {});
  assert.ok(saved.meta.referenceId);
  assert.deepEqual(await service('POST', route + '/finish', {}), saved);
  const full = await service('GET', route), trace = await service('GET', route + '/keys');
  assert.equal(full.run.result.timeMs, 356 * 16);
  assert.equal(full.run.result.reason, 'manual'); assert.equal(full.run.result.completed, false);
  assert.equal(trace.source, 'human-keyboard');
  assert.equal(trace.commands.filter(c => c.kind === 'use-item-or-booster').length, 1);
  assert.deepEqual(trace.samples.at(-2), [352 * 16, 355 * 16, 33]);
  const bytes = readFileSync(path.join(replayDir(saved.meta.referenceId), 'original.ksv'));
  assert.equal(decodeReplayFile(bytes).recording.players[0].playerName, 'Human demo');
  const f = full.run.frames[0];
  const reference = new ReferencePath({ ...config, referenceId: saved.meta.referenceId, referencePlayer: 0 },
    { x: f[1], z: f[2], y: f[3] });
  assert.ok(reference.length > 100);
  await withUser('different-account', async () => {
    assert.deepEqual(await service('GET', '/api/drives'), []);
    await assert.rejects(service('GET', route), { code: 'ENOENT' });
  });
});
