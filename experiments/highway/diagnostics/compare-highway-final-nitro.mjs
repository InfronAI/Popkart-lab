// Move the last nitro input and its dual follow-up on an uninterrupted stock run.
// Keep steering, drifting and the earlier resource history fixed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { createWr1636Session } from '../core/wr1636-runtime.mjs';

const inputs = process.argv.slice(2);
if (!inputs.length || inputs.includes('--help')) {
  console.log('Usage: node bin/lab.mjs compare-highway-final-nitro <file.trajectory.json> ...');
  process.exit(inputs.length ? 0 : 1);
}

function shift(edges, row, delay, includeGas) {
  const moved = e => e.action === 5 || (includeGas && e.action === 2);
  const from = edges[row].filter(moved);
  assert.ok(from.some(e => e.down && e.action === 5));
  edges[row] = edges[row].filter(e => !moved(e));
  edges[row + delay] = from.concat(edges[row + delay]);
}

async function replay(ticks, use, dual, delay, includeGas) {
  const edges = ticks.map(t => t.edges).concat(Array(250).fill([]));
  if (delay) {
    shift(edges, use, delay, includeGas);
    shift(edges, dual, delay, false);
  }
  const session = await createWr1636Session({ vehicleId: 1636, tickMs: 8, recordEdges: false });
  const v = session.vehicle;
  const actions = [];
  let speedKmh, spent = 0, state = 0, stock = 0;
  for (const [i, row] of edges.entries()) {
    const r = session.stepEdges(row);
    const { physicsState, resultBoosterCount } = v.runtime;
    const count = v.timeAttackSpeedSlots().filter(n => n === 6).length;
    if (i >= use - 125) {
      if (count > stock) actions.push([i, 'gain']);
      if (spent < resultBoosterCount) actions.push([i, 'use']);
      if (state !== 10 && physicsState === 10) actions.push([i, 'dual']);
    }
    state = physicsState; spent = resultBoosterCount; stock = count;
    speedKmh = +r.speedKmh.toFixed(2);
    if (r.hardCrashes || r.finished) break;
  }
  const { hardCrashes, chargerGrazes, autoResets, lap1Ms, finishMs, elapsedMs } = session.summary();
  return { delay, includeGas, useRequest: use + delay, dualRequest: dual + delay,
    actions, hardCrashes, chargerGrazes, autoResets, lap1Ms, finishMs, elapsedMs, speedKmh };
}

const runs = [];
for (const f of inputs) {
  const bytes = readFileSync(f);
  const { trackId, vehicleId, speed, dualBoostAuto, startOffset, tickMs, laps, ticks, finishMs } = JSON.parse(bytes);
  assert.deepEqual([trackId, vehicleId, speed, dualBoostAuto, startOffset, tickMs, laps],
    ['village_R01', 1636, 7, false, 0, 8, 2]);
  const [use, dual] = ticks.filter(t => t.edges.some(e => e.action === 5 && e.down)).slice(-2).map(t => t.tick);
  const control = await replay(ticks, use, dual, 0, false);
  assert.deepEqual([control.finishMs, control.hardCrashes, control.autoResets], [finishMs, 0, 0]);
  assert.deepEqual(control.actions.slice(-2), [[use, 'use'], [dual, 'dual']]);
  const trials = [];
  for (const delay of [12, 42, 54, 56, 58, 66]) {
    for (const gas of [false, true]) trials.push(await replay(ticks, use, dual, delay, gas));
  }
  runs.push({ file: basename(f), sha256: createHash('sha256').update(bytes).digest('hex'), control, trials });
}
console.log(JSON.stringify({ track: 'village_R01', profile: 'stock-1636', speed: 7, tickMs: 8,
  description: 'Continuous KartSim diagnostic. Zero-based inputs. Move last two Ctrl requests by delay rows, optionally move the final use row gas edges with Ctrl. Stop at first hard crash or finish. Empty edge rows after original finish. Speed is horizontal at stop.', runs }, null, 2));
