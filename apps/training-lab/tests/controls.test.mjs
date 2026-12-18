import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/config.mjs';
import { keyboardInput } from '../src/keyboard-input.mjs';
import { ACTIONS, KartEnvironment } from '../src/simulator.mjs';
import { createRecordedEnvironment } from '../src/recording.mjs';
import { actionIndexAt, actionKeys, adjacentFrameTime, closestSurveyPosition, surveyMotion, archivedTaskLink, controlDocument, controlsCsv, policyReplay } from '../public/controls.js';

test('Old experiment link selects the latest experiment for the same track, retains panel and view, clears old replay position', () => {
  const track = { id: 'village_R01', name: 'Village Highway' };
  const job = (id, trackId, createdAt) => ({ id, config: { trackId }, name: id, hasReplay: true, createdAt });
  const state = { archivedTrackId: track.id, resources: { tracks: [track] }, tasks: [
    job('forest', 'forest_R02', '2026-12-05'), job('first', track.id, '2026-12-01'), job('latest', track.id, '2026-12-04')] };
  const url = new URL('http://localhost/?task=old&at=64&panel=policy&kind=best&view=map#race-monitor');
  assert.equal(archivedTaskLink(state, url).task.id, 'latest');
  assert.equal(url.search + url.hash, '?task=latest&at=0&panel=policy&view=map#race-monitor');
  state.tasks = [state.tasks[0]];
  const stale = new URL('http://localhost/?task=old');
  assert.equal(archivedTaskLink(state, stale).task, undefined);
  assert.equal(stale.search, '?task=old');
  assert.equal(archivedTaskLink({ ...state, archivedTrackId: null }, stale), null);
});

test('Position frame by frame according to actual time, when stopped between two frames, retain adjacent previous and next frames', () => {
  const frames = [[0], [33], [67]];
  for (const [time, before, after] of [[0, null, 33], [1, 0, 33], [33, 0, 67], [45, 33, 67], [67, 33, null]]) {
    assert.equal(adjacentFrameTime(frames, time, -1), before);
    assert.equal(adjacentFrameTime(frames, time, 1), after);
  }
  assert.equal(adjacentFrameTime([], 0, 1), null);
});

test('Record every actual decision and driving command, without changing physics, observation, or model compatibility', async () => {
  const plain = await KartEnvironment.create(DEFAULT_CONFIG);
  const recorded = await createRecordedEnvironment(DEFAULT_CONFIG);
  assert.deepEqual(recorded.signature, plain.signature);
  assert.deepEqual(recorded.reset(0.3), plain.reset(0.3));
  const sequence = [0, 1, 2, 3, 4, 5, 5, 8, 11, 9, 10, 6, 7];
  for (const id of sequence) assert.deepEqual(recorded.step(id), plain.step(id));
  const replay = recorded.replay(), document = controlDocument(replay);
  assert.deepEqual(replay.frames, plain.frames); assert.deepEqual(replay.poses, plain.poses);
  assert.deepEqual(document.operations.map(o => o.actionId), sequence);
  assert.equal(document.startOffset, 0.3);
  assert.equal(document.durationMs, sequence.length * 64);
  assert.ok(document.operations.length > replay.frames.length, 'Decisions between two trajectory samples cannot be lost');
  assert.deepEqual(document.operations[3].keys, ['ArrowUp', 'ArrowRight', 'ShiftLeft']);
  const bits = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ShiftLeft', 'ControlLeft'];
  for (const op of document.operations) {
    const mask = op.keys.reduce((mask, key) => mask | 1 << bits.indexOf(key), 0);
    const physical = keyboardInput().apply(mask, () => {});
    assert.equal(physical.steer, ACTIONS[op.actionId].steer);
    assert.equal(op.steer, physical.steer);
    assert.equal(op.action, replay.actions[op.actionId]);
    if (physical.steer) assert.ok(op.action.includes(physical.steer > 0 ? 'Left' : 'Right'));
    for (const command of op.commands.filter(c => c.kind === 'drift-start')) assert.equal(command.direction, physical.steer);
  }
  const legacy = { ...replay, actions: ACTIONS.map(a => a.name), controls: { ...replay.controls,
    definitions: replay.controls.definitions.map(({ keySteer, ...a }) => ({ ...a, name: ACTIONS[a.id].name })) } };
  assert.deepEqual(controlDocument(legacy), document);
  assert.deepEqual(policyReplay(policyReplay(legacy)), policyReplay(legacy));
  const human = { ...legacy, controls: { ...legacy.controls, source: 'human-keyboard' } };
  assert.equal(policyReplay(human), human);
  assert.deepEqual(document.operations[8].keys, []);
  assert.equal(document.operations[5].commands.at(-1).kind, 'use-item-or-booster');
  assert.equal(document.operations[6].commands.at(-1).kind, 'use-item-or-booster', 'Consecutive nitro attempts must be retained sequentially');
  assert.ok(replay.controls.commands.some(c => c.kind === 'drift-stop'));
  assert.deepEqual(JSON.parse(JSON.stringify(document)).operations, document.operations);
  assert.match(controlsCsv(document), /startMs,endMs,durationMs/);
  assert.equal(controlsCsv(document).split('\r\n').length, sequence.length + 2);
  assert.match(controlsCsv(document), /ArrowUp\+ArrowLeft\+ShiftLeft/);
  recorded.reset(); assert.equal(recorded.replay().controls.samples.length, 0);
  assert.equal(replay.controls.samples.length, sequence.length, 'Saved replay snapshots cannot be reset.');
});

