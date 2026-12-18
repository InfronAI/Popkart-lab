import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import '../apps/training-lab/src/bootstrap.mjs';

const { createWr1636Session } = await import('../experiments/highway/core/wr1636-runtime.mjs');

test('计时赛只接受 8 ms 和 16 ms 两种原生步长', async () => {
  await assert.rejects(createWr1636Session({ tickMs: 12 }), RangeError);
});

test('按原始步长推进按键，录像姿态和遥测仍按真实毫秒采样', async t => {
  if (!existsSync(new URL('../KartSim/mirror/p3553/track_village_R01.rho', import.meta.url))) {
    return t.skip('未安装城镇高速赛道资源');
  }
  for (const tickMs of [8, 16]) {
    const s = await createWr1636Session({ recordReplay: true, ...(tickMs === 16 ? { tickMs } : {}) });
    for (let ms = 0; ms < 64; ms += tickMs) {
      const r = s.stepEdges(ms ? [] : [{ action: 2, down: true }]);
      assert.equal(r.elapsedMs, ms + tickMs);
    }
    const replay = s.buildWebReplayJson();
    assert.equal(s.summary().tickMs, tickMs);
    assert.equal(replay.signature.tickMs, tickMs);
    assert.equal(replay.controls.tickMs, tickMs);
    assert.equal(s.getRecordedEdgeTicks()[1].timeMs, tickMs);
    assert.deepEqual(replay.poses.map(x => x[0]), [0, 16, 32, 48, 64]);
    assert.deepEqual(replay.frames.map(x => x[0]), [0, 64]);
  }
});
