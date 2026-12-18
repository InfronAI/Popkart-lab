import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { Policy, assertCompatible } from '../../../apps/training-lab/src/policy.mjs';
import { createRecordedEnvironment } from '../../../apps/training-lab/src/recording.mjs';
import { KartEnvironment } from '../../../apps/training-lab/src/simulator.mjs';
import { atomicJson, readJson, taskDir } from '../../../apps/training-lab/src/storage.mjs';
import { corners } from '../core/highway-driving.mjs';

const [input, output, option] = process.argv.slice(2);
assert.ok(input && output && [undefined, '--replay'].includes(option), 'Usage: evaluate-ksv-corners scheme.json results_dir [--replay]');
const spec = readJson(input);
const { root, base, variants, offsets } = spec;
assert.ok(offsets.length && offsets.every(Number.isFinite) && new Set(offsets).size === offsets.length);
assert.ok(variants.length && new Set(variants.map(v => v.name)).size === variants.length);
const recorded = option === '--replay';
if (recorded) assert.ok(variants.length === 1 && offsets.length === 1 && offsets[0] === 0);
const checkpointKind = id => spec.checkpoints?.[id] ?? 'best';
function checkpoint(id, kind = checkpointKind(id)) {
  assert.ok(['best', 'latest'].includes(kind));
  const model = readJson(path.join(taskDir(id), kind + '.json'));
  assert.equal(model.taskId, id);
  return model;
}
const rootModel = checkpoint(root);
assert.equal(rootModel.config.trackId, 'village_R01');
assert.equal(rootModel.config.laps, 2);
assert.ok(rootModel.config.referenceId && rootModel.config.exceedFadeSteps > 0);
const env = recorded ? await createRecordedEnvironment(rootModel.config) : await KartEnvironment.create(rootModel.config);
const models = new Map();
const fingerprints = {};
function load(id) {
  if (models.has(id)) return models.get(id);
  const visited = new Set();
  let parent = id;
  let kind = checkpointKind(id);
  for (;;) {
    assert.ok(!visited.has(parent), 'Model source chain has a cycle');
    visited.add(parent);
    const task = readJson(path.join(taskDir(parent), 'task.json'));
    assert.equal(task.config.referenceId, rootModel.config.referenceId);
    assert.equal(task.config.referencePlayer, rootModel.config.referencePlayer);
    if (parent === root) {
      assert.equal(kind, checkpointKind(root));
      if (task.initialPolicy !== 'seeded') {
        const provenance = rootModel.i5gsTraining;
        assert.equal(task.initialPolicy, 'imported');
        assert.equal(provenance?.stage, 'sft');
        assert.equal(provenance.fromRandom, true);
        assert.equal(provenance.parentTask, null);
        assert.equal(provenance.referenceHash, env.signature.referenceHash);
      }
      break;
    }
    if (task.initialPolicy === 'imported') {
      const provenance = checkpoint(parent, kind).i5gsTraining;
      assert.equal(provenance?.stage, 'contrast');
      assert.equal(provenance.referenceHash, env.signature.referenceHash);
      assert.equal(provenance.fromRandom, false);
      parent = provenance.parentTask;
      kind = ['best', 'latest'].find(name => {
        const source = readJson(path.join(taskDir(parent), name + '.json'), null);
        return source && source.taskId === parent &&
          createHash('sha256').update(JSON.stringify(source.policy.weights)).digest('hex') === provenance.initialWeights;
      });
      assert.ok(kind, 'Initial weights for contrastive learning do not match parent model checkpoint');
      continue;
    }
    assert.equal(task.initialPolicy, 'parent');
    assert.ok(['best', 'latest'].includes(task.parentCheckpoint));
    parent = task.parentId;
    kind = task.parentCheckpoint;
  }
  const model = checkpoint(id);
  assert.equal(model.taskId, id);
  assertCompatible(model, env.signature);
  fingerprints[id] = createHash('sha256').update(JSON.stringify([model.config, model.policy])).digest('hex');
  if (spec.fingerprints) assert.equal(fingerprints[id], spec.fingerprints[id], 'Frozen model content has changed');
  const policy = new Policy(model.config, model.policy);
  models.set(id, policy);
  return policy;
}
mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
mkdirSync(output);
try {
  for (const [i, variant] of variants.entries()) {
    const sectors = Array(2 * corners.length).fill(base);
    const changed = new Set();
    const conditions = new Map();
    for (const { from, to, model, minEntryKmh, maxEntryKmh } of variant.ranges) {
      assert.ok(Number.isInteger(from) && Number.isInteger(to) && from >= 0 && from <= to && to < sectors.length);
      assert.ok(minEntryKmh === undefined || Number.isFinite(minEntryKmh));
      assert.ok(maxEntryKmh === undefined || Number.isFinite(maxEntryKmh));
      assert.ok((minEntryKmh ?? -Infinity) < (maxEntryKmh ?? Infinity));
      for (let key = from; key <= to; key++) {
        assert.ok(!changed.has(key), 'Only one model can be specified per turn segment');
        changed.add(key);
        sectors[key] = model;
        if (minEntryKmh !== undefined || maxEntryKmh !== undefined)
          conditions.set(key, { min: minEntryKmh ?? -Infinity, max: maxEntryKmh ?? Infinity });
      }
    }
    const policies = sectors.map(load);
    const fallback = conditions.size ? load(base) : null;
    const rows = offsets.map(offset => {
      let observation = env.reset(offset);
      let key = 0;
      let selected;
      const gates = [];
      while (!env.done) {
        const distance = Math.max(0, env.previousDistance);
        const lap = Math.min(1, Math.floor(distance / env.track.length));
        const part = corners.findLastIndex(c => c.start <= distance - lap * env.track.length);
        // Once a gate is crossed, a slide backwards must not reactivate the previous policy.
        key = Math.max(key, lap * corners.length + part);
        if (gates.at(-1)?.key !== key) {
          const range = conditions.get(key);
          const speed = env.vehicle.displaySpeedKmh();
          const applied = !range || (speed >= range.min && speed < range.max);
          selected = applied ? policies[key] : fallback;
          gates.push({ key, atMs: env.elapsed, hits: env.vehicle.runtime.resultCrashCount,
            ...(spec.entrySpeeds && { entryKmh: speed }), ...(range && { applied }) });
        }
        observation = env.step(selected.predict(observation, true).action).observation;
      }
      const result = env.result();
      if (recorded) atomicJson(path.join(output, 'replay.json'), env.replay());
      return { offset, ...result, gates };
    });
    atomicJson(path.join(output, i + '.json'), { root, base, reference: env.signature.referenceHash, variant,
      fingerprints: Object.fromEntries([...new Set(conditions.size ? [...sectors, base] : sectors)].map(id => [id, fingerprints[id]])), rows });
  }
} finally {
  for (const policy of models.values()) policy.dispose();
}
