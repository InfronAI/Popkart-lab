import { resultsDirectory } from '../shared/workspace.mjs';
import '../../apps/training-lab/src/bootstrap.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { validateConfig } from '../../apps/training-lab/src/config.mjs';
import { Policy, assertCompatible } from '../../apps/training-lab/src/policy.mjs';
import { createRecordedEnvironment } from '../../apps/training-lab/src/recording.mjs';
import { exportSimulationKsv } from '../../apps/training-lab/src/replays.mjs';
import { atomicJson } from '../../apps/training-lab/src/storage.mjs';
import { disturbedRace, nominalRace, protocols, tolerances } from '../shared/recovery.mjs';
import { writeRecoveryView } from '../shared/recovery-view.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { split: { type: 'string', default: 'test' } } });
if (!positionals.length || !Object.hasOwn(protocols, values.split)) {
  throw Error('Usage: node bin/lab.mjs benchmark-recovery [--split development|test] <Model.json> [...]');
}
const models = await Promise.all(positionals.map(async file => {
  const bytes = await readFile(file);
  return { file: path.resolve(file), sha256: createHash('sha256').update(bytes).digest('hex'), model: JSON.parse(bytes) };
}));
const config = validateConfig(models[0].model.config);
assert.equal(config.trackId, 'village_R01', 'The three distances for this protocol correspond to Village Highway turns');
const env = await createRecordedEnvironment(config);
for (const {model} of models) {
  assertCompatible(model, env.signature);
  assert.equal(model.config.guidance, 0, 'Correction evaluation requires zero-shot model');
  for (const key of ['maxEpisodeSeconds', 'seed', 'collisionPenalty', 'progressReward', 'imitationWeight']) {
    assert.equal(validateConfig(model.config)[key], config[key], `Model’s ${key} Inconsistent`);
  }
}
const protocol = protocols[values.split];
const root = resultsDirectory;
await mkdir(root, { recursive: true });
const dir = await mkdtemp(path.join(root, `recovery-${values.split}-`));
console.log('Correction Experiment Directory', dir);

function median(values) {
  if (!values.length) return null;
  const a = [...values].sort((x, y) => x - y), mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

const controllers = [];
let replayScenario;
for (const [i, { file, sha256, model }] of models.entries()) {
  const policy = new Policy(validateConfig(model.config), model.policy);
  const drive = obs => policy.predict(obs, true).action;
  try {
    const baselines = [], episodes = [];
    for (const offset of protocol.offsets) {
      const nominal = nominalRace(env, drive, offset);
      baselines.push({ offset, result: nominal.result });
      for (const distance of protocol.distances) for (const direction of [-1, 1]) for (const decisions of protocol.lengths) {
        episodes.push(disturbedRace(env, drive, nominal, { offset, distance, direction, decisions }));
      }
      console.log(path.basename(path.dirname(file)), offset, episodes.length, 'Round Completed');
    }
    // Compare every model in the same scenario. Use the first model's most
    // consequential intervention, ordered by finish, extra contacts, then time.
    if (!replayScenario) {
      const worst = [...episodes].sort((a, b) => Number(a.result.completed) - Number(b.result.completed) ||
        b.extraContacts - a.extraContacts || (b.deltaMs ?? 0) - (a.deltaMs ?? 0))[0];
      const { offset, distance, direction, decisions } = worst;
      replayScenario = { offset, distance, direction, decisions };
    }
    const selected = episodes.find(e => Object.entries(replayScenario).every(([key, v]) => e[key] === v));
    const prefix = `model-${i + 1}`;
    const nominal = nominalRace(env, drive, selected.offset);
    assert.deepEqual(nominal.result, baselines.find(n => n.offset === selected.offset).result);
    atomicJson(path.join(dir, prefix + '-nominal.json'), env.replay());
    const repeat = disturbedRace(env, drive, nominal, replayScenario);
    assert.deepEqual(repeat, selected);
    const replay = env.replay();
    atomicJson(path.join(dir, prefix + '-disturbed.json'), replay);
    await writeFile(path.join(dir, prefix + '-disturbed.ksv'), exportSimulationKsv(replay));
    const shifted = episodes.filter(e => e.changedDecisions > 0 && e.release);
    const recovered = shifted.filter(e => e.recoveryMs !== null);
    const deltas = episodes.map(e => e.deltaMs).filter(Number.isFinite);
    const summary = { scenarios: episodes.length, fullyApplied: episodes.filter(e => e.release).length,
      changed: shifted.length, completed: episodes.filter(e => e.result.completed).length,
      collisionFree: episodes.filter(e => e.result.completed && e.result.collisions === 0).length,
      contacts: episodes.reduce((s, e) => s + e.result.collisions, 0),
      recovered: recovered.length, medianRecoveryMs: median(recovered.map(e => e.recoveryMs)),
      medianDeltaMs: median(deltas), maxDeltaMs: deltas.length ? Math.max(...deltas) : null };
    controllers.push({ file, sha256, prefix, summary, baselines, episodes, exportedEpisode: episodes.indexOf(selected) });
    console.log(summary);
  } finally { policy.dispose(); }
}
atomicJson(path.join(dir, 'report.json'), { split: values.split, protocol, tolerances, replayScenario, signature: env.signature, config, controllers });
await writeRecoveryView(dir, controllers);
