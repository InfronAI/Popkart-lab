import assert from 'node:assert/strict';
import test from 'node:test';
import * as tf from '@tensorflow/tfjs';
import { decisionFeedback, networkProbabilities, rewardCalculations, summarizeRewards } from '../public/decision-panel.js';
import { validateConfig } from '../src/config.mjs';
import { Policy } from '../src/policy.mjs';
import { createRecordedEnvironment } from '../src/recording.mjs';
import { observeDrivingCommands, nitroRecorder, restoreNitro, restoreReplayReadings } from '../src/nitro-inventory.mjs';
import { rewardBreakdown } from '../src/reward-breakdown.mjs';
import { recordRiderMotion, riderPlayback } from '../src/rendering/rider-motion.mjs';
import { landingSoundAt } from '../src/rendering/race-audio.mjs';
import { collisionRecorder } from '../src/rendering/replay-collision.mjs';
import { cameraFromPoses } from '../src/rendering/replay-camera.mjs';
import { KartEnvironment } from '../src/simulator.mjs';
import { cameraAt, openingChargeComparison, comparePhysicsReplay, driveCueTimes, driveEffectRanges, effectTimeline, modelNitroLabel, liveWindow, vehicleAt } from '../public/telemetry-scene.js';

import { pairedClock } from '../public/controls.js';

test('奖励计算使用任务实际权重和结算帧，区分截断后的计分量与实测误差', () => {
  const config = { progressReward: 0.2, collisionPenalty: 3, imitationWeight: 0.5 };
  const decision = { endMs: 64, rewardParts: { progress: -3, collision: -6, referenceLine: -2, referenceSpeed: -0.25, terminal: -5 } };
  const match = { sampleTime: 64, inRange: true, deviation: 25, actualSpeed: 420, referenceSpeed: 24 };
  const measured = rewardCalculations(decision, config, match);
  assert.match(measured.progress, /-15 米 × 0.2/);
  assert.match(measured.collision, /2 次 × \(−3\)/);
  assert.match(measured.referenceLine, /实测偏差 25 → 20 米/);
  assert.match(measured.referenceSpeed, /110 → 100 m\/s，−0.5 × 0.25 × 100/);
  assert.match(measured.terminal, /扣 5/);
  assert.match(rewardCalculations(decision, config, { ...match, sampleTime: 48 }).referenceLine, /计分偏差 20 米/);
  assert.match(rewardCalculations(decision, config, { ...match, deviation: 1 }).referenceLine, /计分偏差/);
  const off = rewardCalculations({ endMs: 64, rewardParts: { collision: 0, referenceLine: 0, referenceSpeed: null } },
    { collisionPenalty: 0, imitationWeight: 0 });
  assert.equal(off.collision, '每次碰撞扣 0 分');
  assert.equal(off.referenceLine, '模仿权重为 0');
  assert.equal(off.referenceSpeed, '本步未计入示范奖励');
  assert.equal(rewardCalculations(undefined, undefined).progress, undefined);
});

test('单车原速回放按首次通过时刻对齐另一车，可定位到重复刻度、终点和此前时刻', () => {
  const lead = [0, 80, 80, 400, 480], other = [0, 64, 96, 256, 256];
  for (const [time, tick, otherTime] of [[0, 0, 0], [40, 0, 32], [80, 2, 96], [240, 2, 176],
    [399, 2, 256], [400, 3, 256], [479, 3, 256], [480, 4, 256], [40, 0, 32]])
    assert.deepEqual(pairedClock(lead, other, time), { tick, otherTime });
});

test('示范事件标注区分库存和当前喷射，按时刻读取，缺失记录留空', () => {
  const run = { nitroInventory: [[16, 1], [48, 0]],
    boosterStates: [[16, 0], [48, 3], [80, 10], [96, 2]] };
  assert.deepEqual([0, 16, 48, 80, 96, 47].map(t => modelNitroLabel(run, t)),
    ['', '模型 1 罐，未喷氮', '模型 0 罐，氮气喷射', '模型 0 罐，双重加速', '模型 0 罐，未喷氮', '模型 1 罐，未喷氮']);
  assert.equal(modelNitroLabel({ boosterStates: [[0, 4]] }, 0), '模型 团队氮气');
  assert.equal(modelNitroLabel({ nitroInventory: [[0, 0]] }, 0), '模型 0 罐');
});

test('车手动作保留单帧触地和碰撞输入，倒带及现场快照仍按同一物理时钟求值', () => {
  const rows = [], input = { rawSteer: -1 }, vehicle = { state: { forwardSpeed: 15 } };
  const runtime = { tireTransient: 0, stateCode: 0, visualScaleMode: 0 };
  for (let t = 0; t <= 80; t += 16) {
    runtime.landingMotionTrigger = t === 16;
    runtime.collisionMotionHit = t === 64;
    runtime.collisionMotionStrength = 32;
    recordRiderMotion(rows, t, vehicle, input, runtime);
  }
  assert.deepEqual(rows.map(row => row[0]), [0, 16, 32, 64, 80]);
  const calls = [];
  const sample = riderPlayback({
    reset() { calls.length = 0; },
    update(time, frame) {
      calls.push([time - 10000, frame.landingTrigger, frame.collisionHit, frame.collisionStrength]);
      return calls.slice();
    },
  });
  const run = { liveId: 'race', riderMotion: rows };
  const expected = [[0, 0, false, 0], [16, 1, false, 0], [32, 0, false, 0],
    [48, 0, false, 0], [64, 0, true, 32], [80, 0, false, 0]];
  assert.deepEqual(sample(run, 80), expected);
  assert.deepEqual(sample(run, 31), expected.slice(0, 2));
  assert.deepEqual(sample({ ...run }, 31), expected.slice(0, 2));
  assert.deepEqual(sample({ ...run }, 80), expected);
});

test('本次放氮在指令执行前后读取库存，随后补气不会抹去扣罐', () => {
  let slots = [0], use;
  const vehicle = { timeAttackSpeedSlots: () => slots, handleDrivingCommand() { slots = []; return 7; } };
  observeDrivingCommands(vehicle, (cmd, reading) => { use = { ...cmd, timeMs: 64, ...reading }; });
  assert.equal(vehicle.handleDrivingCommand({ kind: 'use-item-or-booster' }), 7);
  slots = [0];
  const run = { controls: { definitions: [{ boost: true }, { drift: true }, { steer: 1 }], commands: [use] },
    nitroInventory: [[0,1,15],[80,1,20]], poses: [[64,...Array(7).fill(0),0],[80,...Array(7).fill(0),128]] };
  const d = { timeMs: 64, action: 0 };
  for (const t of [64, 79]) assert.match(decisionFeedback(run, d, t), /指令前库存 1 罐/);
  assert.match(decisionFeedback(run, d, 80), /库存 1 → 0/);
  assert.match(decisionFeedback(run, { ...d, timeMs: 128 }, 128), /缺少指令/);
  run.controls.commands[0] = { ...use, stockBefore: 0, stockAfter: 0 };
  assert.match(decisionFeedback(run, d, 64), /空罐尝试/);
  assert.match(decisionFeedback(run, { ...d, action: 1 }, 64), /等待本步物理反馈/);
  assert.match(decisionFeedback(run, { ...d, action: 1 }, 80), /正在漂移.*15% → 20%/);
  assert.equal(decisionFeedback(run, { ...d, action: 2 }, 64), '');
  assert.match(decisionFeedback(run, { ...d, action: 2 }, 80), /正在漂移.*未选择漂移/);
});

test('车身变形在逐帧播放、直接定位、倒带和实时快照中按同一时刻切换', async () => {
  const { replayBodyClock } = await import('../src/rendering/replay-body.mjs');
  const run = { liveId: 'demo', frames: [[0,0,0,0,100], [64,0,0,0,164], [192,0,0,0,0]] };
  const edges = [[0,0,0], [21,2,0], [52,3,1], [53,10,3], [85,0,0]];
  let calls;
  const controller = { reset() { calls = []; }, update(...args) { calls.push(args); } };
  const draw = replayBodyClock(controller, { isTransformAutoCharge: true, autoChargeLowSpeed: 120, transformTime: 700 });
  draw(run, edges, 160);
  const direct = [...calls];
  assert.deepEqual(calls.filter(c => c[0] === 10016 || c[0] === 10021 || c[0] === 10053 || c[0] === 10160), [
    [10016,false,700,0,0], [10021,true,700,0,2], [10053,true,700,3,10], [10160,false,700,0,0],
  ]);
  for (const t of [0, 9, 21, 37, 52, 93, 150, 160]) draw({ ...run }, edges, t);
  assert.deepEqual(calls, direct);
  draw({ ...run, liveId: 'next' }, [[0,0,0]], 0);
  assert.deepEqual(calls, [[10000,false,700,0,0]]);
});

