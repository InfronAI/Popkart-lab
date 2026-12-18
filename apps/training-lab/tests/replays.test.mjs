import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = mkdtempSync(path.join(os.tmpdir(), 'kart-replay-test-'));
process.env.KART_AI_DATA = dir;
const { DEFAULT_CONFIG, KARTSIM } = await import('../src/config.mjs');
const { KartEnvironment, guideAction } = await import('../src/simulator.mjs');
const { createRecordedEnvironment } = await import('../src/recording.mjs');
const { referenceAt, matchedVideoFrame, matchedReleases, modelInputMask } = await import('../public/reference-map.js');
const { Policy } = await import('../src/policy.mjs');
const { importReplay, getReplay, repackReplay, decodeReplayFile, exportSimulationKsv, decodeDataset } = await import('../src/replays.mjs');
const { startReplaySession } = await import(pathToFileURL(path.join(KARTSIM, 'client/src/timeattack/replay-session.ts')).href);
const { ReplayConsole } = await import(pathToFileURL(path.join(KARTSIM, 'client/src/ui/replay-console.ts')).href);

test('Import player using selected driver’s pose and time, remove duplicate sentinels, and maintain quaternion interpolation continuity', async () => {
  const { trajectoryRun } = await import('../ui/replay/ksv-trajectory.js');
  const { vehicleAt } = await import('../public/telemetry-scene.js');
  const { keyMaskAt } = await import('../public/controls.js');
  const player = {kart:373,frames:[[0,0,0,0,0,0,0,0,0],[0,10,20,30,1,0,0,0,0],[100,11,22,33,-1,0,0,0,128]]};
  const run = trajectoryRun({trackId:'forest_R02'}, player);
  assert.equal(run.poses.length,2);
  assert.deepEqual(run.signature,{trackId:'forest_R02',vehicleId:373});
  const mid=vehicleAt(run,50);
  assert.deepEqual([mid.x,mid.y,mid.z],[10.5,31.5,21]);
  assert.equal(Math.hypot(...mid.attitude),1);
  assert.equal(vehicleAt(run,100).drifting,true);
  assert.equal(keyMaskAt(run,50),null);
  assert.equal(run.result.timeMs,100);
  const late=trajectoryRun({trackId:'village_R01'},{kart:1,frames:[[800,4,5,6,0,0,0,0,0]]});
  assert.deepEqual(late.poses.map(p=>p[0]),[0,800]);
  assert.ok(vehicleAt(late,0).attitude.every(Number.isFinite));
});

