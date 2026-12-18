import path from 'node:path';
import { readFileSync, existsSync, statSync, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { importReplay, replayList, replayDir, getReplay, repackReplay, REPLAY_LIMIT } from '../replays.mjs';
import { readJson } from '../storage.mjs';
import { json } from './json.mjs';

export const publicReplay = r => ({ ...r, videoReference:
  existsSync(path.join(replayDir(r.id), 'visual.json')) && existsSync(path.join(replayDir(r.id), 'source.mp4')) });

function streamReplayVideo(req, res, file) {
  const size = statSync(file).size, range = req.headers.range;
  const headers = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' };
  let start = 0, end = size - 1;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m && (m[1] || m[2])) {
      start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
      end = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
    }
    if (!m || !(m[1] || m[2]) || start > end || start >= size) {
      res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + size }); return res.end();
    }
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  res.writeHead(range ? 206 : 200, { ...headers, 'Content-Length': end - start + 1 });
  const stream = createReadStream(file, { start, end });
  res.on('close', () => stream.destroy());
  stream.on('error', () => res.destroy()).pipe(res);
}

export async function handleReplayRequest(req, res, url, online) {
  const route = url.pathname;
  if (req.method === 'POST' && route === '/api/replays/import') {
    if (req.headers['content-type'] !== 'application/octet-stream') throw new Error('Upload video as binary file');
    let size = 0; const chunks = [];
    for await (const chunk of req) {
      size += chunk.length; if (size > REPLAY_LIMIT) throw Object.assign(new Error('Video cannot exceed 8 MB'), { status: 413 });
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks), hash = createHash('sha256').update(bytes).digest('hex');
    const dir = replayDir(hash.slice(0, 24)), saved = readJson(path.join(dir, 'meta.json'), null);
    if (saved?.hash === hash && existsSync(path.join(dir, 'dataset.json')) && existsSync(path.join(dir, 'original.ksv')))
      return json(res, publicReplay(saved));
    if (online && replayList().length >= 30) throw Object.assign(new Error('Max 30 videos per account'), { status: 429 });
    return json(res, publicReplay(importReplay(bytes, url.searchParams.get('name') || 'replay.ksv')), 201);
  }
  const replayMatch = /^\/api\/replays\/([a-f0-9]{24})\/(dataset|original|repack|video|demo-video|visual|physics)$/.exec(route);
  if (req.method === 'GET' && replayMatch) {
    const [, id, type] = replayMatch;
    if (type === 'video' || type === 'demo-video') {
      const file = path.join(replayDir(id), type === 'video' ? 'source.mp4' : 'demo.mp4');
      if (!existsSync(file)) return json(res, { error: 'This video has no corresponding video file' }, 404);
      if (type === 'demo-video' && url.searchParams.has('download'))
        res.setHeader('Content-Disposition', `attachment; filename="Kart-${id}-demo.mp4"`);
      return streamReplayVideo(req, res, file);
    }
    if (type === 'physics') {
      const startWindow = url.searchParams.get('start') === 'window';
      let fileName = startWindow ? 'physics-start.json' : 'physics.json';
      if (startWindow && url.searchParams.get('tap') === 'first-short')
        fileName = url.searchParams.get('shift') === 'early' ? 'physics-shift.json' : 'physics-tap.json';
      if (startWindow && url.searchParams.get('tap') === 'two-short')
        fileName = url.searchParams.get('body') === 'native' ? 'physics-transform.json' : 'physics-two-short.json';
      if (fileName === 'physics-transform.json' && url.searchParams.get('exit') === 'early') fileName = 'physics-exit.json';
      if (fileName === 'physics-exit.json' && url.searchParams.get('vehicle') === 'model') fileName = 'physics-model.json';
      const file = path.join(replayDir(id), fileName);
      if (!existsSync(file)) return json(res, { error: 'This demonstration has no physical input replay' }, 404);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      createReadStream(file).on('error', () => res.destroy()).pipe(res); return;
    }
    if (type === 'visual') {
      const replay = readJson(path.join(replayDir(id), 'visual.json'));
      if (url.searchParams.get('fields') === 'hudKeys') {
        const column = replay.columns?.indexOf('hudMask') ?? -1;
        const timing = replay.videoTiming;
        if (replay.controls?.source !== 'video-hud' || column < 0 || !(timing?.fps > 0) ||
            !replay.frames?.length || replay.frames.length !== timing.frameCount)
          return json(res, { error: 'This original has no frame-by-frame input record' }, 404);
        const masks = replay.frames.map(row => {
          const mask = row[column];
          return Number.isInteger(mask) && mask >= 0 && mask < 64 ? mask : null;
        });
        const hud = { fps: timing.fps, masks };
        if (url.searchParams.get('nitro') === '1') {
          const stockColumn = replay.columns.indexOf('nitroStock'), chargeColumn = replay.columns.indexOf('displayChargePct');
          const releaseTimes = new Set((replay.videoCues?.nitro ?? []).map(([start]) => start));
          hud.releaseFrames = [];
          hud.nitro = replay.frames.map((row, index) => {
            const stock = row[stockColumn], charge = row[chargeColumn];
            const previous = replay.frames[index - 1]?.[stockColumn];
            if (releaseTimes.has(row[0]) && Number.isInteger(previous) && Number.isInteger(stock) && stock >= 0 && stock < previous)
              hud.releaseFrames.push(index);
            return [Number.isInteger(stock) && stock >= 0 ? stock : null,
              Number.isFinite(charge) && charge >= 0 && charge <= 100 ? charge : null];
          });
        }
        return json(res, hud);
      }
      if (existsSync(path.join(replayDir(id), 'demo.mp4'))) replay.hasDemoVideo = true;
      return json(res, replay);
    }
    if (type === 'dataset') {
      res.setHeader('Content-Disposition', `attachment; filename="${id}-trajectory.json"`);
      return json(res, getReplay(id));
    }
    const bytes = type === 'repack' ? repackReplay(id) : readFileSync(path.join(replayDir(id), 'original.ksv'));
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${id}-${type}.ksv"` });
    return res.end(bytes);
  }
  return json(res, { error: 'Address not found' }, 404);
}
