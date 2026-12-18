import { canonicalCode } from '../../../apps/training-lab/src/fingerprint.mjs';
import { candidates, composite } from '../core/candidates.mjs';
import { planId as id, searchFitness } from '../core/scoring.mjs';
import { runUnderLock } from '../../shared/process-lock.mjs';
// Seeded, resumable selection on continuous two-lap native keyboard drives.
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { Random } from '../../../apps/training-lab/src/policy.mjs';
import { atomicJson } from '../../../apps/training-lab/src/storage.mjs';
import { raceHighway, corners } from '../core/highway-driving.mjs';

const directory = path.resolve(process.argv[2] ?? 'results/highway-evolution/live');
const rounds = process.argv[3] === 'continuous' ? Infinity : Number(process.argv[3] ?? 1);
if (rounds !== Infinity && (!Number.isSafeInteger(rounds) || rounds <= 0))
  throw Error('Rounds must be positive integer or continuous');
// Keep one writer per experiment, including across abrupt worker exits.
runUnderLock(directory, 'search.lock', 'KART_HIGHWAY_LOCK_DIRECTORY');
const file = path.join(directory, 'search.json');
const training = [0, -0.65, 0.65],
  holdout = [-1.31, -0.37, 0.21, 0.87, 1.39];
const signature = createHash('sha256');
for (const f of [
  './evolve-highway.mjs',
  '../core/candidates.mjs',
  '../core/scoring.mjs',
  '../core/highway-driving.mjs',
  '../core/highway-wall-steering.mjs',
  '../../../apps/training-lab/src/human-drive.mjs',
  '../../../apps/training-lab/src/link-training.mjs',
  '../../../apps/training-lab/src/simulator.mjs',
]) {
  signature.update(canonicalCode(readFileSync(new URL(f, import.meta.url), 'utf8')));
}
const fitness = process.env.KART_HIGHWAY_FITNESS || 'weighted';
const { rank, compareRanks, compareRaces } = searchFitness(fitness);
const version = signature.update(fitness).digest('hex');
const inheritance = process.argv[4];
function brief(row) {
  const { sectors, ...rest } = row;
  return rest;
}
const state = existsSync(file)
  ? JSON.parse(readFileSync(file, 'utf8'))
  : { version, generation: 0, evaluations: 0, elites: [], history: [], training, holdout, corners };
