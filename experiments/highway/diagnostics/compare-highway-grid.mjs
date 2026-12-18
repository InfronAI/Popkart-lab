import { planId } from '../core/scoring.mjs';
// Score frozen plans on identical two-lap starts, keeping known regressions in a separate group.
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { atomicJson, readJson } from '../../../apps/training-lab/src/storage.mjs';
import { raceHighway, corners } from '../core/highway-driving.mjs';

const [dir, ...args] = process.argv.slice(2);
const seed = args[0] === '--seed' ? args[1] : undefined;
if (args[0] === '--seed') assert.ok(seed, 'Please specify sampling seed');
const files = seed ? args.slice(2) : args;
assert.ok(files.length >= 2, 'Please provide output directory and at least two frozen combinations');
const groups = {
  regression: [0.54, -0.26, 1.89, -0.133, 1.037, 0.87],
  fresh: seed
    ? Array.from({ length: 61 }, (_, i) => {
        const u =
          createHash('sha256')
            .update(seed + '/' + i)
            .digest()
            .readUInt32BE(0) /
          2 ** 32;
        return Number((-2 + (4 * (i + u)) / 61).toFixed(8));
      })
    : Array.from({ length: 41 }, (_, i) => (-19772 + 979 * i) / 10000),
};
assert.ok(groups.fresh.every((x) => !groups.regression.includes(x)));
const ids = new Set();
const sources = [];
const rows = [];
for (const file of files) {
  const source = readJson(file);
  const candidate = source.candidate ??
    source.elites?.[0] ?? { id: source.id, plan: source.plan, sample: source.row };
  const { id, plan, sample } = candidate;
  assert.equal(id, planId(plan));
  if (ids.has(id)) continue;
  ids.add(id);
  assert.deepEqual(await raceHighway(plan, sample.offset), sample);
  sources.push({
    id,
    version: source.version,
    plan,
    generation: source.validation?.generation ?? source.sourceGeneration ?? source.generation,
  });
  for (const [group, offsets] of Object.entries(groups)) {
    for (const offset of offsets) {
      const r = await raceHighway(plan, offset);
      rows.push({
        group,
        id,
        offset,
        timeMs: r.timeMs,
        completed: r.completed,
        collisions: r.collisions,
        lapEnds: r.lapEnds,
        contactSectors: r.sectors
          .filter((s) => s.contacts)
          .map((s) => ({
            lap: 1 + Math.floor(s.key / corners.length),
            name: corners[s.key % corners.length].name,
            count: s.contacts,
          })),
      });
    }
  }
  console.log(id);
}
const tag = seed ? '-' + createHash('sha256').update(seed).digest('hex').slice(0, 8) : '';
const out = path.join(dir, 'grid-' + [...ids].join('-') + tag + '.json');
atomicJson(out, { seed, groups, sources, rows });
console.log(out);