test('开局集气曲线按原片时间读取物理库存，保留表显回落与缺失读数', () => {
  const source = { columns: ['timeMs','displayChargePct','nitroStock'], videoCues: { nitro: [[100,500]], stockGains: [48] },
    frames: [[0,null,0],[32,94,0],[48,100,1],[80,88,1],[100,70,0],[1100,5,0],[1133,5,0]] };
  const physics = { frames: [[0],[1133]], nitroInventory: [[16,0,37],[48,0,65],[96,1,0]] };
  const data = openingChargeComparison(source, physics);
  assert.equal(data.firstGain, 48);
  assert.deepEqual(data.physicsRows, [[0,null,null],[16,37,0],[48,65,0],[96,0,1]]);
  assert.deepEqual(data.rows, [[0,null,null,0,null],[32,94,37,0,0],[48,100,65,1,0],
    [80,88,65,1,0],[100,70,0,0,1],[1100,5,0,0,1]]);
  assert.equal(openingChargeComparison({ ...source, columns: ['timeMs'] }, physics), null);
  assert.equal(openingChargeComparison(source, { frames: [[0],[1100]] }), null);
});

test('复跑误差限于共同时间范围，按输入配对延迟扣罐，不把缺失输入算成拒绝', () => {
  const frame = (t, v, n) => [t, 0, 0, 0, v, n];
  const source = { columns: ['timeMs','x','z','y','displayKmh','nitroStock'], physicsComparison: { tickMs: 16 },
    frames: [0,20,40,60,80,100].map(t => frame(t, 10, 0)), videoCues: { nitro: [[40,60]] },
    controls: { samples: [[0,20,0],[20,40,32],[40,60,0],[60,100,32]] } };
  const physical = { frames: [frame(0,0,0),frame(80,20,0)], nitroInventory: [[0,1,0],[32,0,0]],
    stockEvents: { uses: [[48,0,0]] } };
  const stats = comparePhysicsReplay(source, physical);
  assert.equal(stats.count, 5); assert.equal(stats.error, 30); assert.equal(stats.sameStock, 3);
  assert.equal(stats.stockCount, 5); assert.equal(stats.paired, 1); assert.deepEqual(stats.differences, [[48, 20, true]]);
  const old = { ...physical, stockEvents: { releases: [48] }, controls: { commands: [{timeMs:32,kind:'use-item-or-booster'}] } };
  assert.deepEqual(comparePhysicsReplay(source, old).differences, []);
  assert.equal(comparePhysicsReplay(source, { ...physical, stockEvents: {} }).paired, 0);
});

test('撞击音效保存实际强度，同一撞击冷却期内只播放一次', () => {
  const recorder = collisionRecorder();
  let strength = 0;
  const vehicle = { consumeCollisionAudioStrength() { const value = strength; strength = 0; return value; } };
  const frames = [[0, 0, 0, 0, 0, 0, 1], [10000, 0, 0, 0, 0, 0, 1]];
  for (const [time, level] of [[0, 0], [16, 3.2], [32, 5], [2016, 4], [2032, 9], [5000, 7], [8000, 2]]) {
    strength = level; recorder.sample(time, vehicle); assert.equal(strength, 0);
  }
  const hits = [[16, 3.2], [2032, 9], [5000, 7], [8000, 2]];
  assert.deepEqual(recorder.snapshot(true), hits); assert.deepEqual(recorder.snapshot(false), hits.slice(-3));
  const run = { frames, collisionSounds: hits };
  for (const [t, expected] of [[15, undefined], [16, hits[0]], [32, hits[0]], [2032, hits[1]], [16, hits[0]]])
    assert.deepEqual(vehicleAt(run, t).collisionSound, expected);
  assert.equal(vehicleAt({ frames }, 2032).collisionSound, undefined);
});

test('碰撞读数按物理帧累加，并支持从后往前拖动', () => {
  const frames = [[0, 0, 0, 0, 80, 0, 1, 0, 0], [128, 1, 0, 0, 50, 0, 1, 0, 2]];
  const run = { frames, countedImpacts: [{ timeMs: 48, total: 1 }, { timeMs: 96, total: 2 }] };
  for (const [at, count] of [[32, 0], [48, 1], [95, 1], [96, 2], [128, 2], [64, 1], [0, 0]])
    assert.equal(vehicleAt(run, at).collisions, count);
  assert.equal(vehicleAt({ frames }, 96).collisions, 0);
});

test('落地触发沿用原音频长度屏蔽重叠，直接定位和倒带可恢复同一声源', () => {
  const pulses = [[16, 0], [64, 12], [240, 8], [304, 27], [420, 15]];
  for (const [at, heard] of [[16, 0], [64, 0], [239, null], [240, 2], [304, 2], [420, 2], [440, null], [65, 0]]) {
    assert.deepEqual(landingSoundAt(pulses, at, 200), heard === null ? undefined : pulses[heard]);
  }
  assert.equal(landingSoundAt(pulses, 64, 48), pulses[1]);
  assert.equal(landingSoundAt(undefined, 304, 200), undefined);
});

test('奖励合计区分整局、现场和旧录像，只汇总能核对的维度', () => {
  const parts = { progress: 1, time: -0.006, collision: 0, referenceLine: null, referenceSpeed: null, terminal: 0 };
  const first = { timeMs: 0, endMs: 64, reward: 0.994, rewardParts: parts };
  const last = { timeMs: 64, endMs: 128, reward: 18.994, rewardParts: { ...parts, collision: -2, terminal: 20 } };
  const result = { steps: 2, timeMs: 128, reward: 19.988 }, run = { result, decisions: [first, last] };
  const sum = summarizeRewards(run);
  assert.deepEqual(sum, { whole: true, count: 2, checked: 2, total: result.reward, parts:
    { progress: 2, time: -0.012, collision: -2, referenceLine: null, referenceSpeed: null, terminal: 20 } });
  const window = summarizeRewards({ result, decisions: [last] }, true);
  assert.equal(window.whole, false); assert.equal(window.total, last.reward); assert.equal(window.parts.terminal, 20);
  const legacy = summarizeRewards({ result });
  assert.equal(legacy.parts, null); assert.equal(legacy.total, result.reward);
  const partial = summarizeRewards({ result, decisions: [first, { ...last, rewardParts: undefined }] });
  assert.equal(partial.checked, 1); assert.equal(partial.parts, null);
  const mismatch = summarizeRewards({ ...run, result: { ...result, reward: -5 } });
  assert.equal(mismatch.parts, null); assert.equal(mismatch.total, -5);
});

