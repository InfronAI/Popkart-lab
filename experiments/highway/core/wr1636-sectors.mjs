import { gunzipSync } from 'node:zlib';

// The native format stores two Int32 arrays (edge offsets and counts), then
// ordered action/down byte pairs. Never collapse several edges into one key mask.
export function decodeWr1636Ticks(input) {
  const data = input[0] === 0x1f && input[1] === 0x8b ? gunzipSync(input) : input;
  const valid = (action, down) => Number.isInteger(action) && action >= 0 && action <= 8 &&
    (typeof down === 'boolean' || down === 0 || down === 1);
  if (/^\s*\{\s*"/.test(data.toString('utf8', 0, 128))) {
    const doc = JSON.parse(data.toString('utf8'));
    const profile = { vehicleId: 1636, trackId: 'village_R01', speed: 7, laps: 2,
      tickMs: 8, dualBoostAuto: false, startOffset: 0 };
    for (const [key, value] of Object.entries(profile)) {
      if (doc[key] !== value) throw new Error('Incompatible trajectory field ' + key);
    }
    if (!Array.isArray(doc.ticks) || !doc.ticks.length || doc.totalTicks !== doc.ticks.length) {
      throw new Error('Invalid tick count');
    }
    return doc.ticks.map(({ tick, edges }, i) => {
      if (tick !== i || !Array.isArray(edges) || !edges.every(e => valid(e.action, e.down))) {
        throw new Error('Invalid edge stream at tick ' + i);
      }
      return edges.map(({ action, down }) => ({ action, down: !!down }));
    });
  }
  if (data.length < 8) throw new Error('Truncated native header');
  const n = data.readInt32LE(0), count = data.readInt32LE(4);
  const base = 8 + 8 * n;
  if (n <= 0 || count < 0 || data.length !== base + 2 * count) throw new Error('Invalid native length');
  let cursor = 0;
  const ticks = [];
  for (let i = 0; i < n; i++) {
    const offset = data.readInt32LE(8 + 4 * i), size = data.readInt32LE(8 + 4 * (i + n));
    if (cursor !== offset || size < 0 || offset + size > count) throw new Error('Invalid native offset at tick ' + i);
    const edges = [];
    for (let j = 0; j < size; j++, cursor++) {
      const action = data[base + cursor * 2], down = data[base + cursor * 2 + 1];
      if (!valid(action, down)) throw new Error('Invalid native edge at tick ' + i);
      edges.push({ action, down: !!down });
    }
    ticks.push(edges);
  }
  if (cursor !== count) throw new Error('Unused native edges');
  return ticks;
}

// Time a crossing perpendicular to the reference XZ velocity. Route distance
// can jump at a section boundary. Use it only to reject a different stretch.
export function crossingAt(ref, samples) {
  const speed = Math.hypot(ref.vx, ref.vz);
  if (!(speed > 0)) throw new Error('Stationary reference at tick ' + ref.tick);
  const nx = ref.vx / speed, nz = ref.vz / speed;
  const along = s => (s.x - ref.x) * nx + (s.z - ref.z) * nz;
  let best = null;
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1], b = samples[i];
    if (b.lap !== ref.lap || Math.abs(b.distance - ref.distance) > 50) continue;
    const p = along(a), q = along(b);
    if (p >= 0 || q < 0) continue;
    const fraction = -p / (q - p);
    const mix = key => a[key] + fraction * (b[key] - a[key]);
    const lateralM = (mix('x') - ref.x) * nz - (mix('z') - ref.z) * nx;
    if (Math.abs(lateralM) > 20 || Math.abs(mix('y') - ref.y) > 5) continue;
    const savedMs = ref.ms - mix('ms');
    if (best && Math.abs(savedMs) >= Math.abs(best.savedMs)) continue;
    best = { savedMs, lateralM, tick: b.tick, speedKmh: mix('speedKmh'),
      forwardKmh: (mix('vx') * nx + mix('vz') * nz) * 3.6, state: b.state };
  }
  return best;
}
