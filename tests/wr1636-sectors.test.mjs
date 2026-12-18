import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { crossingAt, decodeWr1636Ticks } from '../experiments/highway/core/wr1636-sectors.mjs';

test('1636 原生输入保留空帧、同帧松按和重复边沿', () => {
  const data = Buffer.alloc(30);
  [2, 3, 0, 0, 0, 3].forEach((n, i) => data.writeInt32LE(n, 4 * i));
  data.set([2, 0, 2, 1, 2, 1], 24);
  const expected = [[], [false, true, true].map(down => ({ action: 2, down }))];
  assert.deepEqual(decodeWr1636Ticks(data), expected);
  assert.deepEqual(decodeWr1636Ticks(gzipSync(data)), expected);
  assert.throws(() => decodeWr1636Ticks(data.subarray(0, -1)), /length/);
  data.writeInt32LE(2, 12);
  assert.throws(() => decodeWr1636Ticks(data), /offset/);
});

test('1636 分段比较拒绝错误物理口径和错序帧', () => {
  const doc = { vehicleId: 1636, trackId: 'village_R01', speed: 7, laps: 2, tickMs: 8,
    dualBoostAuto: false, startOffset: 0, totalTicks: 1, ticks: [{ tick: 0, edges: [] }] };
  const decode = changes => decodeWr1636Ticks(Buffer.from(JSON.stringify({ ...doc, ...changes })));
  assert.deepEqual(decode({}), [[]]);
  assert.throws(() => decode({ tickMs: 16 }), /tickMs/);
  assert.throws(() => decode({ vehicleId: 1587 }), /vehicleId/);
  assert.throws(() => decode({ ticks: [{ tick: 1, edges: [] }] }), /tick 0/);
});

test('1636 计时线在车体坐标上插值，排除反向、异圈和立交错层', () => {
  const ref = { tick: 10, x: 0, y: 1, z: 2, vx: 50, vz: 0, distance: 100, lap: 1, ms: 88, speedKmh: 180 };
  const a = { ...ref, tick: 9, ms: 80, x: -0.1, z: 4, distance: 80 };
  const b = { ...ref, x: 0.3, z: 4, distance: 111, state: { stock: 1 } };
  const hit = crossingAt(ref, [a, b]);
  assert.equal(hit.savedMs, 6);
  assert.equal(hit.lateralM, -2);
  assert.equal(hit.forwardKmh, 180);
  assert.equal(hit.state.stock, 1);
  assert.equal(crossingAt(ref, [a, ref]).savedMs, 0);
  assert.equal(crossingAt(ref, [b, a]), null);
  assert.equal(crossingAt(ref, [a, { ...b, lap: 2 }]), null);
  assert.equal(crossingAt(ref, [a, b].map(s => ({ ...s, y: 8 }))), null);
});
