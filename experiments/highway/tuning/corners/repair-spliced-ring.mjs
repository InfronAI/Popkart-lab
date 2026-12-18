import { planId } from '../../core/scoring.mjs';
// Cross the two ring sectors after a faster full-lap splice introduces a contact.
import assert from 'node:assert/strict';
import path from 'node:path';
import { readJson, atomicJson } from '../../../../apps/training-lab/src/storage.mjs';
import { corners, raceHighway } from '../../core/highway-driving.mjs';

const [file, donorFile, gridFile] = process.argv.slice(2);
const dir = path.dirname(file),
  src = readJson(file),
  base = src.candidate,
  donor = readJson(donorFile).candidate;
const duel = readJson(path.join(dir, 'verified', 'duels', base.id + '.json'));
const grid = readJson(gridFile).rows.filter((r) => r.id === base.id && r.group === 'fresh');
const regressions = [
  ...new Set([
    ...duel.fresh.rows.filter((r) => r.candidate.collisions).map((r) => r.offset),
    ...grid.filter((r) => r.collisions).map((r) => r.offset),
    ...grid
      .toSorted((a, b) => b.timeMs - a.timeMs)
      .slice(0, 3)
      .map((r) => r.offset),
  ]),
];
const offsets = [
  ...new Set([...regressions, 0, 0.54, -0.26, 1.89, -0.65898291, -1.87954895, 0.40160526, 1.1083701]),
];
const ring = corners.length + 13;
const trials = [];
for (const approach of ['base', 'conditional', 'donor']) {
  for (const entry of ['base', 'conditional', 'grip', 'donor', 'short-drag']) {
    const plan = base.plan.slice();
    for (const [key, strategy] of [
      [ring - 1, approach],
      [ring, entry],
    ]) {
      const g = base.plan[key],
        d = donor.plan[key];
      if (strategy === 'donor') plan[key] = d;
      if (strategy === 'conditional') plan[key] = { ...g, fastLine: d.fastLine };
      if (strategy === 'grip')
        plan[key] = { ...g, technique: 'grip', grip: d.fastLine.grip, brake: d.fastLine.brake };
      if (strategy === 'short-drag')
        plan[key] = {
          ...g,
          fastLine: {
            fromCorner: d.fastLine.fromCorner,
            minKmh: d.fastLine.minKmh,
            deadband: d.fastLine.deadband,
            technique: 'drag',
            hold: 64,
            lead: -25,
          },
        };
    }
    const id = planId(plan);
    if (trials.some((t) => t.id === id)) continue;
    const rows = [];
    for (const offset of offsets) {
      const r = await raceHighway(plan, offset);
      const s = r.sectors[ring - 1],
        e = r.sectors[ring];
      if (trials.length) {
        const ref = trials[0].rows[rows.length];
        assert.equal(s.speed, ref.upstreamKmh);
        assert.equal(s.ms, ref.upstreamMs);
      }
      rows.push({
        offset,
        upstreamMs: s.ms,
        upstreamKmh: s.speed,
        entryKmh: e.speed,
        entryMs: e.ms,
        timeMs: r.timeMs,
        completed: r.completed,
        collisions: r.collisions,
        contacts: r.sectors.filter((s) => s.contacts).map((s) => s.key),
      });
    }
    const times = rows.map((r) => r.timeMs).toSorted((a, b) => a - b);
    const median = (times[Math.floor((times.length - 1) / 2)] + times[Math.floor(times.length / 2)]) / 2;
    trials.push({
      id,
      plan,
      approach,
      entry,
      rows,
      failed: rows.filter((r) => !r.completed).length,
      contacts: rows.reduce((n, r) => n + r.collisions, 0),
      worstMs: times.at(-1),
      medianMs: median,
    });
  }
}
const winner = trials.toSorted(
  (a, b) =>
    a.failed - b.failed ||
    a.contacts - b.contacts ||
    0.4 * a.worstMs + 0.6 * a.medianMs - (0.4 * b.worstMs + 0.6 * b.medianMs),
)[0];
const sample = await raceHighway(winner.plan, 0);
atomicJson(path.join(dir, 'splice-ring-repair-' + winner.id + '.json'), {
  parent: base.id,
  sourceGeneration: src.donorGeneration ?? src.sourceGeneration,
  version: src.version,
  regressions,
  offsets,
  trials: trials.map(({ plan, ...rest }) => rest),
  candidate: { id: winner.id, plan: winner.plan, sample },
});
console.log(winner.id, winner.approach, winner.entry, winner.contacts, sample.timeMs);
