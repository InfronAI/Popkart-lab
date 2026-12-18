// Export the observations and exact ordered keyboard edges of a stock 8 ms run.
// Run from the repository root with node bin/lab.mjs export-highway-guide <stem>.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createWr1636Session } from '../core/wr1636-runtime.mjs';

const base = process.argv[2];
if (!base || base === '--help') {
  console.log('Usage: node bin/lab.mjs export-highway-guide results/.../v59-windows-65i-90224');
  process.exit(base ? 0 : 1);
}
const input = readFileSync(base + '.trajectory.json');
const { ticks, tickMs, vehicleId, trackId, speed, laps, dualBoostAuto } = JSON.parse(input);
const { summary: expected } = JSON.parse(readFileSync(base + '.json'));
assert.deepEqual([tickMs, vehicleId, trackId, speed, laps, dualBoostAuto], [8, 1636, 'village_R01', 7, 2, false]);
assert.equal(expected.parityEndPosDiffM, 0);
const session = await createWr1636Session({ vehicleId, tickMs, recordEdges: false });
const v = session.vehicle, samples = [], events = [], changes = {};
const tenths = n => Math.round(n * 10);
const keyBits = [4, 8, 1, 2, 16, 32, 0, 0, 64];
let mask = 0, stock = 0, used = 0, short = 0, mode = 0, ex = false, ground = true, drift = false;
for (const [i, row] of ticks.entries()) {
  assert.equal(row.timeMs, i * tickMs);
  if (row.edges.length) changes[i] = row.edges.map(({action, down}) => {
    const bit = keyBits[action];
    assert.ok(bit);
    mask = down ? mask | bit : mask & ~bit;
    return down ? bit : -bit;
  });
  const r = session.stepEdges(row.edges);
  const { body, runtime: rt } = v;
  const { x: vx, z: vz } = body.linearVelocity, { x: fx, z: fz } = body.forward;
  const slip = Math.atan2(vx * fz - vz * fx, vx * fx + vz * fz) * 180 / Math.PI;
  const count = v.timeAttackSpeedSlots().filter(n => n === 6).length;
  const spent = rt.resultBoosterCount - used;
  const onRoad = !!v.wheels.grounded, sliding = !!rt.activeDrift, accelerating = !!rt.instantAccelerationActive;
  const event = (type, value = 1) => events.push([i, type, value]);
  if (count + spent > stock) event('gain', count + spent - stock);
  if (spent) event('nitro', spent);
  if (rt.driftLifecycleB44 > short && rt.physicsState === 2) event('short');
  if (accelerating && !ex) event('ex');
  if (rt.physicsState === 10 && mode !== 10) event('dual');
  if (onRoad !== ground) event(onRoad ? 'land' : 'jump');
  if (sliding !== drift) event(sliding ? 'drift' : 'grip');
  const flags = +sliding | (+!onRoad << 1) | (+accelerating << 2) | (+!!rt.chargerActive << 3);
  samples.push([tenths(body.position.x), tenths(body.position.z), tenths(r.speedKmh),
    tenths(slip), tenths(r.distance), count, mask, rt.physicsState, flags]);
  stock = count; used = rt.resultBoosterCount; short = rt.driftLifecycleB44;
  mode = rt.physicsState; ex = accelerating; ground = onRoad; drift = sliding;
  assert.equal(r.finished, i === ticks.length - 1);
}
const summary = session.summary();
for (const key of ['finishMs', 'lap1Ms', 'lap2Ms', 'hardCrashes', 'autoResets', 'wallEvents', 'physicsProfile'])
  assert.deepEqual(summary[key], expected[key], key);
for (const hit of summary.wallEvents) events.push([hit.tick, hit.graze ? 'graze' : 'crash', hit.speedDrop]);
events.sort((a, b) => a[0] - b[0]);
const data = { sourceSHA256: createHash('sha256').update(input).digest('hex'), summary: expected,
  columns: ['x10','z10','kmh10','slip10','distance10','stock','mask','mode','flags'], samples, changes, events };
writeFileSync(base + '.guide.json', JSON.stringify(data) + '\n');
console.log(samples.length, 'steps,', events.length, 'events,', summary.finishMs, 'ms');
