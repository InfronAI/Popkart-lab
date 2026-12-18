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
      if (!['bend-training', 'landing', 'drag', 'link'].includes(kind)) throw error('未知的训练项目', 400);
      const paired = kind !== 'bend-training';
      const dir = dataDirectory();
      if (active.has(dir)) return active.get(dir).progress;
      if (!Number.isInteger(seed) || seed < 0 || seed > 2147483647)
        throw error('种子须为 0–2147483647 的整数', 400);
      if (kind === 'drag' || kind === 'link') {
        const base =
          typeof baseId === 'string' &&
          uuid.test(baseId) &&
          readJson(path.join(dir, 'bend-training', baseId, 'report.json'), null);
        if (!isBendBase(base)) throw error('请选择当前实验记录中的双弯道模型', 400);
        seed = base.seed;
      }
      if (kind !== 'landing' && !existsSync(path.join(replayDir('a5464d5badb575d3f13b6591'), 'visual.json')))
        throw error('本录像库缺少城镇高速首弯标定示范', 400);
      if (!capacity()) throw error('训练槽位已满，请在当前训练结束后重试', 409);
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
        if (code && !failures.has(dir)) failures.set(dir, '技巧训练已中断');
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
        throw error('未知的首弯实验', 404);
      const root = path.join(dataDirectory(), 'bend-training', id);
      if (!existsSync(path.join(root, 'report.json'))) throw error('首弯实验尚无完成报告', 404);
      const file = path.join(root, (replay || 'report') + '.json');
      if (!existsSync(file)) throw error('该实验没有这段回放', 404);
      return readJson(file);
    },
    async close() {
      await Promise.all([...active.values()].map((job) => job.worker.terminate()));
    },
  };
}
