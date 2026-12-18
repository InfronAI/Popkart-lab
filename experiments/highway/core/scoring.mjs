import { createHash } from 'node:crypto';

export function planId(plan) {
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex').slice(0, 20);
}

// The search protocol uses the upper middle observation, including for even grids.
export function median(values) {
  return values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
}

// Use only equally sized, paired start grids. Each component has its own unit.
export function raceRank(rows) {
  if (!rows.length) throw Error('Evaluation requires at least one race');
  const times = rows.map(row => row.timeMs);
  return [rows.filter(row => !row.completed).length, rows.reduce((sum, row) => sum + row.collisions, 0),
    median(times), Math.max(...times)];
}

export function compareRanks(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

export function compareRaces(a, b) {
  if (!a.completed && !b.completed && a.progress !== b.progress) return b.progress - a.progress;
  return compareRanks(raceRank([a]), raceRank([b]));
}

// Keep the archived search objective as the reference arm for paired experiments.
function weightedCost(row) {
  return row.completed ? row.timeMs + 120 * row.collisions : 1e8 + (1 - row.progress) * 1e6;
}

function worstFirstRank(rows) {
  const hits = rows.map(row => row.collisions);
  const times = rows.filter(row => row.completed).map(row => row.timeMs);
  return [rows.length - times.length, Math.max(...hits), median(hits),
    times.length ? Math.max(...times) : 0, times.length ? median(times) : 0];
}

export function searchFitness(mode = 'weighted') {
  if (mode === 'weighted') return {
    compareRaces: (a, b) => weightedCost(a) - weightedCost(b),
    rank(rows) {
      const costs = rows.map(weightedCost);
      return 0.65 * median(costs) + 0.35 * Math.max(...costs);
    },
    compareRanks: (a, b) => a - b,
  };
  if (mode === 'lexicographic') return { compareRaces, rank: worstFirstRank, compareRanks };
  throw Error('KART_HIGHWAY_FITNESS must be weighted or lexicographic');
}
