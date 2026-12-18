import { resultsDirectory } from '../shared/workspace.mjs';
import '../../apps/training-lab/src/bootstrap.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import { validateConfig } from '../../apps/training-lab/src/config.mjs';
import { assertCompatible, Policy } from '../../apps/training-lab/src/policy.mjs';
import { KartEnvironment } from '../../apps/training-lab/src/simulator.mjs';
import { atomicJson } from '../../apps/training-lab/src/storage.mjs';
import { countBoostActivations } from '../shared/cornering.mjs';
import { evaluateModel } from '../evaluation/evaluate-model.mjs';

const [file, trackId, ...extra] = process.argv.slice(2);
if (!file || !trackId || extra.length) throw Error('用法：node bin/lab.mjs transfer-track <零引导模型.json> <目标赛道>');
const bytes = await readFile(file), model = JSON.parse(bytes);
const sourceConfig = validateConfig(model.config);
assert.equal(sourceConfig.guidance, 0, '跨赛道基线需要零引导模型');
assert.equal(sourceConfig.referenceId, '', '绑定参考录像的策略使用了原赛道的路线观测');
assert.notEqual(trackId, sourceConfig.trackId, '请选择另一条赛道');
const config = validateConfig({ ...sourceConfig, trackId });
const source = await KartEnvironment.create(sourceConfig);
assertCompatible(model, source.signature);
const target = await KartEnvironment.create(config);
assert.deepEqual({ ...source.signature, trackId, trackHash: target.signature.trackHash }, target.signature);
const policy = { ...model.policy };
delete policy.optimizer;
new Policy(config, policy).dispose(); // Validate tensor shapes before creating the target checkpoint.
const digest = data => createHash('sha256').update(data).digest('hex');
const trackTransfer = { sourceFile: path.resolve(file), sourceSHA256: digest(bytes),
  sourceSignature: source.signature, weightsSHA256: digest(JSON.stringify(policy.weights)), targetTrainingSteps: 0 };
const root = resultsDirectory;
await mkdir(root, { recursive: true });
const dir = await mkdtemp(path.join(root, 'transfer-' + trackId + '-'));
atomicJson(path.join(dir, 'model.json'), { format: model.format, savedAt: new Date().toISOString(),
  signature: target.signature, config, policy, trackTransfer });
console.log('原权重跨赛道评估', dir);
await evaluateModel(dir, target, countBoostActivations(target.vehicle));