if (state.fitness && state.fitness !== fitness) throw Error('Scoring protocol mismatch with checkpoint, use independent experiment directory');
state.fitness = fitness;
if (!state.generation && inheritance) {
  const previous = JSON.parse(readFileSync(inheritance, 'utf8'));
  state.parent = { version: previous.version, generation: previous.generation, id: previous.elites[0].id };
  state.seeds = previous.elites.map((e) =>
    e.plan.length === corners.length ? [...e.plan, ...structuredClone(e.plan)] : e.plan,
  );
}
if (state.version !== version) {
  const upgrades = JSON.parse(readFileSync(new URL('./highway-checkpoint-upgrades.json', import.meta.url)));
  if (upgrades[state.version] !== version) throw Error('Evaluation implementation changed, use new experiment directory');
  // Verify the saved candidates on every selection grid before resuming under the new controller.
  for (const elite of state.elites) {
    assert.equal(id(elite.plan), elite.id);
    assert.deepEqual(rank(elite.rows), elite.score);
    for (const saved of elite.rows) {
      const actual = await evaluate(elite.plan, saved.offset);
      if (saved.offset === 0) assert.deepEqual(actual, elite.sample);
      assert.deepEqual(brief(actual), saved);
    }
  }
  for (const saved of state.validation.rows)
    assert.deepEqual(await evaluate(state.elites[0].plan, saved.offset), saved);
  state.previousVersion = state.version;
  state.version = version;
}
async function evaluate(plan, offset) {
  const row = await raceHighway(plan, offset);
  state.evaluations++;
  return row;
}
// Within a worker the simulator and training offsets are fixed. Keep the previous
// seed batch's full results so re-imports can still rank and recombine every seed.
let seedResults = new Map();
async function generation() {
  const number = state.generation + 1,
    rng = new Random(13457 + number),
    pool = new Map(state.elites.map((e) => [e.id, e]));
  async function screen(plan) {
    const key = id(plan);
    if (pool.has(key)) return;
    pool.set(key, { id: key, plan, sample: await evaluate(plan, training[0]) });
  }
  for (const plan of candidates(state, rng)) await screen(plan);
  const inputFile = path.join(directory, 'seed-candidates.json');
  const input = existsSync(inputFile) ? readFileSync(inputFile) : undefined;
  const inputDigest = input && createHash('sha256').update(input).digest('hex');
  const imported = [];
  const seedsChanged = input && inputDigest !== state.seedDigest;
  if (seedsChanged) {
    for (const { id: key, plan } of JSON.parse(input)) {
      assert.equal(id(plan), key);
      assert.equal(plan.length, corners.length * 2);
      const cached = seedResults.get(key);
      if (cached) pool.set(key, cached);
      else await screen(plan);
      imported.push(key);
    }
    state.seedDigest = inputDigest;
    state.lastImport = { generation: number, ids: imported };
  }
  await screen(composite([...pool.values()]));
  const ranked = [...pool.values()].toSorted((a, b) => compareRaces(a.sample, b.sample));
  const selected = new Map(state.elites.map((e) => [e.id, e]));
  const contenders = ranked.filter((e) => !selected.has(e.id));
  // Check one additional candidate irrespective of its central-grid rank.
  const finalists = contenders.slice(0, 4);
  if (contenders.length > 4) finalists.push(contenders[4 + Math.floor(rng.next() * (contenders.length - 4))]);
  for (const e of contenders)
    if (imported.includes(e.id) && !finalists.includes(e)) finalists.push(e);
  for (const e of finalists) {
    if (e.rows) {
      selected.set(e.id, e);
      continue;
    }
    const rows = [brief(e.sample)];
    for (const offset of training.slice(1)) rows.push(brief(await evaluate(e.plan, offset)));
    selected.set(e.id, { ...e, rows, score: rank(rows) });
  }
  if (seedsChanged)
    seedResults = new Map(imported.map(key => [key, selected.get(key)]));
  const old = state.elites[0];
  const phenotypes = new Set();
  state.elites = [...selected.values()]
    .toSorted((a, b) => compareRanks(a.score, b.score))
    .filter((e) => {
      const key = JSON.stringify(
        e.rows.map((r) => [r.completed, r.timeMs, r.collisions, r.boosts, r.nitro, r.exceed]),
      );
      if (phenotypes.has(key)) return false;
      phenotypes.add(key);
      return true;
    })
    .slice(0, 5);
  delete state.seeds;
  const best = state.elites[0];
  if (!old || best.id !== old.id) {
    const validation = [];
    for (const offset of holdout) validation.push(await evaluate(best.plan, offset));
    state.validation = { id: best.id, generation: number, rows: validation };
    state.history.push({ generation: number, id: best.id, score: best.score, centralMs: best.sample.timeMs });
    state.history = state.history.slice(-120);
  }
  state.generation = number;
  state.updatedAt = new Date().toISOString();
  atomicJson(file, state);
  const checks = state.validation.rows;
  const clock = (ms) => (ms / 1000).toFixed(3);
  const rows = checks.map(
    (r) => '| ' + r.offset + ' | ' + (r.completed ? clock(r.timeMs) : 'Not finished') + ' | ' + r.collisions + ' |',
  );
  const progress = [
    '# Village Highway Continuous Search',
    '',
    'Checkpoint ' + number + ', this experiment accumulated actual runs ' + state.evaluations + ' races. Update Time ' + state.updatedAt + '.',
    '',
    'Current Selected Run `' +
      best.id +
      '`, first selected in Gen ' +
      state.validation.generation +
      ' Center Start Two Laps ' +
      clock(best.sample.timeMs) +
      ' sec, Collisions ' +
      best.sample.collisions +
      ' times.',
    '',
    '| Regular Re-test Start (m) | Two-Lap Time (sec) | Collisions |',
    '|---:|---:|---:|',
    ...rows,
    '',
    '19 corner segments per lap searched independently. Select model by two-lap actual performance, regular re-test only for reporting. [Full Parameters and Per-Corner Record](search.json)',
    '',
  ];
  const destination = path.join(directory, 'progress.md');
  const temporary = destination + '.tmp';
  writeFileSync(temporary, progress.join('\n'));
  renameSync(temporary, destination);
  console.log(
    number,
    state.evaluations,
    best.id,
    'Development',
    best.rows.map((r) => r.timeMs).join('/'),
    'Verification',
    state.validation.rows.map((r) => r.timeMs).join('/'),
  );
}
for (let i = 0; i < rounds; i++) await generation();
