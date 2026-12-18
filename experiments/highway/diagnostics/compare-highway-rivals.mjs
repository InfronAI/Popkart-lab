// Replay one KSV / ordered-edge JSON pair per directory, with the source's
// native coordinator cadence. No trajectory state is injected into the race.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { decodeDataset } from '../../../apps/training-lab/src/replays.mjs';
import { createWr1636Session } from '../core/wr1636-runtime.mjs';
import { crossingAt, decodeWr1636Ticks } from '../core/wr1636-sectors.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  reference: { type: 'string' }, trace: { type: 'string' }, help: { type: 'boolean' },
  history: { type: 'string', multiple: true, default: [] },
} });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const round = (_, x) => typeof x === 'number' ? +x.toFixed(6) : x;

function readPair(dir) {
  const files = readdirSync(dir);
  function read(ext) {
    const names = files.filter(name => name.endsWith(ext));
    assert.equal(names.length, 1, dir + ' expected one ' + ext);
    return readFileSync(join(dir, names[0]));
  }
  const input = read('.json'), ksv = decodeDataset(read('.ksv'));
  const { format, timing, race, conversion, ticks } = JSON.parse(input);
  const src = conversion.sourceConfiguration;
  const vehicleId = race.kart.itemId, { tickMs } = timing;
  assert.equal(format, 'kart-ai-live-trajectory-v1');
  assert.deepEqual([race.trackId, src.track, ksv.trackId], Array(3).fill('village_R01'));
  assert.deepEqual([src.speed, ksv.speed, race.laps, ksv.players.length], [7, 7, 2, 1]);
  assert.deepEqual([src.kart, ksv.players[0].kart], [vehicleId, vehicleId]);
  assert.ok([1636, 1587].includes(vehicleId) && [8, 16].includes(tickMs));
  assert.ok(!src.startSlot && !race.dualBoostAuto && !race.flyingPet?.equipped &&
    !src.garageParts?.length && !src.flyingPet && src.personalNitro !== false);
  assert.ok(ticks.length && ticks.every((row, i) => row.tick === i && row.timeMs === i * tickMs &&
    row.edges.every(e => [0, 1, 2, 3, 4, 5, 8].includes(e.action) && typeof e.down === 'boolean')), dir);
  return { id: basename(dir), sha256: hash(input), ksv, raceMs: race.raceMs ?? null,
    vehicleId, tickMs, edges: ticks.map(row => row.edges) };
}

// Leaderboard KSVs include a 7 s countdown and store position at 100 ms
// intervals. Report the residual separately from the integer finish check.
function ksvResidual(ksv, samples, tickMs) {
  let count = 0, sse = 0, max = 0;
  for (const [time, x, z, y] of ksv.players[0].frames) {
    const t = (time - 7000) / tickMs - 1;
    if (t < 0 || t >= samples.length - 1) continue;
    const i = Math.floor(t), f = t - i;
    const interp = key => (1 - f) * samples[i][key] + f * samples[i+1][key];
    const err = Math.hypot(interp('x') - x, interp('z') - z, interp('y') - y);
    count++; sse += err ** 2; max = Math.max(max, err);
  }
  return { count, rmseM: count ? Math.sqrt(sse / count) : null, maxM: count ? max : null };
}