test('观测探针保留采样、确定性决策和物理过程，策略数据与按键区间对齐', async () => {
  const config = validateConfig({}),
    env = await createRecordedEnvironment(config);
  const plain = await KartEnvironment.create(config),
    policy = new Policy(config);
  const reference = new Policy(config, await policy.serialize());
  try {
    let obs = env.reset(0.3),
      ref = plain.reset(0.3);
    for (let i = 0; i < 40; i++) {
      const deterministic = i % 3 === 0;
      const baseline = reference.predict(ref, deterministic);
      const { decision, transition } = env.drive(policy, obs, deterministic, i, 1);
      assert.deepEqual(decision, baseline);
      ref = plain.step(baseline.action).observation;
      obs = transition.observation;
      assert.deepEqual(obs, ref);
    }
    const run = env.replay(),
      partial = env.replay(false);
    assert.deepEqual(run.frames, plain.frames);
    assert.deepEqual(run.poses, plain.poses);
    assert.equal(run.policyGuidance, config.guidance);
    assert.equal(partial.policyGuidance, config.guidance);
    const raw = tf.tidy(() => tf.softmax(policy.forward(tf.tensor2d(run.decisions.map(d => d.observation)),
      tf.zeros([run.decisions.length, 12])).logits).arraySync());
    run.decisions.forEach((d, i) => {
      const reconstructed = networkProbabilities(d, run.policyGuidance);
      assert.ok(reconstructed.every((p, j) => Math.abs(p - raw[i][j]) < 1e-6));
    });
    assert.deepEqual(
      run.decisions.map((s) => [s.timeMs, s.endMs, s.action]),
      run.controls.samples,
    );
    for (const s of run.decisions) {
      assert.ok(s.rewardParts);
      assert.equal(s.rewardParts.referenceLine, null);
      assert.equal(s.rewardParts.referenceSpeed, null);
      assert.equal(s.rewardParts.time, -0.006);
      assert.ok(Math.abs(Object.values(s.rewardParts).reduce((sum, n) => sum + (n ?? 0), 0) - s.reward) < 1e-12);
      assert.equal(s.observation.length, 28);
      assert.equal(s.probabilities.length, 12);
      const total = s.logits.reduce((n, l) => n + Math.exp(l - Math.max(...s.logits)), 0);
      for (const [i, p] of s.probabilities.entries())
        assert.ok(Math.abs(p - Math.exp(s.logits[i] - Math.max(...s.logits)) / total) < 1e-6);
      if (s.deterministic) assert.equal(s.probabilities[s.action], Math.max(...s.probabilities));
    }
    assert.deepEqual(partial.poses, run.poses.slice(-128));
    assert.equal(
      vehicleAt(partial, partial.frames.at(-1)[0], partial.route).effect,
      vehicleAt(run, partial.frames.at(-1)[0], run.route).effect,
    );
    assert.deepEqual(partial.decisions, run.decisions.slice(-32));
    const historical = { ...run, decisions: run.decisions.map(({ rewardParts, ...d }) => d) };
    assert.deepEqual((await restoreReplayReadings(historical, config)).rewards, run.decisions.map(d => d.rewardParts));
    historical.decisions.at(-1).reward += 1;
    const mismatch = await restoreReplayReadings(historical, config);
    assert.equal(mismatch.rewards, null);
    assert.deepEqual(mismatch.nitroInventory, run.nitroInventory);
    assert.equal(vehicleAt(run, run.decisions[8].timeMs, run.route).heading, run.decisions[8].heading);
    assert.equal(policy.rng.state, reference.rng.state);
    const edge = partial.frames.at(-1)[0],
      timing = liveWindow(null, partial, 0, false);
    assert.ok(timing.from >= partial.decisions[0].timeMs && timing.from <= edge);
    env.reset();
    assert.notEqual(env.replay(false).liveId, partial.liveId);
    assert.equal(env.replay().decisions, undefined);
  } finally {
    policy.dispose();
    reference.dispose();
  }
});

test('奖励明细区分参考末端和零偏差，核对封顶、碰撞和终局', () => {
  const env = { config: { progressReward: 0.05, collisionPenalty: 2, imitationWeight: 0.5 }, previousDistance: 24,
    vehicle: { body: { linearVelocity: { x: 0, z: 0 } }, runtime: { resultCrashCount: 2 } },
    reference: { length: 300, current: { distance: 60, speed: 120, deviation: 25 } }, done: true, reason: 'stuck' };
  const expected = { progress: 0.75, time: -0.006, collision: -2, referenceLine: -2, referenceSpeed: -0.25, terminal: -5 };
  assert.deepEqual(rewardBreakdown(env, 0, 1, -8.506), expected);
  assert.equal(rewardBreakdown(env, 0, 1, 0), null);
  env.reason = 'finished'; env.reference.current.distance = 299;
  assert.deepEqual(rewardBreakdown(env, 0, 1, 18.744),
    { ...expected, referenceLine: null, referenceSpeed: null, terminal: 20 });
  env.reference.current = { distance: 1, speed: 0, deviation: 0 };
  const matched = rewardBreakdown(env, 0, 1, 18.744);
  assert.ok(matched.referenceLine === 0 && matched.referenceSpeed === 0);
});

test('喷射跟随物理状态，暂停、倒带、无库存按键及截断的实时窗口保持一致', () => {
  const frames = [
    [0, 0, 0, 0, 80, 5, 1, 0, 0],
    [160, 10, 0, 0, 100, 0, 1, 0, 0],
  ];
  const pose = (t, status, w = 1) => [t, t / 16, 0, 0, w, 0, 0, 0, status];
  const run = {
    frames,
    poses: [
      pose(0, 128),
      pose(16, 0),
      pose(32, 1),
      pose(48, 1, -1),
      pose(64, 8192),
      pose(80, 0),
      pose(96, 3),
      pose(112, 2),
      pose(128, 0),
    ],
  };
  assert.deepEqual(effectTimeline(run).nitro, [32, 112]);
  assert.deepEqual(
    [31, 32, 63, 64, 80, 96, 112, 128, 48].map((t) => vehicleAt(run, t).effect),
    ['', 'nitro', 'nitro', 'dual', '', 'drift', 'team', '', 'nitro'],
  );
  const at = vehicleAt(run, 40);
  assert.equal(at.effectTime, 8);
  assert.equal(at.effectRemaining, 24);
  assert.equal(at.x, 2.5);
  assert.equal(Math.hypot(...at.attitude), 1);
  assert.equal(vehicleAt({ frames }, 0).effect, null);
  assert.equal(effectTimeline({ frames }), null);
  const live = { frames, poses: run.poses.slice(3), boostStartMs: 32 };
  assert.equal(vehicleAt(live, 58).effectTime, vehicleAt(run, 58).effectTime);
  assert.equal(vehicleAt(live, 16).effect, null);
});

test('物理色带使用实际漂移和持续喷射，保留终点仍在进行的动作', () => {
  const run = {
    result: { timeMs: 96 },
    poses: [0, 128, 128, 0, 0, 128, 128].map((flag, i) => [16 * i, 0, 0, 0, 1, 0, 0, 0, flag]),
    boosterStates: [[0, 1], [16, 3], [32, 10], [48, 2], [64, 4]],
  };
  assert.deepEqual(driveEffectRanges(run), { exceed: [], dual: [[32, 48]], drifts: [[16, 48], [80, 96]], shortBoosts: [[48, 64]], nitro: [[16, 48], [64, 96]] });
  const videoCues = { nitro: [[8, 40], [40, 64]], drifts: [] };
  assert.deepEqual(driveEffectRanges({ ...run, videoCues }), { ...videoCues, exceed: [], shortBoosts: [], dual: [[32, 48]] });
});

test('视频示范连续掉罐时在同一帧重新触发尾焰和喷射声音', () => {
  const run = {
    controls: { source: 'video-hud' }, videoCues: { nitro: [[100, 600], [600, 900]] },
    frames: [[0, 0, 0, 0, 80, 0, 1], [1000, 2, 0, 0, 90, 0, 1]],
    poses: [0, 100, 600, 900].map(t => [t, 0, 0, 0, 1, 0, 0, 0, +(t >= 100 && t < 900)]),
  };
  assert.deepEqual(effectTimeline(run).nitro, [100, 600]);
  assert.deepEqual(effectTimeline(run).boosterStates.filter(([t]) => t === 600),
    [[600, 0, 0, 0, 0], [600, 3, 0, 0, 0]]);
  for (const [t, elapsed] of [[599, 499], [600, 0], [650, 50], [600, 0]]) {
    const car = vehicleAt(run, t);
    assert.equal(car.effect, 'nitro');
    assert.equal(car.effectTime, elapsed);
  }
  assert.equal(vehicleAt(run, 900).effect, '');
});

test('视频中起步和漂移小喷独立于扣罐，交接帧从头点火', () => {
  const run = { controls: { source: 'video-hud' }, videoCues: {
    nitro: [[400, 900]], nonStockBoosts: [[10, 100, 1], [150, 225, 2], [325, 400, 2]] },
    poses: [[0, 0, 0, 0, 1, 0, 0, 0, 0]], frames: [[0, 0, 0, 0, 180, 0, 1]] };
  assert.deepEqual(effectTimeline(run).nitro, [400]);
  assert.deepEqual(driveCueTimes(run).shortBoosts, [188, 363]);
  assert.deepEqual(driveEffectRanges(run).shortBoosts, [[150, 225], [325, 400]]);
  for (const [time, effect, elapsed] of [[9, '', 9], [10, 'start', 0], [100, '', 0], [190, 'drift', 40],
    [225, '', 0], [399, 'drift', 74], [400, 'nitro', 0], [900, '', 0], [10, 'start', 0]]) {
    const car = vehicleAt(run, time);
    assert.equal(car.effect, effect);
    assert.equal(car.effectTime, elapsed);
  }
});