test('Actual physics trajectory encapsulates native KSV, coordinates/orientation/countdown consistent with web player', async t => {
  const env = await KartEnvironment.create({ ...DEFAULT_CONFIG, maxEpisodeSeconds: 10 });
  let obs = env.reset();
  while (!env.done) obs = env.step(guideAction(obs)).observation;
  const bytes = exportSimulationKsv(env.replay());
  const { recording } = decodeReplayFile(bytes), stamps = recording.records[0].stamps;
  assert.equal(recording.isOfficial, false); assert.equal(recording.bestTimeMs, 0, 'Do not claim best time if not finished');
  assert.equal(recording.trackName, DEFAULT_CONFIG.trackId);
  assert.ok(stamps.at(-1).time * 100 >= env.elapsed + 7000);
  assert.deepEqual(stamps[0], { ...stamps[70], time: 0 }, 'Maintain original start position before race start');
  const dataset = decodeDataset(bytes), last = dataset.players[0].frames.at(-1), actual = env.poses.at(-1);
  for (let i = 1; i <= 3; i++) assert.ok(Math.abs(last[i] - actual[i]) < 0.11, `coordinate ${i}`);
  for (let i = 4; i <= 7; i++) assert.ok(Math.abs(last[i] - actual[i]) < 0.001, `quaternion ${i}`);
  let prepared;
  const host = { root: {}, shell: { current: 'Ready' }, getSelection: () => ({ trackId: 'ice_R01' }),
    getReadyOptions: () => ({ speed: 7 }), setSelection() {}, setReadyOptions() {}, getInterfaceAudio() {},
    getLibrary: () => ({ timeAttackGarageCatalog: async () => ({ karts: [{ itemId: 373, path: 'kart' }], characters: [{ itemId: 1, path: 'rider' }] }) }) };
  t.mock.method(ReplayConsole, 'open', async () => ({ dispose() {} }));
  await startReplaySession({ host, disposed: false,
    async startRaceFromReady(selection) { prepared = selection.story; host.shell.current = 'Race'; } },
  { ksv: bytes, riderName: 'AI Test', kartName: '373', recordMs: 0,
    trackId: DEFAULT_CONFIG.trackId, trackPath: 'track', trackTitle: 'Village Highway', speed: 7, booster: 0, onReturn() {} });
  assert.equal(prepared.ghosts.length, 1);
  assert.equal(prepared.observe.clock.durationMs, stamps.at(-1).time * 100);
  assert.equal(prepared.ghosts[0].equipment.kart, 373);

  const meta = importReplay(bytes, 'test.ksv');
  assert.equal(meta.hasRawActions, false); assert.equal(meta.players[0].frames, undefined);
  assert.deepEqual(decodeReplayFile(repackReplay(meta.id)).recording, recording, 'Encapsulate to maintain original pose and equipment');
  const reference = await createRecordedEnvironment({ ...DEFAULT_CONFIG, maxEpisodeSeconds: 10,
    referenceId: meta.id, referencePlayer: 0, epochs: 1 });
  assert.ok(reference.signature.referenceHash.startsWith(meta.id));
  const policy = new Policy(reference.config), before = (await policy.serialize()).weights, roll = [];
  obs = reference.reset();
  for (let i = 0; i < 64; i++) {
    const decision = policy.predict(obs), step = reference.step(decision.action);
    roll.push({ ...decision, ...step, observation: obs }); obs = step.observation;
  }
  assert.ok(reference.result().referenceSamples > 0);
  const full = reference.replay(), live = reference.replay(false);
  const match = referenceAt(full, reference.elapsed);
  assert.equal(match.deviation, reference.reference.current.deviation);
  assert.equal(match.referenceSpeed, reference.reference.current.speed * 3.6);
  assert.equal(match.actualSpeed, Math.hypot(reference.vehicle.body.linearVelocity.x, reference.vehicle.body.linearVelocity.z) * 3.6);
  assert.equal(full.referenceComparison.samples.length, full.poses.length);
  assert.deepEqual(referenceAt(live, reference.elapsed), match);
  assert.equal(referenceAt(live, live.referenceComparison.samples[0][0] - 1), null);
  assert.equal(referenceAt({ ...full, signature: env.signature }, reference.elapsed), null);
  assert.ok(Number.isFinite(reference.result().referenceErrorMeters));
  const metrics = policy.update(roll, policy.predict(obs, true).value);
  assert.ok(Number.isFinite(metrics.loss)); assert.notDeepEqual((await policy.serialize()).weights, before);
  policy.dispose();
  await assert.rejects(KartEnvironment.create({ ...DEFAULT_CONFIG, trackId: 'ice_R01', referenceId: meta.id }), /Track mismatch/);
  await assert.rejects(KartEnvironment.create({ ...DEFAULT_CONFIG, referenceId: meta.id, referencePlayer: 7 }), /No driver selected/);
});

test('Map original frames from KSV match points, maintain correctness for the first segment across countdown and the rounded last frame', () => {
  const clock = { leadInMs: 7000, raceMs: 92336, fps: 30, frames: 2771 };
  const points = [[0,0,0], [0,1,7200], [0,2,67600], [0,3,99400]];
  const frame = (index, fraction) => matchedVideoFrame({ index, fraction, points }, clock);
  assert.equal(frame(0, 0), 0);
  assert.equal(frame(0, 0.5), 3);
  assert.equal(frame(0, 1), 6);
  assert.equal(frame(1, 1), 1818);
  assert.equal(frame(2, 0), 1818);
  assert.equal(frame(2, 1), 2770);
});

