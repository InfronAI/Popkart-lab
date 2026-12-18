import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createWr1636Session } from '../core/wr1636-runtime.mjs';
import { crossingAt, decodeWr1636Ticks } from '../core/wr1636-sectors.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  reference: { type: 'string' }, ticks: { type: 'string', default: '462,768,1177,7640,7742,8141,8349,10569,11207' },
  help: { type: 'boolean' },
} });
if (values.help || !positionals.length) {
  console.log('node bin/lab.mjs compare-wr1636-sectors [--reference v9.bin] [--ticks 462,768] file.bin[.gz] ...');
  console.log('Can also read 1636 native .trajectory.json. Build timing line based on reference input zero-based frame, savedMs positive means faster.');
  if (!values.help) process.exitCode = 2;
} else {
  const reference = values.reference ?? fileURLToPath(new URL('../native/cuda_v9_ticks.bin', import.meta.url));
  if (!/^\d+(,\d+)*$/.test(values.ticks)) throw new Error('Expected comma-separated reference ticks');
  const ticks = values.ticks.split(',').map(Number);
  const ref = await run(reference);
  if (!ref.summary.completed || ref.summary.hardCrashes || ref.summary.autoResets) throw new Error('Invalid reference');
  const anchors = ticks.map(t => {
    const anchor = ref.samples[t];
    if (!anchor || !t) throw new Error('Invalid reference tick ' + t);
    return anchor;
  });
  const candidates = [];
  for (const path of positionals) {
    const { samples, ...runInfo } = await run(path);
    const crossings = anchors.map(anchor => crossingAt(anchor, samples));
    candidates.push({ ...runInfo, crossings });
  }
  const { summary, sha256 } = ref;
  console.log(JSON.stringify({ reference: { path: reference, sha256, summary, anchors }, candidates },
    (_, v) => typeof v === 'number' ? +v.toFixed(6) : v, 2));
}

async function run(path) {
  const bytes = readFileSync(path);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const ticks = decodeWr1636Ticks(bytes);
  const session = await createWr1636Session({ vehicleId: 1636, laps: 2, startOffset: 0,
    recordReplay: false, recordEdges: false });
  const samples = [];
  let invalidAt = null;
  for (const [tick, edges] of ticks.entries()) {
    const r = session.stepEdges(edges);
    if (r.hardCrashes || session.summary().autoResets) {
      invalidAt = tick;
      break;
    }
    const { body, runtime: rt } = session.vehicle;
    const { x, y, z } = body.position;
    samples.push({ tick, ms: r.elapsedMs, distance: r.distance, lap: r.lap, speedKmh: r.speedKmh,
      x, y, z, vx: body.linearVelocity.x, vz: body.linearVelocity.z,
      state: { mode: rt.physicsState, stock: rt.speedSlots.filter(v => v === 6).length,
        ex: rt.instantGauge, charger: rt.chargerActive, tapMs: rt.driftLifecycleB50 * 1000,
        shortBoostMs: rt.driftLifecycleB44 * 1000 } });
    if (r.finished) break;
  }
  return { path, sha256, invalidAt, summary: session.summary(), samples };
}