test('试玩喷口在 16 行滚动窗口内持续点火、熄火，重复绘制只处理一次', async () => {
  const { boosterPlayback } = await import('../src/rendering/replay-boosters.mjs');
  const calls = [], draw = boosterPlayback({ setState: (...args) => calls.push(args), update() {} });
  const rows = Array.from({ length: 48 }, (_, i) => [i * 32, i % 2 ? 3 : 0, 0, 0, 0]);
  rows[23][0] = rows[22][0]; // Two snapshots split a same-tick stop and ignition.
  const windowAt = end => rows.slice(Math.max(0, end - 16), end);
  function paint(window, time) { draw({ liveId: 'race', boosterStates: window }, window, time); }
  for (let end = 1; end <= rows.length; end++) {
    const window = windowAt(end);
    paint(window, window.at(-1)[0]); paint(window, window.at(-1)[0]);
  }
  const transition = ([time, state]) => [state, 0, false, false, 10000 + time];
  assert.deepEqual(calls.slice(1), rows.map(transition));
  calls.length = 0;
  const rewind = windowAt(20);
  paint(rewind, rewind.at(-1)[0]);
  assert.deepEqual(calls.slice(1), rewind.map(transition));
});

test('旧录像按 KSV 还原团队双喷和独立超频，保留同类喷射期间的状态切换', () => {
  const flags = [0, 2, 4096 | 2, 8192, 8192 | 32768, 32768, 0, 1, 8192, 0];
  const run = { poses: flags.map((status, i) => [i * 16, 0, 0, 0, 1, 0, 0, 0, status]) };
  const { boosterStates, nitro } = effectTimeline(run);
  assert.deepEqual(boosterStates, [
    [0, 0, 0, 0, 0], [16, 4, 0, 1, 0], [32, 4, 1, 1, 0],
    [48, 10, 3, 1, 0], [64, 10, 3, 1, 1], [80, 0, 0, 0, 1],
    [96, 0, 0, 0, 0], [112, 3, 0, 0, 0], [128, 10, 3, 0, 0], [144, 0, 0, 0, 0],
  ]);
  assert.deepEqual(nitro, [16, 112]);
  // The physics distinguishes wave-only state 5 from flame-emitting state 3,
  // even though both were stored as flag 1 by the original replay recorder.
  const precise = [[0, 0, 0, 0, 0], [32, 5, 0, 0, 0], [48, 3, 1, 0, 0], [64, 0, 0, 0, 0]];
  assert.deepEqual(effectTimeline({ ...run, boosterStates: precise }).boosterStates, precise);
});

test('人物姿态按实际转向和喷射平滑切换，反向定位及实时窗口与完整回放一致', () => {
  const frames = [
    [0, 0, 0, 0, 50, 0, 1, 0, 0],
    [2200, 0, 0, 0, 50, 0, 1, 0, 0],
  ];
  const pose = (time, status) => [time, 0, 0, 0, 1, 0, 0, 0, status];
  const samples = [
    [0, 100, 0],
    [100, 650, 1],
    [650, 720, 6],
    [720, 2200, 2],
  ];
  const poses = [pose(0, 0), pose(900, 1), pose(1300, 1), pose(1500, 0)];
  const run = { frames, controls: { samples }, poses };
  const weights = (t) => vehicleAt(run, t).riderWeights;
  assert.deepEqual(weights(500), [0, 0, 1, 0]);
  assert.deepEqual(weights(700), [0, 0, 1, 0]); // A booster request while steering still right.
  assert.deepEqual(weights(1000), [0, 0, 0, 1]);
  assert.deepEqual(weights(1900), [0, 1, 0, 0]);
  const before = weights(830);
  assert(before[1] > 0 && before[2] > 0 && before[3] === 0);
  assert.deepEqual(weights(830), before);
  const live = { frames, controls: { samples }, poses: poses.slice(2), boostStartMs: 900 };
  assert.deepEqual(vehicleAt(live, 1400).riderWeights, weights(1400));
  const legacy = {
    frames: [
      [0, 0, 0, 0, 0, 10, 1, 0, 0],
      [500, 0, 0, 0, 50, 5, 1, 0, 0],
    ],
  };
  assert.deepEqual(vehicleAt(legacy, 450).riderWeights, [0, 1, 0, 0]);
});

test('跟车关键帧与客户端视线、位置和视场一致，重置和实时窗口有各自的起点', async () => {
  const env = await createRecordedEnvironment(validateConfig({}));
  const client = new env.r.Ol(new env.r.zB.constructor());
  client.configureP3528ResolutionMode();
  const target = new env.r.Z9();
  const original = env.recordPose;
  env.recordPose = () => {
    original();
    const state = client.update({ timestampMs: env.now, body: env.vehicle.body,
      routeSurface: env.world.currentRouteSurface(env.vehicle), ...env.vehicle.driveCameraRuntime() });
    client.apply(target, state);
  };
  env.reset();
  for (let i = 0; i < 55; i++) {
    env.step(i < 30 ? 0 : 1);
    const full = env.replay();
    const frame = cameraAt(full.camera, env.elapsed);
    const expected = new env.r.s5().setFromRotationMatrix(target.matrix).normalize();
    assert.ok(expected.angleTo(new env.r.s5().fromArray(frame.rotation)) < 0.000004);
    assert.ok(target.position.distanceTo(new env.r.H(...frame.position)) < 0.0001);
    assert.ok(Math.abs(frame.horizontalFov - target.fov) < 0.0001); // target aspect is 1.
    const partial = env.replay(false);
    assert.deepEqual(cameraAt(partial.camera, env.elapsed), frame);
    assert.deepEqual(partial.boosterStates, full.boosterStates);
    assert.deepEqual(full.boosterStates.at(-1).slice(1), [env.vehicle.audioState(),
      env.vehicle.dualBoosterMode(), +env.vehicle.dualBoosterTeam(), +!!env.vehicle.driveCameraRuntime().action8]);
  }
  const run = env.replay(), rebuilt = await cameraFromPoses(run.poses);
  assert.equal(rebuilt.source, 'replay-poses');
  for (const row of run.camera.rows) {
    const a = cameraAt(run.camera, row[0]), b = cameraAt(rebuilt, row[0]);
    assert.ok(new env.r.H(...a.position).distanceTo(new env.r.H(...b.position)) < 0.05);
    assert.ok(new env.r.s5().fromArray(a.rotation).angleTo(new env.r.s5().fromArray(b.rotation)) < 0.01);
  }
  const recent = env.replay(false).camera.rows;
  assert.ok(recent[0][0] <= env.elapsed - 2048 && recent[1][0] > env.elapsed - 2048);
  assert.deepEqual(recent, run.camera.rows.slice(-recent.length));
  env.reset();
  assert.deepEqual(env.replay().camera.rows, run.camera.rows.slice(0, 1));
  assert.deepEqual(env.replay().boosterStates, [[0, 0, 0, 0, 0]]);
});

test('历史姿态中的氮气状态扩展视场，喷射结束后平滑恢复，倒带可重复定位', async () => {
  const poses = [];
  for (let t = 0; t <= 8000; t += 16)
    poses.push([t, 0, t / 100, 0, 1, 0, 0, 0, t >= 1024 && t < 4224 ? 1 : 0]);
  const track = await cameraFromPoses(poses);
  const fov = t => cameraAt(track, t).horizontalFov;
  assert.equal(fov(0), fov(1000));
  assert.ok(fov(1500) > fov(1000) && fov(4200) - fov(1000) > 25);
  assert.ok(fov(4600) < fov(4200) && fov(7900) < fov(4600));
  assert.equal(fov(8000), track.rows.at(-1)[8]);
  assert.equal(cameraAt(track, -1), null);
  const replayed = cameraAt(track, 1507);
  cameraAt(track, 7500);
  assert.deepEqual(cameraAt(track, 1507), replayed);
});

