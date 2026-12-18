import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, readJson } from '../../apps/training-lab/src/storage.mjs';
import { request, waitForTask } from '../shared/lab-client.mjs';

const [directory, name, ...extra] = process.argv.slice(2);
if (!directory || extra.length) throw Error('用法：node bin/lab.mjs load-replay <实验目录> [面板任务名]');
const dir = path.resolve(directory);
const receiptFile = path.join(dir, 'lab-task.json');
const previous = readJson(receiptFile, null);
const bytes = await readFile(path.join(dir, 'model.json'));
const sourceSHA256 = createHash('sha256').update(bytes).digest('hex');
const checkpoint = JSON.parse(bytes);
const center = readJson(path.join(dir, 'evaluation/replay-2.json'));
const expectedKsv = await readFile(path.join(dir, 'evaluation/replay-2.ksv'));
assert.equal(center.controls.startOffset, 0, '需要中央起点的独立评估录像');
assert.deepEqual(center.signature, checkpoint.signature);

const state = await (await request('state')).json();
assert.equal(state.online, false, '需要本地训练台');
let task = state.tasks.find(t => t.id === previous?.id && previous.sourceSHA256 === sourceSHA256 &&
  (!name || t.name === name) && t.steps === 0 &&
  (t.status === 'paused' || t.pendingEvaluation?.checkpoint === 'latest'));
if (!task) {
  task = await (await request('models/import', { checkpoint, name: name || path.basename(dir) })).json();
  atomicJson(receiptFile, { id: task.id, name: task.name, sourceSHA256 });
}
const route = `tasks/${task.id}`;
const imported = await (await request(route + '/model')).json();
assert.deepEqual(imported.signature, checkpoint.signature);
assert.deepEqual(imported.policy.weights, checkpoint.policy.weights);
if (task.status === 'paused' && task.lastRun?.checkpoint !== 'latest') {
  await request(route + '/evaluate', { kind: 'latest' });
}
await waitForTask(task.id, t => t.status === 'paused' && t.lastRun?.checkpoint === 'latest');
const actual = await (await request(route + '/replay')).json();
for (const key of Object.keys(center)) assert.deepEqual(actual[key], center[key], `试跑字段 ${key} 与独立评估不一致`);
const ksv = await request(`${route}/ksv?version=${actual.artifactId}`);
assert.deepEqual(Buffer.from(await ksv.arrayBuffer()), expectedKsv, '面板 KSV 与独立评估不一致');
atomicJson(receiptFile, { id: task.id, name: task.name, sourceSHA256, artifactId: actual.artifactId });
console.log(`${task.name} · ${task.id} · 中央起点 ${actual.result.timeMs} ms · 碰撞 ${actual.result.collisions} · 回放已核对`);
