import test from 'node:test';
import assert from 'node:assert/strict';
import {driftEventTelemetry} from '../experiments/highway/core/i5gs-drift-telemetry.mjs';

test('spatial drift windows use physical tick lengths and the exclusive reference endpoint', () => {
  const times = [0, 16, 32, 48, 56];
  const replay = {
    referenceComparison: {
      hash: 'example:0', points: [[0,0,1000],[10,0,1100]],
      samples: times.map((t,i) => [t,0,i/4,i/2,10+i]),
    },
    poses: times.map((t,i) => [t,0,0,0,1,0,0,0,i>=2 ? 128 : 0]),
  };
  const events = [{event:1,start:1025,end:1075}, {event:2,start:1075,end:1100}, {event:3,start:1200,end:1300}];
  const [a,b,c] = driftEventTelemetry(replay,'example:0',events);
  assert.deepEqual([a.samples,a.firstMs,a.lastMs,a.windowMs,a.visibleMs], [2,16,48,32,16]);
  assert.deepEqual([a.entryKph,a.exitKph,b.visibleMs], [11*3.6,13*3.6,8]);
  assert.deepEqual([a.entryErrorM,b.entryErrorM,c.entryErrorM], [0.5,1.5,null]);
  assert.deepEqual([c.samples,c.entryKph,c.exitKph,c.firstMs,c.lastMs], [0,null,null,null,null]);
  const measured = driftEventTelemetry(replay,'example:0',events,{meanError:true});
  assert.deepEqual(measured.map(window => window.meanErrorM), [0.75,1.5,null]);
  assert.throws(() => driftEventTelemetry(replay,'other:0',events));
});