test('Key timeline uses half-open intervals; release on end, 64ms switch can be located.', () => {
  const samples = [[0, 64, 1], [64, 128, 2], [128, 144, 3]];
  assert.equal(actionIndexAt(samples, -1), -1);
  assert.equal(actionIndexAt(samples, 0), 0);
  assert.equal(actionIndexAt(samples, 63.9), 0);
  assert.equal(actionIndexAt(samples, 64), 1);
  assert.equal(actionIndexAt(samples, 128), 2);
  assert.equal(actionIndexAt(samples, 144), -1);
  assert.equal(actionIndexAt([], 0), -1);
  assert.deepEqual(actionKeys(null), []);
});

test('Old replays without full input, live clips, and corrupted timelines cannot have keys faked for export.', async () => {
  const env = await createRecordedEnvironment(DEFAULT_CONFIG); env.step(0); env.step(2);
  const replay = env.replay();
  assert.throws(() => controlDocument({ ...replay, controls: undefined }), /no complete key log/);
  assert.throws(() => controlDocument(env.replay(false)), /no complete key log/);
  replay.controls.samples[1] = [65, 128, 2];
  assert.throws(() => controlDocument(replay), /timeline is incomplete/);
  replay.controls.samples[1] = [64, 128, 2]; replay.result.timeMs = 144;
  assert.throws(() => controlDocument(replay), /duration mismatch/);
});

test('First turn distance projected by segment, distinguishing calibration range from positions outside endpoints.', () => {
  const points = [[0, 0, 0], [33, 4, 0], [67, 4, 4]];
  assert.deepEqual(closestSurveyPosition(points, 2, -1), { x: 2, z: 0, distance: 1, side: -1, outside: false });
  assert.deepEqual(closestSurveyPosition(points, 5, 2), { x: 4, z: 2, distance: 1, side: -1, outside: false });
  assert.equal(closestSurveyPosition(points, -1, 0).outside, true);
  assert.equal(closestSurveyPosition(points, 4, 5).outside, true);
});

test('First turn lateral speed based on synchronized demonstration path, distinguishing car position offset from actual lateral movement.', () => {
  const a = [100, 0, 0], b = [300, 0, -4];
  assert.deepEqual(surveyMotion(a, b, [100, 2, 3], [300, 2, -1]), { angleDeg: 0, lateralMps: 0 });
  const left = surveyMotion(a, b, [100, 2, 3], [300, 1, -1]);
  assert.equal(left.lateralMps, -5);
  assert.ok(Math.abs(left.angleDeg + 14.0362) < 0.001);
  const right = surveyMotion([100, 0, 0], [300, 4, 0], [100, 1, -2], [300, 5, -1]);
  assert.equal(right.lateralMps, 5);
  assert.equal(surveyMotion(a, b, [100, 1, 3], [300, 1, 3]), null);
});