test('滚动角在整圈边界连续，前轮、方向盘与四轮悬挂使用各自的量', async () => {
  const { wheelRecorder } = await import('../src/rendering/wheel-motion.mjs');
  const { wheelsAt, poseWheel } = await import('../src/rendering/replay-wheels.mjs');
  const { KARTSIM } = await import('../src/config.mjs');
  const { pathToFileURL } = await import('node:url');
  const { T2: Group } = await import(pathToFileURL(KARTSIM + '/client/src/generated/vendor.js'));
  const wheels = wheelRecorder(), spec = { fixed: false, ignoreSteer: false };
  const state = { vx: 0, vy: 0, vz: -80, steering: -0.12, wheelCompression: [0, 0.46, 0.54, 1] };
  for (let t = 0; t <= 3200; t += 16) wheels.update(t, state);
  const run = { wheels: wheels.snapshot(true) };
  const recent = { wheels: wheels.snapshot(false) };
  for (const t of [0, 75, 80, 2307, 3200]) {
    const view = wheelsAt(run, t, spec);
    assert.ok(Math.abs(view.roll - t * 0.08) < 0.0001);
    assert.deepEqual(view.travel, [-0.1, -0.04, 0.04, 0.1]);
    for (let slot = 0; slot <= 4; slot++) {
      const part = new Group();
      poseWheel(part, { slot }, view);
      assert.equal(part.rotation.z, slot < 3 ? -0.36 : 0);
      assert.equal(part.rotation.x, slot ? view.roll : 0);
      assert.equal(part.position.z, slot ? view.travel[slot - 1] : 0);
    }
    if (t > 1200) assert.deepEqual(view, wheelsAt(recent, t, spec));
  }
  const fixed = wheelsAt(run, 1904, { fixed: true, ignoreSteer: true });
  assert.deepEqual(fixed.travel, [0, 0, 0, 0]);
  assert.equal(fixed.steer, 0);
});

test('历史录像以轨迹距离和已执行的转向重建轮胎，停下或来回拖动不会积累旋转', async () => {
  const { wheelsAt } = await import('../src/rendering/replay-wheels.mjs');
  const spec = { maxSteerDeg: 10, steerConstraint: 25 };
  const frames = [[0, 0, 0, 0, 0, 0], [200, 3, 4, 0, 90, 1], [400, 3, 4, 0, 0, 2]];
  const run = { frames, poses: [[0, 0, 0, 0, 1, 0, 0, 0, 0], [200, 3, 4, 0, 1, 0, 0, 0, 0],
    [400, 3, 4, 0, 1, 0, 0, 0, 0]], controls: { samples: [[0, 200, 1], [200, 400, 2]] } };
  for (const r of [run, { frames }]) {
    const right = wheelsAt(r, 200, spec), left = wheelsAt(r, 400, spec);
    assert.ok(right.steer < 0 && left.steer > 0);
    assert.equal(right.roll, 5);
    assert.equal(left.roll, 5);
    assert.deepEqual(wheelsAt(r, 200, spec), right);
    assert.equal(wheelsAt(r, 100, spec).roll, 2.5);
    assert.deepEqual(left.travel, [0, 0, 0, 0]);
  }
  const video = { ...run, controls: { ...run.controls, source: 'video-hud',
    definitions: [{ steer: 0 }, { steer: 1, forward: 1 }, { steer: -1, forward: 1 }] } };
  assert.equal(wheelsAt(video, 200, spec).steer, wheelsAt(run, 200, spec).steer);
  assert.equal(wheelsAt(video, 400, spec).steer, wheelsAt(run, 400, spec).steer);
});

test('高速气流按原版车速档位发射；实时窗口、暂停和倒带恢复同一批粒子', async () => {
  const { KartAirEffect } = await import('../../../KartSim/client/src/generated/vehicle.js?race-air');
  const { rP: ClientRandom } = await import('../../../KartSim/client/src/generated/world.js');
  const { a5: Camera, H: Vector3, s5: Quaternion } = await import('../../../KartSim/client/src/generated/vendor.js');
  const { airRecorder, replayAir } = await import('../src/rendering/replay-air.mjs');
  const camera = new Camera(), inverse = new Quaternion(), velocity = new Vector3();
  const original = new KartAirEffect(new ClientRandom(1), null), recorder = airRecorder();
  const playback = replayAir(null), partial = replayAir(null);
  const history = new Map();
  const geometry = obj => {
    const g = obj.geometry, n = g.drawRange.count;
    return { pos: g.getAttribute('position').array.slice(0, n * 3), uv: g.getAttribute('uv').array.slice(0, n * 2) };
  };
  for (let time = 0; time <= 5920; time += 16) {
    const speed = time < 640 || (time >= 4480 && time < 4800) ? 170 : (time < 3000 ? 220 : 405);
    camera.rotation.set(0.06, time * 0.0008, 0);
    velocity.set(5 + 30 * Math.sin(time / 900), 0.7, 60 * Math.cos(time / 900));
    original.update(10000 + time, speed, velocity, camera, true);
    recorder.update(time, speed, velocity, () => inverse.copy(camera.quaternion).invert());
    if (time % 160 !== 0) continue;
    const full = { artifactId: 'full', air: recorder.snapshot(true) };
    playback.draw(full, time, camera);
    const actual = geometry(playback.object), native = geometry(original.object);
    assert.equal(actual.pos.length, native.pos.length);
    assert.deepEqual(actual.uv, native.uv);
    let max = 0;
    for (let i = 0; i < actual.pos.length; i++) max = Math.max(max, Math.abs(actual.pos[i] - native.pos[i]));
    assert.ok(max < 0.008, 'camera-relative vertex error ' + max);
    if (speed === 170) assert.equal(actual.pos.length, 0);
    if (time === 1600) assert.ok(actual.pos.length > 0);
    history.set(time, actual);
    const live = { liveId: 'live', air: recorder.snapshot(false) };
    partial.draw(live, time, camera);
    assert.deepEqual(geometry(partial.object), actual);
    if (time >= 3200) {
      const cold = replayAir(null), earlier = time - 640;
      cold.draw(live, earlier, camera);
      assert.deepEqual(geometry(cold.object), history.get(earlier));
      cold.object.geometry.dispose(); cold.object.material.dispose();
    }
  }
  const run = { artifactId: 'full', air: recorder.snapshot(true) };
  for (const t of [4800, 960, 4000, 4000, 160, 5760]) {
    playback.draw(run, t, camera);
    assert.deepEqual(geometry(playback.object), history.get(t));
  }
});

test('氮气库存随物理步跳变，实时窗口保留进入时的状态，倒带和旧录像读取对应时刻', () => {
  const recorder = nitroRecorder();
  let slots = [-1, -1], gauge = 0.75;
  const car = { timeAttackSpeedSlots: () => slots, mainGaugeRatio: () => gauge };
  for (const t of [0, 16]) recorder.sample(t, car);
  slots = [6, -1]; gauge = 0; recorder.sample(32, car);
  slots = [6, 6]; recorder.sample(80, car);
  slots = [6, -1]; recorder.sample(96, car);
  slots = [-1, -1]; recorder.sample(2208, car);
  const rows = recorder.snapshot(true);
  assert.deepEqual(rows, [[0, 0, 75, [-1,-1]], [32, 1, 0, [6,-1]], [80, 2, 0, [6,6]], [96, 1, 0, [6,-1]], [2208, 0, 0, [-1,-1]]]);
  const live = recorder.snapshot(false, 2208);
  assert.deepEqual(live, rows.slice(3));
  const frames = [[0, 0, 0, 0, 80, 5, 1, 0.75, 0]], run = { frames, nitroInventory: rows };
  assert.deepEqual([31, 32, 80, 96, 2208, 80].map(t => vehicleAt(run, t).nitroStock), [0, 1, 2, 1, 0, 2]);
  assert.equal(vehicleAt({ frames, nitroInventory: live }, 2207).nitroStock, 1);
  assert.equal(vehicleAt(run, 32).nitroCharge, 0);
  assert.equal(vehicleAt({ frames }, 16).nitroStock, null);
  const historical = { frames, decisions: [{ timeMs: 0, endMs: 64, observation: [0, 0, 0, 0.75, 2/3] }] };
  assert.equal(vehicleAt(historical, 16).nitroStock, 2);
  assert.equal(vehicleAt(historical, 64).nitroStock, null);
  assert.equal(vehicleAt({ frames: [[...frames[0], 1]], columns: [...Array(9), 'nitroStock'] }, 16).nitroStock, 1);
});

test('逐槽记录保留库存数相同的换位与普通、团队氮气的变化', () => {
  const slots = [6, -1], recorder = nitroRecorder();
  const vehicle = { timeAttackSpeedSlots: () => slots, mainGaugeRatio: () => 0 };
  recorder.sample(0, vehicle);
  slots.reverse(); recorder.sample(16, vehicle);
  slots[1] = 14; recorder.sample(32, vehicle); recorder.sample(48, vehicle);
  const rows = recorder.snapshot(true);
  assert.deepEqual(rows.map(row => row[3]), [[6,-1],[-1,6],[-1,14]]);
  const replay = { frames: [[0,0,0,0,0,0,1]], nitroInventory: rows };
  assert.deepEqual([32,0,16].map(t => vehicleAt(replay, t).nitroSlots), [[-1,14],[6,-1],[-1,6]]);
  assert.equal(vehicleAt({ ...replay, nitroInventory: [[0,1,0]] }, 0).nitroSlots, null);
});

