import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { raceRank as score, compareRanks as order } from './scoring.mjs';

const initialGrid = [0, -1.6175, 0.54, 1.3415, -1.31, 1.037, 0.8853];
function edits(g, phase) {
  switch (phase) {
    case 0:
      return [
        { look: g.look * 0.9 },
        { look: g.look * 1.1 },
        { line: g.line - 1.5 },
        { line: g.line + 1.5 },
        { entryLine: g.entryLine - 1.5 },
        { entryLine: g.entryLine + 1.5 },
      ];
    case 1:
      return [
        { grip: g.grip * 1.25, brake: g.brake * 0.9 },
        { grip: g.grip * 0.85, brake: g.brake * 1.1 },
        { grip: g.grip * 1.6 },
        { coastBand: 0 },
        { coastBand: 4 },
        { coastBand: 10 },
      ];
    case 2:
      return [
        { technique: 'grip' },
        { technique: 'single', hold: 96 },
        { technique: 'drag', hold: 64, lead: -25 },
        { technique: 'link', hold: 144 },
        { technique: 'landing', hold: 128 },
        { technique: 'single', hold: 192 },
      ];
    default:
      return [
        { boost: 0 },
        { ex: !g.ex },
        { nitroAfter: 40 },
        { nitroAfter: 100 },
        { boost: 0.07 },
        { deadband: 0.008 },
      ];
  }
}
function fraction(cycle, key, label) {
  return createHash('sha256').update(['sector-v2', cycle, key, label].join('/')).digest().readUInt32BE() / 2 ** 32;
}
function laterGrid(cycle, key, anchors) {
  const fresh = Array.from({ length: 4 }, (_, i) =>
    Number((-2 + i + fraction(cycle, key, 'grid-' + i)).toFixed(8)),
  );
  const ranked = [0, anchors[0], fresh[2], fresh[0], fresh[1], anchors[1], fresh[3], ...initialGrid];
  return [...new Set(ranked.filter(Number.isFinite))].slice(0, 7);
}
function laterEdits(g, phase, cycle, key) {
  const step = 0.1 + 0.85 * fraction(cycle, key, 'step');
  const ticks = 16 * (1 + Math.floor(7 * fraction(cycle, key, 'hold')));
  switch (phase) {
    case 0:
      return [-1, 1].flatMap(sign => [
        { look: g.look * (1 + sign * step * 0.25) },
        { line: g.line + sign * 3 * step },
        { entryLine: g.entryLine + sign * 3 * step },
      ]);
    case 1:
      return [-1, 1].flatMap(sign => [
        { grip: g.grip * (1 + sign * step * 0.5) },
        { brake: g.brake * (1 + sign * step * 0.45) },
        { coastBand: Math.max(0, (g.coastBand ?? 0) + sign * 9 * step) },
      ]);
    case 2:
      return [
        { technique: 'grip' },
        { technique: 'single', hold: Math.max(32, g.hold - ticks), lead: g.lead - 24 * step },
        { technique: 'drag', hold: 32 + ticks, lead: g.lead + 24 * step },
        { technique: 'link', hold: Math.max(32, g.hold - ticks), linkHold: 32 + ticks },
        { technique: 'landing', hold: 48 + ticks },
        { counter: ticks, triggerCurve: (g.triggerCurve ?? 0.009) * (0.5 + step) },
      ];
    default:
      return [-1, 1].flatMap(sign => [
        { boost: Math.max(0, g.boost + sign * 0.2 * step) },
        { nitroAfter: Math.max(0, (g.nitroAfter ?? 0) + sign * 100 * step) },
        { deadband: Math.max(0.001, (g.deadband ?? 0.023) + sign * 0.025 * step) },
      ]);
  }
}
function brief(r, key) {
  const s = r.sectors.find((g) => g.key === key);
  return {
    offset: r.offset,
    timeMs: r.timeMs,
    completed: r.completed,
    collisions: r.collisions,
    entryMs: s?.ms,
    entryKmh: s?.speed,
    exitKmh: s?.exitSpeed,
    cornerContacts: s?.contacts ?? 0,
    cornerDrifts: s?.drifts ?? 0,
    cornerSprays: s?.sprays ?? 0,
    ...(s?.fastLine && { hot: s.fastLine.applied, measuredKmh: s.fastLine.measured }),
  };
}
const phaseFields = [
  ['look','lookMax','line','entryLine'], ['grip','brake','coastBand'],
  ['technique','hold','lead','triggerCurve','linkHold','counter'], ['boost','nitroAfter','ex','exAfter','deadband'],
];
const optionalDefaults = { lookMax:60, coastBand:0, triggerCurve:0.009, nitroAfter:0, exAfter:0, deadband:0.023 };
function copyOrdinaryInputs(gene, edit) {
  const changed = {...gene,...edit};
  if (gene.fastLine) {
    changed.fastLine = {...gene.fastLine};
    for (const field of Object.keys(edit)) {
      changed.fastLine[field] = gene.fastLine[field] ?? gene[field] ?? optionalDefaults[field];
      assert.notEqual(changed.fastLine[field],undefined);
    }
  }
  return changed;
}

export { initialGrid, edits, laterEdits, laterGrid, brief, score, order, phaseFields, copyOrdinaryInputs, optionalDefaults };
