import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const dir = mkdtempSync(path.join(tmpdir(), 'kart-ai-test-'));
process.env.KART_AI_DATA = dir;
process.env.AI_API_KEY = ''; process.env.AI_BASE_URL = ''; process.env.AI_MODEL = '';
const { createLabServer } = await import('../src/server.mjs');
const { DEFAULT_CONFIG } = await import('../src/config.mjs');
const { referenceAverage, restoreReferenceHistory } = await import('../src/reference-evaluation.mjs');

test('Demonstration bias weighted by valid samples, historical logs must align with each full evaluation round', t => {
  const folder = mkdtempSync(path.join(tmpdir(), 'kart-reference-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const config = { referenceId: 'demo', evaluationEpisodes: 2 };
  const batch = [
    { index: 0, completed: true, timeMs: 100, referenceSamples: 1, referenceErrorMeters: 6 },
    { index: 1, completed: false, referenceSamples: 2, referenceErrorMeters: 0 },
  ];
  assert.deepEqual(referenceAverage(batch), { referenceErrorMeters: 2, referenceSamples: 3 });
  assert.deepEqual(referenceAverage([{ referenceSamples: 0, referenceErrorMeters: null }]),
    { referenceErrorMeters: null, referenceSamples: 0 });
  assert.deepEqual(referenceAverage([batch[0], {}]), {});
  const make = () => ({ history: [{ steps: 64 }, ...[128, 256].map(steps =>
    ({ steps, evalBestMs: 100, medianMs: 100, completionRate: 0.5 }))],
    evaluation: { episodes: batch, atSteps: 256 } });
  const log = (episodes) => writeFileSync(path.join(folder, 'episodes.jsonl'),
    episodes.map(e => JSON.stringify({ kind: 'evaluation', ...e })).join('\n'));
  log([...batch, ...batch]);
  const ok = make();
  restoreReferenceHistory(ok, config, folder);
  assert.deepEqual(ok.history.map(row => row.referenceErrorMeters), [undefined, 2, 2]);
  for (const rows of [[...batch, batch[0]], [...batch, ...batch.toReversed()],
    [...batch.map(e => ({ ...e, trainingSteps: 999 })), ...batch], [{ ...batch[0], timeMs: 200 }, batch[1], ...batch]]) {
    log(rows);
    const broken = make();
    restoreReferenceHistory(broken, config, folder);
    assert.deepEqual(broken.history.map(row => row.referenceErrorMeters), [undefined, undefined, 2]);
  }
});

test('Local HTTP service, keys, model calls, and training lifecycle end-to-end validation', { timeout: Number(process.env.KART_AI_TEST_TIMEOUT_MS || 30000) * 4 }, async t => {
  let app = await createLabServer();
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const request = async (url, data, headers = {}) => {
    const response = await fetch(base + url, data === undefined ? { headers } : { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Kart-AI': '1', ...headers }, body: JSON.stringify(data) });
    return { status: response.status, data: await response.json() };
  };
  async function waitTask(id, predicate) {
    const deadline = Date.now() + Number(process.env.KART_AI_TEST_TIMEOUT_MS || 30000);
    while (Date.now() < deadline) {
      const { data } = await request(`/api/tasks/${id}`);
      if (data.status === 'failed') throw new Error(data.message);
      if (predicate(data)) return data;
      await delay(80);
    }
    throw new Error('Training task timeout');
  }
  let observed = null;
  const mock = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    observed = { path: req.url, auth: req.headers.authorization, body: JSON.parse(raw) };
    res.setHeader('Content-Type', 'application/json');
    if (observed.body.model === 'invalid-key') { res.writeHead(401); res.end(JSON.stringify({ error: req.headers.authorization })); }
    else res.end(JSON.stringify({ choices: [{ message: { content: 'Connection successful. Recommend checking completion rate first.' } }], usage: { total_tokens: 12 } }));
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await app.shutdown(); await new Promise(resolve => mock.close(resolve)); rmSync(dir, { recursive: true, force: true }); });
  await t.test('Accessing archived experiments only returns tracks, does not restore old experiments or weights', async () => {
    const folder = path.join(dir, 'archives', 'village_R01-20261205', 'old-run');
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, 'task.json'), JSON.stringify({ id: 'old-run', config: { trackId: 'village_R01' } }));
    const { data } = await request('/api/state?task=old-run');
    assert.equal(data.archivedTrackId, 'village_R01');
    assert.equal(data.tasks.some(t => t.id === 'old-run'), false);
    assert.equal((await request('/api/state?task=absent')).data.archivedTrackId, null);
    assert.equal((await request('/api/tasks/old-run/model')).status, 404);
  });
  await t.test('Key not returned, permission configuration, and cross-site protection', async () => {
    const key = 'test-key-never-return-to-browser';
    const settings = await request('/api/settings', { baseUrl: `http://127.0.0.1:${mock.address().port}/v1`, model: 'test-model', apiKey: key });
    assert.equal(settings.status, 200); assert.equal(settings.data.hasKey, true);
    assert.ok(!JSON.stringify(settings.data).includes(key));
    const state = await request('/api/state'); assert.ok(!JSON.stringify(state.data).includes(key));
    assert.equal(statSync(path.join(dir, 'settings.json')).mode & 0o777, 0o600);
    assert.equal((await request('/api/settings', {}, { Origin: 'https://evil.example' })).status, 403);
    const hostStatus = await new Promise((resolve, reject) => {
      http.get(base + '/api/state', { headers: { Host: 'evil.example' } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
    });
    assert.equal(hostStatus, 403);
    assert.equal((await request('/api/settings', {}, { 'X-Kart-AI': '' })).status, 403);
    assert.equal((await request('/.env')).status, 404);
    assert.equal((await request('/api/settings', { baseUrl: 'http://example.com', apiKey: 'x' })).status, 400);
  });
  await t.test('Compatible model interface, error sanitization, and key clearing', async () => {
    const result = await request('/api/settings/test', {});
    assert.equal(result.status, 200); assert.match(result.data.content, /Connection successful/);
    assert.equal(observed.path, '/v1/chat/completions'); assert.equal(observed.auth, 'Bearer test-key-never-return-to-browser');
    await request('/api/settings', { model: 'invalid-key' });
    const error = await request('/api/settings/test', {});
    assert.match(error.data.error, /401/); assert.ok(!JSON.stringify(error).includes('test-key'));
    await request('/api/settings', { model: 'test-model' });
  });
  let paused, completed;
  const config = { ...DEFAULT_CONFIG, totalSteps: 100000, rolloutSteps: 64, epochs: 1,
    evaluationEvery: 50, evaluationEpisodes: 1, maxEpisodeSeconds: 10 };
  await t.test('Save real checkpoints during creation, pause, resume, and stop', async () => {
    const before = (await request('/api/state')).data.tasks.map(t => t.id);
    const preview = await request('/api/tasks/preview', { config });
    assert.equal(preview.status, 200);
    assert.equal(preview.data.checkpoint, null);
    assert.deepEqual((await request('/api/state')).data.tasks.map(t => t.id), before);
    const { data: created, status } = await request('/api/tasks', { name: 'lifecycle', config }); assert.equal(status, 201);
    assert.equal(created.initialPolicy, 'seeded');
    await waitTask(created.id, task => task.steps >= 64);
    assert.equal((await request(`/api/tasks/${created.id}/control`, { action: 'pause' })).status, 200);
    paused = await waitTask(created.id, task => task.status === 'paused');
    assert.deepEqual(paused.firstDecision.decision, preview.data.decision);
    const checkpoint = JSON.parse(readFileSync(path.join(dir, 'tasks', created.id, 'latest.json')));
    assert.equal(checkpoint.progress.steps, paused.steps); assert.ok(checkpoint.policy.weights.length === 8);
    const studyUrl = '/api/tasks/' + paused.id + '/driftstudy';
    assert.equal(paused.hasDriftStudy, false);
    assert.equal((await request(studyUrl)).status, 404);
    const hash = 'a'.repeat(64);
    const report = { taskId: paused.id, seed: 42, checkpoints: [{ arms: [{ episodes: [{ trace: { hash } }] }] }] };
    writeFileSync(path.join(dir, 'tasks', paused.id, 'drift-study.json'), JSON.stringify(report));
    assert.deepEqual((await request(studyUrl)).data, report);
    assert.equal((await request('/api/tasks/' + paused.id)).data.hasDriftStudy, true);
    const traceUrl = '/api/tasks/' + paused.id + '/studyreplay?trace=';
    assert.equal((await request(traceUrl + 'bad')).status, 400);
    assert.equal((await request(traceUrl + hash)).status, 404);
    const folder = path.join(dir, 'tasks', paused.id, 'study-replays');
    mkdirSync(folder);
    const trace = { result: { reason: 'stuck' } }, compressed = gzipSync(JSON.stringify(trace));
    writeFileSync(path.join(folder, hash + '.json.gz'), compressed);
    writeFileSync(path.join(folder, 'b'.repeat(64) + '.json.gz'), compressed);
    assert.deepEqual((await request(traceUrl + hash)).data, trace);
    assert.equal((await request(traceUrl + 'b'.repeat(64))).status, 404);
    const collisionUrl = '/api/tasks/' + paused.id + '/exceedcollisions', collisionHash = 'b'.repeat(64);
    const collisionTrace = '/api/tasks/' + paused.id + '/collisionreplay?trace=';
    assert.equal((await request(collisionUrl)).status, 404);
    assert.equal((await request(collisionTrace + collisionHash)).status, 404);
    const collisions = { taskId: paused.id, episodes: [{ trace: collisionHash }] };
    writeFileSync(path.join(dir, 'tasks', paused.id, 'exceed-collisions.json'), JSON.stringify(collisions));
    assert.deepEqual((await request(collisionUrl)).data, collisions);
    assert.equal((await request('/api/tasks/' + paused.id)).data.hasExceedCollisions, true);
    assert.deepEqual((await request(collisionTrace + collisionHash)).data, trace);
    assert.equal((await request(collisionTrace + hash)).status, 404);
    const initial = paused.firstDecision;
    assert.equal(initial.source, 'recorded');
    assert.equal(initial.decision.trainingSteps, 0);
    assert.equal(initial.decision.iteration, 0);
    assert.equal(initial.decision.deterministic, false);
    assert.equal(initial.decision.timeMs, 0);
    assert.equal(initial.decision.endMs, 64);
    assert.deepEqual(initial, checkpoint.progress.firstDecision);
    const steps = paused.steps;
    assert.equal((await request(`/api/tasks/${created.id}/control`, { action: 'resume' })).status, 200,
      'paused must be immediately resumable, with the old worker already released');
    await waitTask(created.id, task => task.steps > steps);
    assert.equal((await request(`/api/tasks/${created.id}/control`, { action: 'stop' })).status, 200);
    paused = await waitTask(created.id, task => task.status === 'stopped');
    assert.deepEqual(paused.firstDecision, initial);
    assert.ok(paused.steps > steps); assert.equal(paused.hasModel, true);
  });
  await t.test('Inherit model, full budget, failed evaluations, and replay export', async () => {
    const child = { name: 'child', parentId: paused.id, config: { ...config, totalSteps: 128, evaluationEvery: 1 } };
    const preview = await request('/api/tasks/preview', child);
    assert.equal(preview.status, 200);
    assert.equal(preview.data.checkpoint.steps, paused.steps);
    assert.equal(preview.data.checkpoint.kind, 'latest');
    assert.equal((await request('/api/tasks/preview', { ...child, config: { ...child.config, laps: 5 } })).status, 400);
    const { data: created } = await request('/api/tasks', child);
    completed = await waitTask(created.id, task => task.status === 'completed');
    assert.equal(completed.initialPolicy, 'parent');
    assert.equal(completed.firstDecision.decision.trainingSteps, 0);
    assert.deepEqual(completed.firstDecision.decision, preview.data.decision);
    assert.equal(completed.parentName, paused.name);
    assert.equal(completed.steps, 128); assert.equal(completed.evaluation.count, 1);
    assert.equal(completed.evaluation.completionRate, 0); assert.equal(completed.bestMs, null); assert.equal(completed.hasBest, false);
    assert.equal((await request(`/api/tasks/${created.id}/model?kind=best`)).status, 404);
    const model = await request(`/api/tasks/${created.id}/model`); assert.equal(model.data.format, 'kart-ai-checkpoint-v1');
    const replay = await request(`/api/tasks/${created.id}/replay`); assert.equal(replay.data.format, 'kart-ai-replay-v1');
    assert.ok(replay.data.frames.length > 10); assert.equal(replay.data.result.completed, false);
    assert.match(replay.data.artifactId, /^[a-f0-9]{64}$/);
    assert.equal((await fetch(`${base}/api/tasks/${created.id}/ksv?version=stale`)).status, 409);
    assert.equal((await fetch(`${base}/api/tasks/${created.id}/ksv?version=${replay.data.artifactId}`)).status, 200);
    const actions = await request(`/api/tasks/${created.id}/actions`);
    assert.equal(actions.status, 200); assert.equal(actions.data.format, 'kart-ai-actions-v1');
    assert.equal(actions.data.operations.length, replay.data.result.steps);
    assert.equal(actions.data.durationMs, replay.data.result.timeMs);
    const csv = await fetch(`${base}/api/tasks/${created.id}/actions?format=csv`);
    assert.equal(csv.status, 200); assert.match(csv.headers.get('content-type'), /text\/csv/);
    assert.match(csv.headers.get('content-disposition'), /-actions.csv/);
    assert.equal((await csv.text()).split('\r\n').length, actions.data.operations.length + 2);
    assert.equal((await request(`/api/tasks/${created.id}/actions?kind=best`)).status, 404);
    const exported = await fetch(`${base}/api/tasks/${created.id}/ksv`);
    assert.equal(exported.status, 200); assert.match(exported.headers.get('content-disposition'), /\.ksv/);
    const bytes = new Uint8Array(await exported.arrayBuffer());
    const upload = await fetch(`${base}/api/replays/import?name=AI-test.ksv`, { method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Kart-AI': '1' }, body: bytes });
    assert.equal(upload.status, 201); const metadata = await upload.json();
    assert.equal(metadata.players.length, 1); assert.equal(metadata.hasRawActions, false);
    assert.equal((await request('/api/state')).data.replays[0].id, metadata.id);
    const original = new Uint8Array(await (await fetch(`${base}/api/replays/${metadata.id}/original`)).arrayBuffer());
    assert.deepEqual(original, bytes);
    const dataset = await request(`/api/replays/${metadata.id}/dataset`);
    assert.ok(dataset.data.players[0].frames.length > 10);
    const metaFile = path.join(dir, 'replays', metadata.id, 'meta.json');
    const tagged = { ...JSON.parse(readFileSync(metaFile, 'utf8')), reconstruction: 'video-lane-estimate' };
    writeFileSync(metaFile, JSON.stringify(tagged));
    const duplicate = await fetch(base + '/api/replays/import?name=renamed.ksv', { method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Kart-AI': '1' }, body: bytes });
    assert.equal(duplicate.status, 200);
    assert.deepEqual(await duplicate.json(), { ...tagged, videoReference: false });
    assert.deepEqual(JSON.parse(readFileSync(metaFile, 'utf8')), tagged);
    const repacked = await fetch(`${base}/api/replays/${metadata.id}/repack`); assert.equal(repacked.status, 200);
    const clock = { sourceId: metadata.id, player: 0, fps: 30, leadInMs: 7000, raceMs: 1000, frames: 31 };
    writeFileSync(metaFile, JSON.stringify({ ...tagged, videoClock: clock }));
    writeFileSync(path.join(dir, 'replays', metadata.id, 'visual.json'), JSON.stringify({
      controls: { source: 'video-hud' }, columns: ['hudMask'], videoTiming: { fps: 30, frameCount: 31 },
      frames: Array.from({ length: 31 }, () => [16]),
    }));
    const learning = await request('/api/tasks', { config: { ...config, totalSteps: 64,
      referenceId: metadata.id, referencePlayer: 0 } });
    assert.equal(learning.status, 201);
    const learned = await waitTask(learning.data.id, t => t.status === 'completed');
    const practice = learned.history[0].firstDriftPractice;
    assert.equal(practice.steps, learned.history[0].samples);
    assert.equal(practice.matched, practice.steps);
    assert.equal(practice.shift, practice.matched);
    assert.equal(practice.sampled, practice.driftSteps);
    assert.equal(practice.suggested, 0);
    assert.ok(practice.rawMean > practice.guidedMean && practice.guidedMean > 0);
    assert.ok(learned.signature.referenceHash.startsWith(metadata.id));
    assert.ok(Number.isFinite(learned.firstDecision.decision.rewardParts.referenceLine));
    assert.ok(Number.isFinite(learned.firstDecision.decision.rewardParts.referenceSpeed));
    assert.ok(learned.evaluation.episodes[0].referenceSamples > 0);
    assert.equal(learned.history.at(-1).referenceSamples, learned.evaluation.episodes[0].referenceSamples);
    assert.equal(learned.history.at(-1).referenceErrorMeters, learned.evaluation.episodes[0].referenceErrorMeters);
    const log = readFileSync(path.join(dir, 'tasks', learned.id, 'episodes.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(log.at(-1).trainingSteps, learned.steps);
    assert.equal(log.at(-1).steps, learned.evaluation.episodes[0].steps);
    assert.equal((await request('/api/tasks', { config: { ...config, referenceId: metadata.id, referencePlayer: 7 } })).status, 400);
    assert.equal((await request('/api/tasks', { config: { ...config, trackId: 'factory_R01' } })).status, 400);
    const advice = await request(`/api/tasks/${created.id}/coach`, { question: 'Check completion rate' }); assert.equal(advice.status, 200);
    assert.match(observed.body.messages.find(m => m.role === 'system').content, /Respond in English/);
    assert.ok(JSON.stringify(observed.body.messages).includes('evaluation'));
    assert.ok(!JSON.stringify(observed.body.messages).includes('test-key-never-return'));
    model.data.imitation = { teacher: 'grip', trainingLabels: 1200 };
    const imported = await request('/api/models/import', { checkpoint: model.data });
    assert.equal(imported.status, 201); assert.equal(imported.data.status, 'paused'); assert.equal(imported.data.bestMs, null);
    assert.equal(imported.data.initialPolicy, 'imported');
    assert.match(imported.data.importedTraining, /Grip cornering.*1,200/);
    model.data.signature.rules = 'wrong';
    assert.equal((await request('/api/models/import', { checkpoint: model.data })).status, 400);
  });
  await t.test('Old records explicitly reject key export; model trial runs generate new records, weights and training count unchanged', async () => {
    const replayFile = path.join(dir, 'tasks', completed.id, 'latest-replay.json');
    const { camera, air, blurTransitions, boosterStates, ...old } = JSON.parse(readFileSync(replayFile));
    const cameraUrl = `/api/tasks/${completed.id}/replay?camera=1`;
    writeFileSync(replayFile, JSON.stringify(old));
    const recovered = (await request(cameraUrl)).data;
    assert.deepEqual(recovered.camera, { ...camera, source: 'physics-resimulation' });
    assert.deepEqual(recovered.air, air);
    assert.deepEqual(recovered.blurTransitions, blurTransitions);
    assert.deepEqual(recovered.boosterStates, boosterStates);
    delete old.controls;
    writeFileSync(replayFile, JSON.stringify(old));
    const fallback = (await request(cameraUrl)).data;
    assert.equal(fallback.camera.source, 'replay-poses');
    assert.equal(fallback.air, undefined);
    assert.equal((await request(`/api/tasks/${completed.id}/actions`)).status, 409);
    const modelFile = path.join(dir, 'tasks', completed.id, 'latest.json');
    const modelBytes = readFileSync(modelFile);
    assert.equal((await request(`/api/tasks/${completed.id}/evaluate`, { kind: 'best' })).status, 404);
    assert.equal((await request(`/api/tasks/${completed.id}/evaluate`, {})).status, 200);
    assert.equal((await request(`/api/tasks/${completed.id}/evaluate`, {})).status, 400, 'Cannot concurrently overwrite the same task’s results');
    const after = await waitTask(completed.id, task => task.status === 'completed' && task.lastRun);
    assert.equal(after.steps, completed.steps); assert.equal(after.iteration, completed.iteration);
    assert.equal(after.bestMs, completed.bestMs); assert.deepEqual(readFileSync(modelFile), modelBytes);
    assert.equal(after.pendingEvaluation, null);
    const actions = await request(`/api/tasks/${completed.id}/actions`);
    assert.equal(actions.status, 200); assert.equal(actions.data.run.phase, 'model-run');
    assert.equal(actions.data.run.checkpoint, 'latest');
    assert.equal(actions.data.operations.length, after.lastRun.result.steps);
    assert.equal(actions.data.operations.at(-1).endMs, after.lastRun.result.timeMs);
  });
  await t.test('Drift initiation sequence experiments must select corresponding start, throttle, and Shift variants', async () => {
    const id = 'ab12'.repeat(6), replay = path.join(dir, 'replays', id);
    mkdirSync(replay, { recursive: true });
    const route = '/api/replays/' + id + '/physics';
    for (const [file, query] of [
      ['physics', '?shift=early'], ['physics-start', '?start=window&shift=early'],
      ['physics-tap', '?start=window&tap=first-short'], ['physics-shift', '?start=window&tap=first-short&shift=early'],
      ['physics-two-short', '?start=window&tap=two-short'], ['physics-transform', '?start=window&tap=two-short&body=native'],
      ['physics-exit', '?start=window&tap=two-short&body=native&exit=early'],
      ['physics-model', '?start=window&tap=two-short&body=native&exit=early&vehicle=model'],
    ]) {
      assert.equal((await request(route + query)).status, 404);
      writeFileSync(path.join(replay, file + '.json'), JSON.stringify({ file }));
      assert.equal((await request(route + query)).data.file, file);
    }
  });
  await t.test('Ready-made demonstration videos only provided when files exist, downloadable and playable by byte range', async () => {
    const id = 'abcd'.repeat(6), replay = path.join(dir, 'replays', id);
    mkdirSync(replay, { recursive: true });
    writeFileSync(path.join(replay, 'visual.json'), JSON.stringify({ result: { timeMs: 100 } }));
    const route = '/api/replays/' + id;
    assert.equal((await request(route + '/visual')).data.hasDemoVideo, undefined);
    assert.equal((await request(route + '/visual?fields=hudKeys')).status, 404);
    writeFileSync(path.join(replay, 'visual.json'), JSON.stringify({
      controls: { source: 'video-hud' }, columns: ['timeMs', 'hudMask', 'nitroStock', 'displayChargePct'],
      videoCues: { nitro: [[33, 67], [67, 100], [100, 133]] },
      videoTiming: { fps: 30, frameCount: 5 }, frames: [[0, 13, 0, 100], [33, 0, 1, 88], [67, 48, 0, 86], [100, null], [133, 64, -1, 101]],
    }));
    assert.deepEqual((await request(route + '/visual?fields=hudKeys')).data, { fps: 30, masks: [13, 0, 48, null, null] });
    const hud = (await request(route + '/visual?fields=hudKeys&nitro=1')).data;
    assert.deepEqual(hud.releaseFrames, [2]);
    assert.deepEqual(hud.nitro,
      [[0, 100], [1, 88], [0, 86], [null, null], [null, null]]);
    assert.equal((await request(route + '/demo-video')).status, 404);
    writeFileSync(path.join(replay, 'demo.mp4'), Buffer.from([0, 1, 2, 3]));
    assert.equal((await request(route + '/visual')).data.hasDemoVideo, true);
    const response = await fetch(base + route + '/demo-video?download=1', { headers: { Range: 'bytes=1-2' } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Type'), 'video/mp4');
    assert.match(response.headers.get('Content-Disposition'), /^attachment/);
    assert.equal(response.headers.get('Content-Range'), 'bytes 1-2/4');
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2]);
  });
  await t.test('Restart to restore tasks and models; keys can be cleared independently', async () => {
    await request('/api/settings', { clearKey: true }); assert.equal((await request('/api/settings')).data.hasKey, false);
    await app.shutdown();
    app = await createLabServer(); await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const restored = await (await fetch(`http://127.0.0.1:${app.server.address().port}/api/state`)).json();
    assert.equal(restored.tasks.find(t => t.id === completed.id).status, 'completed');
    assert.equal(restored.tasks.find(t => t.id === paused.id).status, 'stopped');
  });
});