test('视频集气读数按帧切换，保留入库后的表显回落和未测量值', () => {
  const run = {
    columns: [...Array(9), 'nitroStock', 'displayChargePct'],
    frames: [[0, 0, 0], [33, 1, 100], [67, 1, 96], [100, 0, null]].map(([t, stock, pct]) =>
      [t, 0, 0, 0, 100, 0, 1, null, null, stock, pct]),
  };
  for (const [t, stock, pct] of [[-1, null, null], [32, 0, 0], [33, 1, 100],
    [66, 1, 100], [67, 1, 96], [101, 0, null], [33, 1, 100]]) {
    const car = vehicleAt(run, t);
    assert.deepEqual([car.nitroStock, car.displayChargePct, car.nitroCharge], [stock, pct, null]);
  }
});

test('充能在独立的时间点启停，拖回同一时刻读取原始触发时间', () => {
  const run = { frames: [[0, 0, 0, 0, 0, 0, 1]], chargerStates: [[0, 0], [36400, 3750], [40150, 0]] };
  for (const [ms, expected] of [[36399, [0, 0]], [36400, [36400, 3750]], [40149, [36400, 3750]],
    [40150, [40150, 0]], [37000, [36400, 3750]]])
    assert.deepEqual(vehicleAt(run, ms).chargerState, expected);
  delete run.chargerStates;
  assert.equal(vehicleAt(run, 37000).chargerState, undefined);
});

test('EX 在放氮切段时保留开始时刻，支持倒带和仅有姿态的 KSV', () => {
  const poses = [[0, 0, 0, 0, 1, 0, 0, 0, 0], [100, 0, 0, 0, 1, 0, 0, 0, 32769],
    [120, 0, 0, 0, 1, 0, 0, 0, 40961], [200, 0, 0, 0, 1, 0, 0, 0, 8193]];
  const run = { frames: [[0,0,0,0,0,0,1]], poses, result: { timeMs: 300 },
    exceedGauge: [[0, 20], [125, 15], [195, 0]] };
  assert.deepEqual(driveEffectRanges(run).exceed, [[100, 200]]);
  for (const [t, start, pct] of [[200, null, 0], [140, 100, 15], [100, 100, 20], [99, null, 20]]) {
    const car = vehicleAt(run, t);
    assert.equal(car.exceedStartMs, start);
    assert.equal(car.exceedPct, pct);
  }
});

test('历史按键重建库存、悬挂和漂移记录，只采用逐帧吻合的轨迹', async () => {
  const config = validateConfig({});
  const env = await createRecordedEnvironment(config);
  env.reset(0.25);
  for (let n = 0; n < 100; n++) env.step(n < 80 ? 0 : 3);
  const run = env.replay();
  assert.ok(run.nitroInventory.length > 1);
  const { wheels, driftInputs, nitroInventory, camera, air, blurTransitions, boosterStates, chargerStates, exceedGauge, ...historical } = run;
  const restored = await restoreReplayReadings(historical, config);
  assert.deepEqual(restored.nitroInventory, nitroInventory);
  assert.deepEqual(restored.wheels, wheels);
  assert.ok(driftInputs.length);
  assert.deepEqual(restored.driftInputs, driftInputs);
  assert.deepEqual(restored.camera, camera);
  assert.deepEqual(restored.air, air);
  assert.deepEqual(restored.blurTransitions, blurTransitions);
  assert.deepEqual(restored.boosterStates, boosterStates);
  assert.deepEqual(restored.chargerStates, chargerStates);
  assert.deepEqual(restored.exceedGauge, exceedGauge);
  run.poses[3][2] += 1;
  assert.equal(await restoreNitro(run, config), null);
});

test('漂移轮迹和粒子随姿态标记出现，可以倒带和同时播放氮气', async () => {
  const { driftPlayback } = await import('../src/rendering/replay-drift.mjs');
  const { KartDriftEffect, ClientRandom } = await import('../../../KartSim/client/src/generated/vehicle.js?race-air');
  const setup = { width: 0.4, sources: [{ x: -0.6, y: 0.8 }, { x: 0.6, y: 0.8 }] };
  const fx = new KartDriftEffect(new ClientRandom(1), setup, null, null, null, null, null, null);
  const playback = driftPlayback(fx), track = { rayQuery: p => ({ point: { ...p, y: 0 } }) };
  const poses = Array.from({ length: 25 }, (_, i) => [i * 32, 0, 2 * i, 0.2, 1, 0, 0, 0, i >= 4 && i < 20 ? 129 : 0]);
  const run = { poses, frames: [[0, 0, 0, 0.2, 225, 0, 1, 0, 0]] };
  function vertices(mesh) {
    const geo = mesh.geometry;
    return Array.from(geo.getAttribute('position').array.slice(0, 3 * geo.drawRange.count));
  }
  for (const t of [0, 96, 160, 320, 448]) playback.draw(run, t, track);
  const skid = vertices(fx.skidMesh), particles = vertices(fx.driftMesh);
  assert.ok(skid.length && particles.length);
  const airborne = { ...run, videoCues: { airborne: [[224, 448]] } };
  playback.draw(airborne, 320, track);
  assert.ok(fx.activeSkids.every(path => !path));
  assert.equal(fx.finishedSkids.length, 2);
  const stopped = vertices(fx.skidMesh);
  playback.draw(airborne, 416, track);
  assert.deepEqual(vertices(fx.skidMesh), stopped);
  playback.draw(airborne, 448, track);
  assert.ok(fx.activeSkids.every(Boolean));
  const car = vehicleAt(run, 448);
  assert.equal(car.drifting, true);
  assert.equal(car.driftStartMs, 128);
  assert.equal(car.effect, 'nitro');
  // An overlapping live update may have lost the onset, even while the slide continues.
  const clipped = { ...run, liveId: 'same-lap', poses: poses.slice(8) };
  assert.equal(vehicleAt(clipped, 448).drifting, true);
  assert.equal(vehicleAt(clipped, 448).driftStartMs, null);
  assert.equal(vehicleAt(run, 640).driftStartMs, null);
  playback.draw(run, 96, track);
  assert.equal(vertices(fx.skidMesh).length + vertices(fx.driftMesh).length, 0);
  assert.equal(vehicleAt(run, 96).drifting, false);
  playback.draw(run, 448, track);
  assert.deepEqual(vertices(fx.skidMesh), skid);
  assert.deepEqual(vertices(fx.driftMesh), particles);
  playback.draw({ ...run, appearance: { skidTintLinear: 0.05 } }, 448, track);
  assert.deepEqual(fx.skidMesh.material.color.toArray(), [0.05, 0.05, 0.05]);
  assert.deepEqual(fx.driftMesh.material.color.toArray(), [1, 1, 1]);
  const sparks = fx.particles.map(p => p.renderScale);
  const small = { ...run, appearance: { driftSparkScale: 0.6 } };
  playback.draw(small, 448, track);
  assert.deepEqual(vertices(fx.skidMesh), skid);
  assert.equal(fx.particles.length, sparks.length);
  assert.ok(fx.particles.every((p, i) => Math.abs(p.renderScale - 0.6 * sparks[i]) < 1e-6));
  const smallGeometry = vertices(fx.driftMesh);
  playback.draw(small, 96, track);
  playback.draw(small, 448, track);
  assert.deepEqual(vertices(fx.driftMesh), smallGeometry);
  playback.draw(run, 448, track);
  assert.deepEqual(vertices(fx.driftMesh), particles);
  assert.deepEqual(fx.skidMesh.material.color.toArray(), [1, 1, 1]);
});