test('Original frame clipping only locates actual hit frames within the same reference, take the first occurrence when passing repeatedly', () => {
  const clock = { leadInMs: 0, raceMs: 1000, frames: 11 };
  const run = { signature: { referenceHash: 'demo' }, controls: { complete: true },
    referenceComparison: { hash: 'demo', points: [[0,0,0], [1,1,1000]],
      samples: [[16,0,.2,0,0,false], [32,0,.2,0,0,true], [48,0,.2,0,0,true],
        [64,0,.4,0,0,true], [80,0,.2,0,0,true], [96,0,.6,0,0,true]] } };
  const releases = [2, 3, 4];
  assert.deepEqual(matchedReleases(run, clock, releases), [
    { time: 32, frame: 2, number: 1 }, { time: 64, frame: 4, number: 3 },
  ]);
  assert.deepEqual(matchedReleases({ ...run, controls: { complete: false } }, clock, releases), []);
  assert.deepEqual(matchedReleases({ ...run, signature: {} }, clock, releases), []);
  assert.deepEqual(matchedReleases(run, clock, []), []);
});

test('Model display shows six keys according to actual decision intervals, distinguishing sliding, missing, and last frames', () => {
  const trace = { source: 'simulator-decisions', definitions: [
    { forward: 1, steer: 1, drift: true }, { reverse: 1, steer: -1, boost: true }, { steer: 0 },
  ], samples: [[0, 64, 0], [64, 128, 1], [144, 160, 2]] };
  const run = { controls: trace };
  assert.equal(modelInputMask(run, 0), 1 | 4 | 16);
  assert.equal(modelInputMask(run, 63), 21);
  assert.equal(modelInputMask(run, 64), 2 | 8 | 32);
  assert.equal(modelInputMask(run, 128), null);
  assert.equal(modelInputMask(run, 144), 0);
  assert.equal(modelInputMask(run, 160), null);
  assert.equal(modelInputMask({}, 0), null);
  assert.equal(modelInputMask({ controls: { ...trace, source: 'video-hud' } }, 0), null);
});

test('Zero-moment sentinels of real old dual replays do not misjudge teleportation, maintain consistency frame by frame after encapsulation', async t => {
  const fixture = path.resolve(KARTSIM, '../tw-resource-comparison-2026-10-28/extracted/zeta_tw_scenario.rho/zeta_/tw/scenario/chapter1/1-11/village_R01.ksv');
  if (!existsSync(fixture)) { t.skip('Optional native resources not installed'); return; }
  const bytes = readFileSync(fixture), meta = importReplay(bytes, 'Native dual scenario validation.ksv');
  assert.equal(meta.headerVersion, 9); assert.equal(meta.players.length, 2);
  assert.deepEqual(decodeReplayFile(repackReplay(meta.id)).recording, decodeReplayFile(bytes).recording);
  const env = await KartEnvironment.create({ ...DEFAULT_CONFIG, referenceId: meta.id, referencePlayer: 1 });
  assert.ok(env.reference.length > 7000); assert.ok(getReplay(meta.id).players[1].frames.length > 1000);
  let obs = env.reset(); for (let i = 0; i < 100 && !env.done; i++) obs = env.step(guideAction(obs)).observation;
  assert.ok(env.result().referenceSamples > 0);
});

test('Corrupted, oversized, and invalid length replays rejected before import', () => {
  assert.throws(() => decodeReplayFile(new Uint8Array(10)));
  assert.throws(() => decodeReplayFile(new Uint8Array(8 * 1024 * 1024 + 1)), /8 MB/);
  const declared = new Uint8Array(20); new DataView(declared.buffer).setUint32(0, 40 * 1024 * 1024, true);
  assert.throws(() => decodeReplayFile(declared), /32 MB/);
  assert.throws(() => exportSimulationKsv({ poses: null }), /Rerun evaluation/);
});
test.after(() => rmSync(dir, { recursive: true, force: true }));
