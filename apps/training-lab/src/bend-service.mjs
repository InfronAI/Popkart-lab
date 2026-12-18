import path from 'node:path';
import { existsSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { readJson } from './storage.mjs';
import { dataDirectory } from './user-context.mjs';
import { replayDir } from './replays.mjs';

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
const error = (message, status) => Object.assign(new Error(message), { status });
function isBendBase(r) {
  return Boolean(
    r &&
    !r.kind &&
    r.version >= 2 &&
    r.track === 'village_R01' &&
    r.vehicle === 1587 &&
    r.rows?.some((row) => row.mode === 'imitation' && row.model?.actor?.length === 14),
  );
}
export function bendService(capacity, release) {
  const active = new Map(),
    failures = new Map();
  return {
    get size() {
      return active.size;
    },
    status() {
      const dir = dataDirectory(),
        root = path.join(dir, 'bend-training');
      const history = existsSync(root)
        ? readdirSync(root)
            .filter((id) => uuid.test(id))
            .filter((id) => existsSync(path.join(root, id, 'report.json')))
            .map((id) => {
              const r = readJson(path.join(root, id, 'report.json'));
              return {
                id,
                kind: r.kind ?? 'bend-training',
                dragBase: isBendBase(r),
                seed: r.baseSeed ?? r.seed,
                completedAt: r.completedAt,
              };
            })
            .sort((a, b) => b.completedAt.localeCompare(a.completedAt))
        : [];
      return { active: active.get(dir)?.progress ?? null, error: failures.get(dir) ?? null, history };
    },
    start(seed, kind = 'bend-training', baseId) {
      if (!['bend-training', 'landing', 'drag', 'link'].includes(kind)) throw error('Unknown training project', 400);
      const paired = kind !== 'bend-training';
      const dir = dataDirectory();
      if (active.has(dir)) return active.get(dir).progress;
      if (!Number.isInteger(seed) || seed < 0 || seed > 2147483647)
        throw error('Seed must be an integer from 0–2147483647', 400);
      if (kind === 'drag' || kind === 'link') {
        const base =
          typeof baseId === 'string' &&
          uuid.test(baseId) &&
          readJson(path.join(dir, 'bend-training', baseId, 'report.json'), null);
        if (!isBendBase(base)) throw error('Please select double corner model from current experiment record', 400);
        seed = base.seed;
      }
      if (kind !== 'landing' && !existsSync(path.join(replayDir('a5464d5badb575d3f13b6591'), 'visual.json')))
        throw error('This replay library is missing Village Highway first corner calibration demonstration', 400);
      if (!capacity()) throw error('Training slots full, please try again after current training ends', 409);
      const id = randomUUID(),
        worker = new Worker(
          new URL(
            kind === 'bend-training' ? './bend-training.mjs' : './' + kind + '-training.mjs',
            import.meta.url,
          ),
          {
            workerData: { id, seed, kind, baseId },
            env: { ...process.env, KART_AI_DATA: dir },
            execArgv: ['--import', fileURLToPath(new URL('./bootstrap.mjs', import.meta.url))],
          },
        );
      const job = {
        worker,
        progress: { id, seed, mode: paired ? kind : 'prepare', iteration: 0, total: paired ? 15 : 16 },
      };
      active.set(dir, job);
      failures.delete(dir);
      worker.on('message', (p) => {
        job.progress = { id, seed, ...p };
      });
      worker.on('error', (e) => failures.set(dir, e.message));
      worker.once('exit', (code) => {
        if (code && !failures.has(dir)) failures.set(dir, 'Skill training interrupted');
        active.delete(dir);
        release();
      });
      return job.progress;
    },
    result(id, replay) {
      if (
        !uuid.test(id) ||
        (replay &&
          !/^(?:(?:scratch|imitation)-(?:8|16)(?:-gentle)?|repeat-(?:practice|pace|double)|landing-(?:normal|learned|air|ground)|drag-(?:single|practice|charge|pace)|link-(?:single|practice|ordinary|pace))$/.test(
            replay,
          ))
      )
        throw error('Unknown first corner experiment', 404);
      const root = path.join(dataDirectory(), 'bend-training', id);
      if (!existsSync(path.join(root, 'report.json'))) throw error('First corner experiment has no completion report yet', 404);
      const file = path.join(root, (replay || 'report') + '.json');
      if (!existsSync(file)) throw error('This experiment does not have this replay segment', 404);
      return readJson(file);
    },
    async close() {
      await Promise.all([...active.values()].map((job) => job.worker.terminate()));
    },
  };
}