async function run({ id, vehicleId, tickMs, edges, sha256, ksv, raceMs }) {
  const session = await createWr1636Session({ vehicleId, tickMs, recordEdges: false });
  const v = session.vehicle;
  const samples = [], events = [];
  const downs = {};
  let nitro = 0, short = 0, ex = false, mode = 0, grounded = true, pathM = 0, driftMs = 0;
  let { x: lastX, z: lastZ } = v.body.position;
  for (const [tick, row] of edges.entries()) {
    for (const e of row) if (e.down) downs[e.action] = (downs[e.action] ?? 0) + 1;
    const r = session.stepEdges(row);
    const { body: b, runtime: rt } = v;
    const { x, y, z } = b.position, { x: vx, z: vz } = b.linearVelocity;
    pathM += Math.hypot(x - lastX, z - lastZ);
    lastX = x; lastZ = z;
    if (rt.activeDrift) driftMs += tickMs;
    const onRoad = !!v.wheels.grounded;
    const state = { mode: rt.physicsState, stock: v.timeAttackSpeedSlots().filter(n => n === 6).length,
      gauge: rt.instantGauge, charger: !!rt.chargerActive, ex: !!rt.instantAccelerationActive,
      drift: !!rt.activeDrift, onRoad, nitro: rt.resultBoosterCount, pending: rt.chargerPendingUses };
    const angle = Math.atan2(vx * b.forward.z - vz * b.forward.x, vx * b.forward.x + vz * b.forward.z);
    const sample = { tick, ms: r.elapsedMs, lap: r.lap, distance: r.distance, pathM, x, y, z, vx, vz,
      speedKmh: r.speedKmh, slip: angle * 180 / Math.PI, yaw: b.angularVelocity.y, state };
    samples.push(sample);
    function event(type, count = 1) {
      events.push({ type, tick, distance: r.distance, speedKmh: r.speedKmh, count, stock: state.stock });
    }
    if (state.nitro > nitro) event('nitro', state.nitro - nitro);
    if (rt.driftLifecycleB44 > short && state.mode === 2) event('short');
    if (state.ex && !ex) event('ex');
    if (state.mode === 10 && mode !== 10) event('dual');
    if (onRoad !== grounded) event(onRoad ? 'land' : 'jump');
    nitro = state.nitro; short = rt.driftLifecycleB44; ex = state.ex; mode = state.mode; grounded = onRoad;
    if (r.finished) break;
  }
  const summary = session.summary();
  const observed = {};
  for (const e of events) observed[e.type] = (observed[e.type] ?? 0) + e.count;
  const source = ksv ? { ksvSHA256: ksv.hash, ksvMs: ksv.recordedBestMs, raceMs,
    residual: ksvResidual(ksv, samples, tickMs), match: summary.completed && summary.finishMs === ksv.recordedBestMs,
    inputMs: edges.length * tickMs } : { match: summary.completed };
  return { id, sha256, ...source, summary, observed, downs, driftMs, pathM, samples, events };
}

// Gates are elapsed steps on the baseline, independent of a donor's cadence.
// All times are interpolated from the run's own crossings. No sector splicing.
function compare(ref, other) {
  const rows = [];
  for (let step = 125; step < ref.samples.length; step += 25) {
    const a = ref.samples[step - 1], cross = crossingAt(a, other.samples);
    if (!cross) continue;
    const j = cross.tick;
    const b = other.samples[j - 1], c = other.samples[j];
    const t = a.ms - cross.savedMs, f = (t - b.ms) / (c.ms - b.ms);
    const pathM = b.pathM + f * (c.pathM - b.pathM);
    rows.push({ step, distance: a.distance, t, savedMs: cross.savedMs, lateralM: cross.lateralM,
      speedDeltaKmh: cross.speedKmh - a.speedKmh, pathDeltaM: pathM - a.pathM,
      stockDelta: cross.state.stock - a.state.stock });
  }
  return rows;
}

if (values.help || !values.reference || !positionals.length) {
  console.log('node bin/lab.mjs compare-highway-rivals --reference reference.bin [--history other.bin] [--trace runs.json.gz] folder ...');
  if (!values.help) process.exitCode = 2;
} else {
  const input = readFileSync(values.reference);
  const native = (id, data) => ({ id, sha256: hash(data), edges: decodeWr1636Ticks(data), vehicleId: 1636, tickMs: 8 });
  const reference = await run(native('reference', input));
  assert.ok(reference.summary.completed && !reference.summary.hardCrashes && !reference.summary.autoResets);
  const report = ({ samples, ...other }) => other;
  const candidates = [], traces = [reference];
  for (const path of [...positionals, ...values.history]) {
    const c = await run(values.history.includes(path) ? native(basename(path), readFileSync(path)) : readPair(path));
    if (values.trace) traces.push(c);
    candidates.push({ ...report(c), gates: c.match ? compare(reference, c) : [] });
    console.error(c.id, c.summary.vehicleId, c.summary.tickMs, c.summary.finishMs, c.match, c.observed);
  }
  if (values.trace) writeFileSync(values.trace, gzipSync(JSON.stringify(traces, round), { level: 2 }));
  console.log(JSON.stringify({ reference: report(reference), candidates }, round));
}