test('侧滑中的两条轮迹和粒子与直接读取物理状态的客户端几何一致', async () => {
  const { driftPlayback } = await import('../src/rendering/replay-drift.mjs');
  const { KartDriftEffect, ClientRandom } = await import('../../../KartSim/client/src/generated/vehicle.js?race-air');
  const setup = { width: 0.4, sources: [{ x: -0.6, y: 0.8 }, { x: 0.6, y: 0.8 }] };
  const effect = () => new KartDriftEffect(new ClientRandom(1), setup, null, null, null, null, null, null);
  const env = await createRecordedEnvironment(validateConfig({ trackId: 'village_R01', vehicleId: 1587 }));
  const native = effect(), restored = effect(), replay = driftPlayback(restored);
  let maxSlide = 0;
  const record = env.recordPose;
  env.recordPose = () => {
    record();
    const frame = env.vehicle.driftVisualRuntime();
    if (frame.active) maxSlide = Math.max(maxSlide, Math.hypot(frame.forward.x - frame.presentationForward.x,
      frame.forward.z - frame.presentationForward.z));
    native.update(10000 + env.elapsed, frame, env.world, true);
  };
  for (let i = 0; i < 85; i++) env.step(i < 75 ? 0 : 3);
  const run = env.replay();
  assert.ok(maxSlide > 0.15);
  assert.ok(run.driftInputs.length < run.poses.length / 2);
  assert.deepEqual(env.replay(false).driftInputs, run.driftInputs.filter(r => r[0] >= env.elapsed - 2048));
  replay.draw(run, env.elapsed, env.world);
  for (const key of ['skidMesh', 'driftMesh']) {
    const expected = native[key].geometry, actual = restored[key].geometry;
    assert.ok(expected.drawRange.count > 0);
    assert.equal(actual.drawRange.count, expected.drawRange.count);
    const a = actual.attributes.position.array, b = expected.attributes.position.array;
    for (let i = 0; i < 3 * expected.drawRange.count; i++) assert.ok(Math.abs(a[i] - b[i]) < 0.0002,
      key + ' coordinate ' + i + ': replay ' + a[i] + ', client ' + b[i]);
  }
  env.reset();
  assert.equal(env.replay().driftInputs.length, 0);
});

test('接地、单侧后轮悬挂和滑面分别控制漂移粒子与轮迹', async () => {
  const { driftPlayback, driftRecorder } = await import('../src/rendering/replay-drift.mjs');
  const { KartDriftEffect, ClientRandom } = await import('../../../KartSim/client/src/generated/vehicle.js?race-air');
  const setup = { width: 0.4, sources: [{ x: -0.6, y: 0.8 }, { x: 0.6, y: 0.8 }] };
  const effect = new KartDriftEffect(new ClientRandom(1), setup, null, null, null, null, null, null);
  const replay = driftPlayback(effect), record = driftRecorder();
  const view = { active: true, contact: false, motionMode: 0, speedKmh: 70, forwardSpeed: 15,
    presentationForward: { x: 0.6, y: 0, z: 0.8 }, rearWheelCompression: [0.2, 0.5], wheelCompressionBaseline: 0.5 };
  record.update(0, view);
  record.update(16, { ...view, contact: true });
  record.update(32, { ...view, obstacleWheelHit: true });
  record.update(48, { ...view, active: false, roadSurface: 'slip' });
  const poses = [0, 16, 32, 48].map(t => [t, 0, t / 40, 0.2, 1, 0, 0, 0, t < 48 ? 128 : 0]);
  const run = { poses, driftInputs: record.snapshot(true) }, track = { rayQuery: p => ({ point: { ...p, y: 0 } }) };
  replay.draw(run, 0, track);
  assert.deepEqual(effect.activeSkids.map(Boolean), [false, true]);
  assert.equal(effect.particles.length, 0);
  replay.draw(run, 16, track);
  assert.equal(effect.particles.length, 2);
  replay.draw(run, 32, track);
  assert.deepEqual(effect.activeSkids.map(Boolean), [false, false]);
  replay.draw(run, 48, track);
  assert.equal(effect.driftMode, 1);
  assert.ok(effect.drift2Particles.length > 0);
});

test('尾灯拖影使用车型挂点和原始颜色，启停、慢放与倒带共用回放时钟', async () => {
  const { loadTailLamps } = await import('../src/rendering/replay-tail-lamps.mjs');
  const { Z9: Camera, T2: Object3D } = await import('../../../KartSim/client/src/generated/vendor.js');
  const matrix = x => {
    const node = new Object3D();
    node.position.x = x; node.updateMatrix();
    return node.matrix.toArray();
  };
  const attachments = [];
  attachments[14] = 'left'; attachments[15] = 'right';
  const fixture = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGP4DwQACfsD/fteaysAAAAASUVORK5CYII=';
  const lamps = await loadTailLamps({ attachments, anchor: matrix(0),
    mounts: { left: matrix(-0.3), right: matrix(0.3) }, tailLampSize: 0.2,
    tailLampColorSource: '0 255 100 100', shortTrailTailLampSize: 0 }, () => fixture);
  const camera = new Camera(); camera.position.set(0, 2, -4);
  const poses = Array.from({ length: 51 }, (_, i) => [i * 16, 0, i, 1, 1, 0, 0, 0, 0]);
  const states = [[0, 2], [64, 3], [240, 2], [496, 0], [544, 3], [672, 0], [672, 3]];
  function visibleGeometry(time, modelOffsetY = 0) {
    lamps.draw(poses, states, time, camera, modelOffsetY);
    return lamps.object.visible ? lamps.object.children.filter(child => child.visible).map(mesh => {
      const vertices = mesh.geometry.drawRange.count / 3 + 2;
      return Array.from(mesh.geometry.getAttribute('position').array.slice(0, 3 * vertices));
    }) : [];
  }
  assert.equal(visibleGeometry(163).length, 0);
  const trail = visibleGeometry(320);
  assert.equal(trail.length, 2);
  for (const [ribbons, expectedHeight] of [[trail, 1], [visibleGeometry(320, -0.14), 0.86]]) {
    for (const positions of ribbons) {
      for (let i = 1; i < positions.length; i += 6)
        assert.ok(Math.abs((positions[i] + positions[i + 3]) / 2 - expectedHeight) < 1e-5);
    }
  }
  assert.ok(Math.abs(trail[0][0] - trail[1][0]) > 0.4);
  assert.ok(Math.max(...trail[0].filter((_, i) => i % 3 === 2)) -
    Math.min(...trail[0].filter((_, i) => i % 3 === 2)) >= 4);
  assert.deepEqual(Array.from(lamps.object.children[0].geometry.getAttribute('color').array.slice(0, 4)),
    [1, Math.fround(100 / 255), Math.fround(100 / 255), 1]);
  assert.equal(visibleGeometry(496).length, 0);
  assert.equal(visibleGeometry(669).length, 2);
  assert.equal(visibleGeometry(720).length, 0);
  assert.deepEqual(visibleGeometry(320), trail);
});

test('氮气动感模糊按物理状态和表速启停，重复帧、倒带和窗口切换保留过渡', async () => {
  const { blurRecorder, blurPlayback } = await import('../src/rendering/replay-blur.mjs');
  const log = blurRecorder();
  for (const row of [[0,0,160],[16,3,150],[32,3,150],[48,3,151],[64,3,150],[80,3,149],[96,0,149]]) log.update(...row);
  const transitions = log.snapshot(true);
  assert.deepEqual(transitions, [[48,1,48],[80,0,-388]]);
  assert.deepEqual(log.snapshot(false,3000), [transitions[1]]);
  const states = [];
  const effect = { reset() { states.push('reset'); }, render(_, now) { states.push([now,this.enabled,this.transitionStartMs]); } };
  const draw = blurPlayback(effect), run = { liveId:'session', blurTransitions: transitions };
  draw(null,run,[],64,true); draw(null,run,[],64,true); draw(null,run,[],96,true);
  draw(null,run,[],20,true); draw(null,run,[],64,true); draw(null,run,[],64,false);
  assert.deepEqual(states,['reset',[10064,true,10048],[10064,true,10048],[10096,false,9612],
    'reset',[10064,true,10048],'reset']);
});

