import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import '../apps/training-lab/src/bootstrap.mjs';

const { createWr1636Session } = await import('../experiments/highway/core/wr1636-runtime.mjs');

test('Time attack accepts only 8 ms and 16 ms native step', async () => {
  await assert.rejects(createWr1636Session({ tickMs: 12 }), RangeError);
});

test('Key presses advance at native step, recording pose and telemetry still sampled at real milliseconds', async t => {
  if (!existsSync(new URL('../KartSim/mirror/p3553/track_village_R01.rho', import.meta.url))) {
    return t.skip('Village Highway track resource not installed');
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
