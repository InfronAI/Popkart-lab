import { createTaskArtifactHandler } from './http/task-artifacts.mjs';
import { handleReplayRequest, publicReplay } from './http/replays.mjs';
import { json, body } from './http/json.mjs';
import { serveExperimentFile, serveExperimentKsv, serveExperimentTrajectory } from './http/experiment-files.mjs';
import { servePublicFile } from './http/static.mjs';
import http from 'node:http';
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { experimentHistory } from './experiment-history.mjs';
import { bendService } from './bend-service.mjs';
import { createAuth } from './auth.mjs';
import { currentUser, withUser, dataDirectory } from './user-context.mjs';
import { Worker } from 'node:worker_threads';
import { availableParallelism, tmpdir } from 'node:os';
import { ROOT, DEFAULT_CONFIG, validateConfig } from './config.mjs';
import { catalog, KartEnvironment } from './simulator.mjs';
import { atomicJson, readJson, taskDir, loadTasks, archivedTrack, importedTraining, publicSettings, saveSettings } from './storage.mjs';
import { callModel, analyzeTask } from './coach.mjs';
import { replayList } from './replays.mjs';
import { createHumanDrives } from './human-drive.mjs';

const activeStates = new Set(['running', 'loading', 'evaluating', 'pausing', 'stopping']);
const MAX_WORKERS = Math.max(1, Math.min(2, Number(process.env.KART_AI_WORKERS) || availableParallelism() - 2));