test('普通喷射和双重加速的两个声音与客户端逐次切换一致，倒带保留各自的起点', async () => {
  const { KartAudioRuntime } = await import('../../../KartSim/client/src/vehicle/kart-audio-runtime.ts');
  const { boostSoundRecorder, boostSoundAt } = await import('../public/boost-audio.js');
  let now = 0;
  const node = () => ({ start() { this.startedAt = now; }, stop() {}, disconnect() {} });
  const native = Object.assign(Object.create(KartAudioRuntime.prototype), {
    context: { createBufferSource: node, createGain: node }, ops: { route() {} },
    state: 0, dualBoosterState: 0, dualSourceMode: 0, dualBooster: 'dualBooster',
    dualBoosterReady: 'dualBoosterReady', stateBuffers: new Map([[2,'boosterDrift'],[3,'booster'],[4,'booster']]),
  });
  const recorder = boostSoundRecorder(), edges = [[0,0,0],[16,2,0],[32,3,2],[48,3,8],
    [64,3,6],[80,3,6],[96,10,5],[112,3,4],[128,4,2],[144,0,0]];
  for (const [time,state,dual] of edges) {
    now = time;
    native.setState(state,dual); recorder.update(time,state,dual);
    const r = recorder.snapshot(true).at(-1);
    for (const [i,source] of [[1,native.stateSource],[3,native.dualSource]]) {
      assert.equal(r?.[i] ?? null, source?.buffer ?? null);
      if (source) assert.equal(r[i+1], source.startedAt);
    }
  }
  const run = { boostSounds:recorder.snapshot(true) };
  for (const t of [112,96,80,64,48,16])
    assert.deepEqual(boostSoundAt(run,[],t),run.boostSounds.findLast(r=>r[0]<=t));
  const legacy = {}, states = [[0,0,0],[32,3,0],[64,3,1],[96,10,3],[112,3,0]];
  assert.equal(boostSoundAt(legacy,states,80)[3],null);
  assert.deepEqual(boostSoundAt(legacy,states,112),[112,'booster',32,null,112]);
});

test('双重加速准备窗口保留本罐点火时间，按物理状态切换并支持倒带', async () => {
  const { dualStageAt, effectCaption } = await import('../public/telemetry-scene.js');
  const r = { poses:[[0,0,0,0,1,0,0,0,0]], frames:[[0,0,0,0,150,0,1]],
    boosterStates:[[0,0,0],[16,3,0],[32,3,1],[48,10,3],[80,0,3],[96,3,3],[128,3,1],[144,3,0],[160,0,0]] };
  const ready = {kind:'ready',start:32,ignition:16,ready:32};
  const active = {kind:'dual',start:48,ignition:16,ready:32};
  assert.deepEqual([31,32,47,48,79,80,96,128,144,48,32].map(t=>dualStageAt(r,t)),
    [null,ready,ready,active,active,null,null,{kind:'ready',start:128,ignition:96,ready:128},null,active,ready]);
  assert.match(effectCaption(vehicleAt(r,32)),/氮气喷射 · 双重加速准备窗口/);
  assert.equal(effectCaption(vehicleAt(r,48)),'双重加速');
  assert.deepEqual(effectTimeline(r).missedDual,[[144,{kind:'missed',start:144,ignition:96,ready:128}]]);
  const clipped = { ...r, liveId:'clip', boosterStates:[[96,10,3],[128,0,0]] };
  assert.deepEqual(dualStageAt(clipped,100),{kind:'dual',start:null,ignition:null,ready:null});
  assert.equal(dualStageAt({frames:r.frames},48),null);
});

test('双重加速窗口保存原始倒计时并区分松油门、低速和未测量的退出原因', async () => {
  const { dualWindowRecorder } = await import('../src/dual-window.mjs');
  const { dualWindowFeedback } = await import('../public/decision-panel.js');
  let state = 3, mode = 1, remaining = 101, speed = 216.675, code = 6;
  const vehicle = { tuning:{dualTransLowSpeed:100}, audioState:()=>state, dualBoosterMode:()=>mode,
    displaySpeedKmh:()=>speed, dualBoosterReadyRemainingMs:()=>remaining, dualBoosterState:()=>code,
    handleDrivingCommand(command) { if (command.kind === 'forward-up') state = 0; } };
  const r = dualWindowRecorder(vehicle);
  observeDrivingCommands(vehicle, (_cmd,_use,released) => { if (released) r.release(60992); });
  r.sample(60992); vehicle.handleDrivingCommand({kind:'forward-up'},{}); mode=0; speed=214.081; remaining=0; code=0;
  r.sample(61008);r.sample(61024);
  const run={dualWindow:r.snapshot(true)}, ready={kind:'ready'}, missed={kind:'missed',start:61008};
  assert.equal(run.dualWindow.rows.length,2);
  assert.equal(dualWindowFeedback(run,ready,61007),'窗口余 101 ms · 判定车速 216.7 km/h，门槛 100 km/h');
  assert.equal(dualWindowFeedback(run,missed,61200),'60.992 秒松油门，中止喷射 · 上一物理帧窗口余 101 ms · 判定车速 214.1 km/h，门槛 100 km/h');
  assert.equal(dualWindowFeedback({},missed,61200),'');
  assert.equal(dualWindowFeedback(run,{kind:'missed',start:61024},61024),'');
  assert.equal(dualWindowFeedback(run,ready,61008),'');
  mode=1;state=3;speed=102;code=6;remaining=53;r.sample(70400);
  mode=0;speed=99;code=4;remaining=0;r.sample(70416);
  const low={dualWindow:r.snapshot(false,70416)};
  assert.match(dualWindowFeedback(low,{kind:'missed',start:70416},70416),/^车速低于转换门槛/);
});

test('EX 策略用实车能量屏蔽未就绪动作，记录释放方向和实效，并可更新和加载参数', async () => {
  const { guideAction } = await import('../src/simulator.mjs');
  const { modelInputMask } = await import('../public/reference-map.js');
  assert.throws(() => validateConfig({ vehicleId: 373, exceedPolicy: true }), /EX/);
  const config = validateConfig({ exceedPolicy: true, vehicleId: 1587, epochs: 1 });
  const env = await createRecordedEnvironment(config);
  const policy = new Policy(config);
  try {
    let obs = env.reset();
    assert.equal(obs.length, 33);
    env.drive(policy, obs, true, 0, 0);
    const first = env.replay(false).decisions[0];
    assert.deepEqual(first.probabilities.slice(12), [0, 0, 0]);
    obs = env.observe();
    while (!obs[29] && !env.done) obs = env.step(0).observation;
    assert.equal(obs[29], 1);
    assert.ok(obs[28] >= 0.2);
    obs[31] = 1;
    const guided = guideAction(obs);
    assert.ok(guided >= 12);
    const { decision, transition } = env.drive(policy, obs, true, 1, 0);
    assert.equal(decision.action, guided);
    const run = env.replay(), d = run.decisions.at(-1);
    assert.equal(d.probabilities.length, 15);
    assert.equal(run.controls.commands.at(-1).kind, 'instant-acceleration');
    assert.ok(run.poses.at(-1)[8] & 32768);
    assert.ok(modelInputMask(run, d.timeMs) & 64);
    assert.deepEqual(transition.observation.slice(29, 31), [0, 1]);
    assert.ok(Number.isFinite(policy.update([{ observation: obs, ...decision, reward: transition.reward, done: true }], 0).loss));
    const ck = await policy.serialize();
    assert.throws(() => new Policy(validateConfig({ vehicleId: 1587 }), ck), /尺寸/);
    const restored = new Policy(config, ck);
    try { assert.deepEqual(restored.predict(obs, true), policy.predict(obs, true)); } finally { restored.dispose(); }
  } finally { policy.dispose(); }
});

test('EX 提示随绝对训练步数渐退，采样、概率记录和更新共享实际输入', async () => {
  const { decisionObservation, exceedHintRate } = await import('../src/policy.mjs');
  const { guideAction } = await import('../src/simulator.mjs');
  const config = { ...validateConfig({ vehicleId: 1587, exceedPolicy: true }), exceedFadeSteps: 100 };
  assert.throws(() => validateConfig(config), /学习录像/);
  const env = await createRecordedEnvironment(config), policy = new Policy(config);
  try {
    const raw = env.reset();
    raw[29] = raw[31] = 1; raw[32] = 0.9;
    assert.equal(decisionObservation(raw, config, 0, false), raw);
    assert.equal(exceedHintRate(config, 50, false), 0.5);
    assert.deepEqual(decisionObservation(raw, config, 100, false).slice(31), [0, -1]);
    assert.deepEqual(decisionObservation(raw, config, 0, true).slice(31), [0, -1]);
    const expected = policy.predict(raw, true);
    const { decision, observation } = env.drive(policy, raw, true, 0, 0);
    assert.deepEqual(decision, expected);
    const d = env.replay().decisions[0];
    assert.equal(d.referenceHadExceedCue, true);
    assert.equal(d.exceedHintRate, 0);
    assert.deepEqual(observation, d.observation);
    assert.deepEqual(d.observation.slice(31), [0, -1]);
    assert.equal(d.guide, guideAction(observation));
    assert.ok(d.guide < 12);
    assert.deepEqual(raw.slice(31), [1, 0.9]);
    assert.deepEqual(policy.predict(raw, true), policy.predict(observation, true));
  } finally { policy.dispose(); }
});
