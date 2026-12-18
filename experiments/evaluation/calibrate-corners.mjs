import { resultsDirectory } from '../shared/workspace.mjs';
import '../../apps/training-lab/src/bootstrap.mjs';
import { mkdir, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { validateConfig } from '../../apps/training-lab/src/config.mjs';
import { KartEnvironment } from '../../apps/training-lab/src/simulator.mjs';
import { Random, summarizeEvaluation } from '../../apps/training-lab/src/policy.mjs';
import { atomicJson } from '../../apps/training-lab/src/storage.mjs';
import { clearanceAction, cornerAction, countBoostActivations } from '../shared/cornering.mjs';

const { values } = parseArgs({ options: { clearance: { type: 'boolean' }, track: { type: 'string' }, 'adaptive-look': { type: 'boolean' } } });
const adaptiveLook = Boolean(values['adaptive-look']), clearance = values.clearance || adaptiveLook, track = values.track;
const config = validateConfig({ guidance: 0, trackId: track });
const env = await KartEnvironment.create(config);
const boosts = countBoostActivations(env.vehicle);
const seed = adaptiveLook ? 5690 : clearance ? 1601 : 73;
const rng = new Random(seed);
const draw = (low, high) => Number((low + (high - low) * rng.next()).toFixed(2));
const trainOffsets = [-0.8, 0.8, -0.15, 0.15];

function race(tuning, startOffset) {
  let obs = env.reset(startOffset), activeDriftSteps = 0;
  const initial = boosts();
  while (!env.done) {
    obs = env.step(clearance ? clearanceAction(obs, tuning) : cornerAction(obs, tuning)).observation;
    if (obs[5]) activeDriftSteps++;
  }
  return { ...env.result(), startOffset, boostActivations: boosts() - initial, activeDriftSteps };
}

function candidate(tuning) {
  return { tuning, episodes: [race(tuning, trainOffsets[0])] };
}

const candidates = adaptiveLook ? [
  ...[0.70, 0.88, 1.05].flatMap(look => [35, 42, 49].map(slow =>
    candidate({ look, yaw: 0.18, slip: 0.06, margin: 8, avoid: 0, base: 74, slow }))),
  ...Array.from({ length: 24 }, () => candidate({ look: draw(0.65, 1.25), yaw: draw(0.05, 0.45),
    slip: draw(-0.05, 0.18), margin: draw(4, 11), avoid: draw(0, 0.45), base: draw(68, 87), slow: draw(30, 52) })),
] : Array.from({ length: clearance ? 90 : 80 }, () => candidate(clearance
  ? { blend: draw(0.4, 1.25), yaw: draw(0.03, 0.55), slip: draw(-0.05, 0.35),
      margin: draw(4, 15), avoid: draw(0.07, 0.85), base: draw(62, 90), slow: draw(14, 44) }
  : { look: draw(0.5, 1.5), yaw: draw(0, 1), slip: draw(-0.1, 0.45),
      turn: draw(0.14, 0.77), maxSlip: draw(0.25, 0.9) }));
const firstCost = c => c.episodes[0].timeMs + (clearance ? 2200 * c.episodes[0].collisions : 0);
function rank() {
  return candidates.filter(c => c.episodes[0].completed && (clearance || c.episodes[0].boostActivations > 0))
    .sort((a, b) => firstCost(a) - firstCost(b));
}
console.log(`${config.trackId} · Initial Screening ${candidates.length} Group,${rank().length} Group Meets Finish Condition`);
if (clearance) {
  const parents = rank().slice(0, 5);
  for (let i = 0; i < (adaptiveLook ? 15 : 60) && parents.length; i++) {
    const p = parents[i % parents.length].tuning;
    const lookahead = adaptiveLook ? { look: p.look + draw(-0.14, 0.14) } : { blend: p.blend + draw(-0.23, 0.23) };
    candidates.push(candidate({ ...lookahead, yaw: p.yaw + draw(-0.12, 0.12),
      slip: p.slip + draw(-0.1, 0.1), margin: p.margin + draw(-2, 2),
      avoid: Math.max(0, p.avoid + draw(-0.1, 0.1)), base: p.base + draw(-5, 5), slow: p.slow + draw(-5, 5) }));
  }
}
const shortlist = rank().slice(0, 10);
console.log(`Starting Re-test of ${shortlist.length} Group Candidates with Four Start Points`);
for (const c of shortlist) {
  for (const offset of trainOffsets.slice(1)) c.episodes.push(race(c.tuning, offset));
  const s = summarizeEvaluation(c.episodes);
  // Both teachers must finish every start. Only the drift teacher must activate a boost.
  // Penalize collisions during selection while retaining the unadjusted timing measurements.
  c.score = c.episodes.every(e => e.completed && (clearance || e.boostActivations > 0))
    ? s.medianMs + (clearance ? 2200 : 500) * s.collisions : null;
}
const selected = shortlist.filter(c => c.score !== null).sort((a, b) => a.score - b.score)[0];
const root = resultsDirectory;
await mkdir(root, { recursive: true });
const dir = await mkdtemp(path.join(root, clearance ? 'clearance-calibration-' : 'corner-calibration-'));
atomicJson(path.join(dir, 'calibration.json'), { format: clearance ? 'kart-clearance-calibration-v1' : 'kart-corner-calibration-v1',
  seed, signature: env.signature, ...(adaptiveLook && { adaptiveLook }), trainOffsets, candidates, selected });
if (!selected) throw Error('Candidate Demos Did Not Meet Four Start Point Calibration Condition:' + dir);
console.log(dir, selected.tuning, selected.episodes.map(e => [e.timeMs, e.collisions, e.boostActivations]));