export async function createLabServer(options = {}) {
  const auth = createAuth(options);
  const history = experimentHistory(options.resultsDirectory);
  const projectHistory = !auth.online && Boolean(options.resultsDirectory || dataDirectory() === path.join(ROOT, 'data'));
  const tasks = new Map(), workers = new Map(), live = new Map(), clients = new Set(), loadedUsers = new Set();
  const serveTaskArtifact = createTaskArtifactHandler();
  const ownTasks = () => [...tasks.values()].filter(t => t.owner === currentUser());
  const assignOwner = task => Object.defineProperty(task, "owner", { value: currentUser() });
  function ensureUser() {
    if (loadedUsers.has(currentUser())) return;
    for (const task of loadTasks().values()) tasks.set(task.id, assignOwner(task));
    loadedUsers.add(currentUser());
  }
  if (!auth.online) ensureUser();
  function checkQuota(creating = true) {
    if (creating && auth.online && ownTasks().length >= 50) throw Object.assign(new Error("Each account can save up to 50 tasks."), { status: 429 });
    if (auth.online && ownTasks().filter(t => activeStates.has(t.status) || t.status === "queued").length >= 2)
      throw Object.assign(new Error("Each account can run or queue up to 2 tasks simultaneously; please pause existing tasks first."), { status: 429 });
  }
  let closing = false;
  const bend = bendService(() => !closing && workers.size + bend.size < MAX_WORKERS, pump);
  const resources = await catalog();
  const humanDrives = createHumanDrives(resources);
  const publicTask = t => ({ ...t,
    ...(t.parentId && tasks.get(t.parentId)?.owner === t.owner && { parentName: tasks.get(t.parentId).name }),
    hasExceedCollisions: existsSync(path.join(taskDir(t.id), 'exceed-collisions.json')),
    hasDriftStudy: existsSync(path.join(taskDir(t.id), 'drift-study.json')),
    hasModel: existsSync(path.join(taskDir(t.id), 'latest.json')),
    hasBest: existsSync(path.join(taskDir(t.id), 'best.json')),
    hasBestReplay: existsSync(path.join(taskDir(t.id), 'best-replay.json')),
    hasReplay: ['best-replay.json', 'latest-replay.json', 'live-replay.json'].some(f => existsSync(path.join(taskDir(t.id), f))) });
  const persist = task => { task.updatedAt = new Date().toISOString(); atomicJson(path.join(taskDir(task.id), 'task.json'), task); };
  function broadcast(task) {
    const payload = `data: ${JSON.stringify({ type: 'task', task: publicTask(task) })}\n\n`;
    for (const client of clients) {
      if (client.destroyed || client.writableEnded) { clients.delete(client); continue; }
      if (client.owner !== task.owner) continue;
      if (client.writableLength > 1024 * 1024) { client.destroy(); clients.delete(client); }
      else client.write(payload);
    }
  }
  function patch(task, value) { Object.assign(task, value); persist(task); broadcast(task); }
  function pump() {
    if (closing) return;
    while (workers.size + bend.size < MAX_WORKERS) {
      const task = [...tasks.values()].find(t => t.status === 'queued'); if (!task) break;
      withUser(task.owner, () => {
      patch(task, { status: 'loading', message: 'Loading track, vehicle, and training model.' });
      const own = path.join(taskDir(task.id), 'latest.json');
      const checkpointFile = task.pendingEvaluation ? path.join(taskDir(task.id), `${task.pendingEvaluation.checkpoint}.json`) : existsSync(own) ? own : task.parentId
        ? path.join(taskDir(task.parentId), task.parentCheckpoint === 'best' ? 'best.json' : 'latest.json') : null;
      let worker;
      live.delete(task.id);
      try {
        worker = new Worker(new URL(task.pendingEvaluation ? './evaluation-worker.mjs' : './worker.mjs', import.meta.url), { workerData: { task, checkpointFile },
          env: { ...process.env, KART_AI_DATA: dataDirectory() },
          execArgv: ['--import', fileURLToPath(new URL('./bootstrap.mjs', import.meta.url))] });
      } catch (e) { patch(task, { status: 'failed', message: e.message }); return; }
      workers.set(task.id, worker);
      let terminalPatch;
      worker.on('message', event => {
        if (event.live) live.set(task.id, event.live);
        if (event.type === 'error') terminalPatch = { status: 'failed', message: event.message };
        if (event.type === 'done') terminalPatch = event.patch;
        if (event.type === 'progress') {
          const value = event.patch;
          if (['pausing', 'stopping'].includes(task.status)) { delete value.status; delete value.message; }
          patch(task, value);
        }
      });
      worker.on('error', error => { terminalPatch = { status: 'failed', message: error.message }; });
      worker.on('exit', code => {
        workers.delete(task.id);
        // Publish paused/completed only after the old worker releases its slot.
        // A resume request may arrive immediately after the browser sees paused.
        patch(task, { ...(terminalPatch || { status: 'failed', message: `Training process exited unexpectedly (${code}), last checkpoint saved.` }), pendingEvaluation: null });
        pump();
      });
      });
    }
  }
  function getTask(id) { const task = tasks.get(id); if (!task || task.owner !== currentUser()) throw Object.assign(new Error('Task does not exist.'), { status: 404 }); return task; }
  function makeTask(config, name, parent = {}) {
    const task = { id: `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`, name: String(name || `${resources.tracks.find(t => t.id === config.trackId)?.name} · PPO`).slice(0, 100),
      config, initialPolicy: parent.parentId ? 'parent' : 'seeded', ...parent, status: 'queued', message: 'Waiting for training slot.', createdAt: new Date().toISOString(),
      steps: 0, iteration: 0, episodes: 0, bestMs: null, evaluation: null, history: [], trainedMs: 0 };
    tasks.set(task.id, assignOwner(task)); persist(task); return task;
  }
  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    try {
      auth.checkRequest(req);
      const route = new URL(req.url, 'http://localhost').pathname;
      if (req.method === 'GET' && route === '/api/health') return json(res, { ok: true, online: auth.online });
      if (req.method === 'POST' && route === '/api/session' && auth.online) return json(res, await auth.exchange(req, res));
      if (servePublicFile(req, res, route)) return;
      if (!route.startsWith('/api/')) return json(res, { error: 'Address not found' }, 404);
      const user = await auth.identify(req);
      await withUser(user.owner, async () => { ensureUser(); await handleRequest(req, res, user); });
    } catch (e) { if (!res.headersSent) json(res, { error: e.code === 'ENOENT' ? 'File does not exist.' : e.message }, e.code === 'ENOENT' ? 404 : e.status || 400); else res.end(); }
  });
  async function handleRequest(req, res, user) {
      const url = new URL(req.url, 'http://localhost'), route = url.pathname;
      if (req.method === 'GET' && route === '/api/experiments') {
        return json(res, await history({ data:dataDirectory(), project:projectHistory, tasks:ownTasks(), bend:bend.status(), query:url.searchParams }));
      }
      if (req.method === 'GET' && route === '/api/experiment-file')
        return serveExperimentFile(res, url, projectHistory, options.resultsDirectory);
      if (req.method === 'GET' && route === '/api/experiment-ksv')
        return serveExperimentKsv(res, url, projectHistory, options.resultsDirectory);
      if (req.method === 'GET' && route === '/api/experiment-trajectory')
        return serveExperimentTrajectory(res, url, projectHistory, options.resultsDirectory);
      const evolution = /^\/api\/highway-evolution\/([a-f0-9]{20})\/(report|replay)$/.exec(route);
      if (evolution && req.method === 'GET')
        return json(res, readJson(path.join(dataDirectory(), 'highway-evolution', evolution[1], evolution[2] + '.json')));
      if (route === '/api/bend-training') {
        if (req.method === 'GET') return json(res,bend.status());
        if (req.method === 'POST') {
          const input=await body(req); checkQuota(false);
          return json(res,bend.start(input.seed ?? 42,input.kind,input.baseId),202);
        }
      }
      const bendRun = /^\/api\/bend-training\/([a-f0-9-]+)(?:\/((?:scratch|imitation)-(?:8|16)(?:-gentle)?|repeat-(?:practice|pace|double)|landing-(?:normal|learned|air|ground)|drag-(?:single|practice|charge|pace)|link-(?:single|practice|ordinary|pace)))?$/.exec(route);
      if (bendRun && req.method === 'GET') return json(res,bend.result(bendRun[1],bendRun[2]));
      if (route === '/api/drives' || route.startsWith('/api/drives/')) {
        if (req.method === 'GET' && route.endsWith('/keys'))
          res.setHeader('Content-Disposition', 'attachment; filename="human-drive-keys.json"');
        return json(res, await humanDrives(req.method, route, req.method === 'POST' ? await body(req) : {}));
      }
      if (req.method === 'GET' && route === '/api/state') {
        const tasks = ownTasks(), requested = url.searchParams.get('task');
        const archivedTrackId = requested && !tasks.some(t => t.id === requested) ? archivedTrack(requested) : null;
        return json(res, { resources, defaults: DEFAULT_CONFIG, archivedTrackId,
          tasks: tasks.map(publicTask).reverse(), replays: replayList().map(publicReplay),
          settings: publicSettings(), capacity: MAX_WORKERS, online: auth.online, user: { name: user.name } });
      }
      if (route.startsWith('/api/replays/')) return handleReplayRequest(req, res, url, auth.online);
      if (req.method === 'POST' && route === '/api/export-mp4') {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 160 * 1024 * 1024) throw Object.assign(new Error('Video size exceeds 160 MB limit.'), { status: 413 });
          chunks.push(chunk);
        }
        if (!size) throw Object.assign(new Error('No video data received.'), { status: 400 });
        const ext = String(req.headers['content-type'] || '').includes('mp4') ? 'mp4' : 'webm';
        const dir = await mkdtemp(path.join(tmpdir(), 'kart-mp4-'));
        const src = path.join(dir, `input.${ext}`), dst = path.join(dir, 'output.mp4');
        try {
          await writeFile(src, Buffer.concat(chunks));
          await promisify(execFile)('ffmpeg', [
            '-y', '-i', src,
            '-fps_mode', 'cfr', '-r', '30',
            '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
            '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '20',
            '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart',
            dst,
          ], { maxBuffer: 8 * 1024 * 1024, timeout: 120000 });
          const mp4 = await readFile(dst);
          res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': mp4.length });
          res.end(mp4);
          return;
        } finally {
          await rm(dir, { recursive: true, force: true }).catch(() => {});
        }
      }
      if (req.method === 'GET' && route === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.owner = currentUser();
        res.write(': connected\n\n'); clients.add(res);
        const timer = setInterval(async () => {
          try { await auth.identify(req); if (!res.destroyed && !res.writableEnded) res.write(': heartbeat\n\n'); } catch { res.end(); clients.delete(res); clearInterval(timer); }
        }, 15000);
        req.on('close', () => { clearInterval(timer); clients.delete(res); }); return;
      }
      if (req.method === 'GET' && route === '/api/settings') return json(res, publicSettings());
      if (req.method === 'POST' && route === '/api/settings') return json(res, saveSettings(await body(req)));
      if (req.method === 'POST' && route === '/api/settings/test') {
        await body(req); return json(res, await callModel([{ role: 'user', content: 'Please reply only: Connection successful.' }]));
      }
      if (req.method === 'POST' && (route === '/api/tasks' || route === '/api/tasks/preview')) {
        const preview = route.endsWith('/preview');
        if (!preview) checkQuota();
        const input = await body(req), config = validateConfig(input.config || {});
        const track = resources.tracks.find(t => t.id === config.trackId);
        if (!track?.available) throw new Error(track?.reason || 'Track is not trainable.');
        // Validate the reference before queueing, so a wrong map/rider fails in the form.
        if (config.referenceId && !preview) await KartEnvironment.create(config);
        const parent = {};
        if (input.parentId) {
          const source = getTask(input.parentId);
          if (!!source.config.exceedPolicy !== config.exceedPolicy) throw new Error('Inherited tasks must use the same EX action settings.');
          if (!!source.config.exceedFadeSteps !== !!config.exceedFadeSteps) throw new Error('Inherited tasks must use the same EX hint mode.');
          for (const key of ['trackId', 'vehicleId', 'laps', 'referenceId', 'referencePlayer']) if (source.config[key] !== config[key]) throw new Error(`Inherited tasks must remain ${key} consistent.`);
          parent.parentId = source.id; parent.parentCheckpoint = input.parentCheckpoint === 'best' ? 'best' : 'latest';
          if (!existsSync(path.join(taskDir(source.id), `${parent.parentCheckpoint}.json`))) throw new Error('Source task has not saved this checkpoint.');
        }
        if (preview) {
          const [{ createRecordedEnvironment }, { Policy, assertCompatible }] = await Promise.all([
            import('./recording.mjs'), import('./policy.mjs'),
          ]);
          const env = await createRecordedEnvironment(config);
          const checkpoint = parent.parentId ? JSON.parse(readFileSync(path.join(taskDir(parent.parentId),
            parent.parentCheckpoint + '.json'), 'utf8')) : null;
          if (checkpoint) assertCompatible(checkpoint, env.signature);
          const policy = new Policy(config, checkpoint?.policy);
          try {
            const imitation = !checkpoint && config.exceedFadeSteps
              ? await (await import('./exceed-imitation.mjs')).initializeExceed(policy, config) : null;
            const observation = env.reset();
            env.drive(policy, observation, false, 0, 0);
            const decision = env.replay(false).decisions[0];
            return json(res, { decision, ...(imitation && { exceedImitation: imitation }), seed: config.seed, guidance: config.guidance, imitationWeight: config.imitationWeight,
              checkpoint: checkpoint ? { name: getTask(parent.parentId).name, kind: parent.parentCheckpoint,
                steps: checkpoint.progress?.steps, savedAt: checkpoint.savedAt } : null });
          } finally { policy.dispose(); }
        }
        const task = makeTask(config, input.name, parent); pump(); return json(res, publicTask(task), 201);
      }
      if (req.method === 'POST' && route === '/api/models/import') {
        checkQuota();
        const input = await body(req), checkpoint = input.checkpoint;
        const config = validateConfig(checkpoint?.config || {});
        const env = await KartEnvironment.create(config);
        const { assertCompatible, Policy } = await import('./policy.mjs');
        assertCompatible(checkpoint, env.signature);
        const policy = new Policy(config, checkpoint.policy); policy.dispose();
        // External optimizer state is not trusted. Imported weights begin a new local experiment.
        delete checkpoint.policy.optimizer;
        const task = makeTask(config, input.name || 'Import Model.', { initialPolicy: 'imported', importedTraining: importedTraining(checkpoint) }); task.status = 'paused'; task.signature = env.signature; task.message = 'Model imported; click to continue training or create a new inherited task.';
        checkpoint.taskId = task.id; checkpoint.progress = { steps: 0, iteration: 0, episodes: 0, bestMs: null, history: [], evaluation: null, trainedMs: 0 };
        atomicJson(path.join(taskDir(task.id), 'latest.json'), checkpoint); persist(task); broadcast(task);
        return json(res, publicTask(task), 201);
      }
      const match = /^\/api\/tasks\/([a-z0-9-]+)(?:\/(\w+))?$/.exec(route);
      if (match) {
        const task = getTask(match[1]), action = match[2];
        if (req.method === 'GET' && !action) return json(res, publicTask(task));
        if (req.method === 'GET' && action === 'live') return json(res, live.get(task.id) || null);
        if (req.method === 'GET') return serveTaskArtifact(res, url, task, action);
        if (req.method === 'POST' && action === 'coach') {
          const input = await body(req); const result = await analyzeTask(task, String(input.question || ''));
          atomicJson(path.join(taskDir(task.id), 'coach.json'), { ...result, createdAt: new Date().toISOString(), steps: task.steps });
          return json(res, result);
        }
        if (req.method === 'POST' && action === 'evaluate') {
          const input = await body(req);
          if (workers.has(task.id) || task.status === 'queued') throw new Error('Please pause current task before running model trial.');
          checkQuota(false);
          const checkpoint = input.kind === 'best' ? 'best' : 'latest';
          if (!existsSync(path.join(taskDir(task.id), `${checkpoint}.json`))) return json(res, { error: 'No such model yet; please complete one training round first.' }, 404);
          patch(task, { pendingEvaluation: { checkpoint, ...(input.realtime === true && { realtime: true }), returnStatus: task.status === 'completed' ? 'completed' : 'paused' },
            status: 'queued', message: 'Waiting for model trial; weights will not be updated or training steps increased.' });
          pump(); return json(res, publicTask(task));
        }
        if (req.method === 'POST' && action === 'control') {
          const input = await body(req), worker = workers.get(task.id);
          if (['pause', 'stop'].includes(input.action)) {
            if (worker && activeStates.has(task.status)) {
              patch(task, { status: input.action === 'pause' ? 'pausing' : 'stopping', message: 'Saving checkpoint...' });
              worker.postMessage({ type: input.action });
            } else if (task.status === 'queued') patch(task, { status: input.action === 'pause' ? 'paused' : 'stopped', message: 'Removed from training queue.' });
            else throw new Error('This task is not currently running.');
          } else if (input.action === 'resume') {
            checkQuota(false);
            if (worker || task.status === 'queued') throw new Error('Task is already running or queued.');
            if (task.steps >= task.config.totalSteps) task.config = validateConfig({ ...task.config, totalSteps: task.config.totalSteps + (input.extraSteps || 50000) });
            patch(task, { status: 'queued', pendingEvaluation: null, message: 'Waiting for training slot.' }); pump();
          } else throw new Error('Unsupported task operation.');
          return json(res, publicTask(task));
        }
      }
      return json(res, { error: 'Address not found' }, 404);
  }
  async function shutdown() {
    if (closing) return; closing = true;
    for (const client of clients) client.end();
    server.close(); auth.close();
    await bend.close();
    await Promise.all([...workers.values()].map(worker => new Promise(resolve => {
      const timer = setTimeout(() => { worker.terminate().then(resolve); }, 15000);
      worker.once('exit', () => { clearTimeout(timer); resolve(); }); worker.postMessage({ type: 'pause' });
    })));
  }
  return { server, shutdown };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log('Checking KartSim resources...');
  try {
    const app = await createLabServer(); const port = Number(process.env.PORT || 8790);
    app.server.on('error', error => { console.error(error.code === 'EADDRINUSE' ? `Port ${port} is already in use. You can set PORT=8791 and then start.` : error.message); process.exitCode = 1; });
    app.server.listen(port, '127.0.0.1', () => console.log(`Kart AI Lab started: http://127.0.0.1:${port}\nPress Ctrl+C to save and pause all training.`));
    process.once('SIGINT', () => app.shutdown()); process.once('SIGTERM', () => app.shutdown());
  } catch (e) { console.error(`Cannot start:${e.message}\nPlease confirm KartSim directory and client/node_modules are installed.`); process.exitCode = 1; }
}
