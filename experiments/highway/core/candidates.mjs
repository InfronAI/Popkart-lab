import { initialPlan, corners } from './highway-driving.mjs';

const uniform = (spec) => initialPlan().map((g) => ({ ...g, ...spec }));
const presets = [
  {},
  { look: 0.6, grip: 45, brake: 32 },
  { look: 0.7, grip: 65, brake: 45 },
  { look: 0.78, grip: 57, brake: 35, line: 4 },
  { look: 0.52, grip: 60, brake: 42, technique: 'single', hold: 224 },
  { look: 0.5, grip: 66, brake: 48, technique: 'drag', hold: 160 },
  { look: 0.55, grip: 60, brake: 45, technique: 'link', hold: 160 },
  { look: 0.65, grip: 47, brake: 38, technique: 'landing', hold: 160 },
];

function mutateGene(g, rng) {
  const rand = () => rng.next(),
    pick = (items) => items[Math.floor(rand() * items.length)];
  const fields = [
    'look',
    'lookMax',
    'line',
    'entryLine',
    'grip',
    'brake',
    'lead',
    'technique',
    'hold',
    'boost',
    'nitroAfter',
    'exAfter',
    'ex',
    'linkHold',
    'counter',
    'coastBand',
    'deadband',
    'triggerCurve',
  ];
  const limits = {
    look: [0.22, 1.2, 0.14],
    lookMax: [40, 80, 6],
    line: [-4, 10, 3],
    entryLine: [-4, 9, 3],
    grip: [15, 115, 17],
    brake: [8, 100, 13],
    lead: [-48, 85, 25],
    boost: [0.05, 1.8, 0.35],
    nitroAfter: [0, 320, 90],
    exAfter: [0, 320, 90],
    coastBand: [0, 18, 4],
    deadband: [0.003, 0.14, 0.027],
    triggerCurve: [0.0004, 0.022, 0.005],
  };
  const n = 1 + Math.floor(rand() * 4);
  for (let j = 0; j < n; j++) {
    const key = pick(fields);
    if (key === 'technique') {
      g.technique = pick(['grip', 'single', 'drag', 'link', 'landing']);
      if (!g.hold && g.technique !== 'grip') g.hold = 160;
    } else if (key === 'hold' || key === 'linkHold') g[key] = pick([64, 96, 128, 160, 192, 224, 288, 352]);
    else if (key === 'ex') g.ex = !g.ex;
    else if (key === 'counter') g.counter = pick([16, 32, 48, 64, 96]);
    else {
      const [lo, hi, scale] = limits[key];
      g[key] = Number(
        Math.max(
          lo,
          Math.min(
            hi,
            (g[key] ?? { lookMax: 60, coastBand: 0, deadband: 0.023, triggerCurve: 0.009, nitroAfter: 0, exAfter: 0 }[key]) +
              (2 * rand() - 1) * scale,
          ),
        ).toFixed(3),
      );
    }
  }
}
export function candidates(state, rng) {
  if (!state.generation)
    return [
      ...(state.seeds ?? []),
      ...presets.map((s) => {
        const lap = uniform(s);
        return [...lap, ...structuredClone(lap)];
      }),
    ];
  const plans = [],
    elite = state.elites;
  for (let j = 0; j < 10; j++) {
    const parent = elite[j % 3 === 0 ? Math.floor(rng.next() * elite.length) : 0].plan;
    const child = structuredClone(parent);
    let i = j < 4 ? (state.generation * 4 + j) % child.length : Math.floor(rng.next() * child.length);
    const n = j < 4 ? 1 : 1 + Math.floor(rng.next() * 7);
    for (let k = 0; k < n; k++) {
      if (j >= 7 && rng.next() < 0.6) child[i] = { ...elite[Math.floor(rng.next() * elite.length)].plan[i] };
      mutateGene(child[i], rng);
      i = (i + 1) % child.length;
    }
    plans.push(child);
  }
  const probe = structuredClone(elite[0].plan);
  const sector = (state.generation - 1) % probe.length;
  const gene = probe[sector],
    cycle = Math.floor((state.generation - 1) / probe.length);
  gene.technique = ['single', 'drag', 'link', 'grip', 'landing'][cycle % 5];
  gene.triggerCurve = 0.001;
  gene.hold = [96, 160, 224, 288][cycle % 4];
  plans.push(probe);
  // Transfer an operation found on one lap to the same bend of the other.
  const transfer = structuredClone(elite[0].plan);
  const target = Math.floor(rng.next() * transfer.length);
  transfer[target] = { ...transfer[(target + corners.length) % transfer.length] };
  mutateGene(transfer[target], rng);
  plans.push(transfer);
  if (state.generation % 4 === 0) {
    const wide = structuredClone(elite[0].plan);
    const factor = 0.8 + 0.4 * rng.next(),
      shift = 2 * rng.next() - 1;
    for (const g of wide) {
      g.look = Math.min(1.2, Math.max(0.22, g.look * factor));
      g.line = Math.min(10, Math.max(-4, g.line + shift));
    }
    plans.push(wide);
  }
  return plans;
}
// Recombine empirically quick corner entries, then run the entire stitched policy
// from the grid. Incoming velocity and stocked nitro can differ between parents.
export function composite(pool) {
  return pool[0].plan.map((_, i) => {
    const segmentCost = (r) => {
      const s = r.sample.sectors.find((s) => s.key === i);
      return r.sample.completed && s ? s.duration + 180 * s.contacts - 4 * s.exitSpeed : Infinity;
    };
    return { ...pool.toSorted((a, b) => segmentCost(a) - segmentCost(b))[0].plan[i] };
  });
}
