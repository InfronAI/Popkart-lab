import path from 'node:path';
import { existsSync, readFileSync, createReadStream } from 'node:fs';
import { ROOT } from '../config.mjs';
import { json } from './json.mjs';

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.1s': 'application/octet-stream', '.ogg': 'audio/ogg', '.ico': 'image/x-icon' };
const pages = new Set([
  '/',
  '/index.html',
  '/favicon.ico',
  '/favicon.svg',
  '/apple-touch-icon.png',
  '/app.js',
  '/controls.js',
  '/boost-audio.js',
  '/reference-map.js',
  '/style.css',
  '/key-hud.css',
  '/bend-training.html',
  '/bend-training.js',
  '/drift-study.html',
  '/drift-study.js',
  '/exceed-collisions.html',
  '/exceed-collisions.js',
  '/paired-replay.html',
  '/paired-replay.js',
  '/telemetry.html',
  '/drive.html',
  '/drive.css',
  '/drive.js',
  '/telemetry.css',
  '/telemetry.js',
  '/telemetry-scene.js',
  '/decision-panel.js',
]);

export function servePublicFile(req, res, route) {
  if (req.method !== 'GET') return false;
  if (pages.has(route)) {
    const file = path.join(ROOT, 'public', route === '/' ? 'index.html' : route.slice(1));
    res.setHeader('Content-Type', MIME[path.extname(file)]);
    res.setHeader('Cache-Control', 'no-store');
    res.end(readFileSync(file));
    return true;
  }
  const asset = /^\/race-assets\/((?:view|sound)\.js|(?:audio|nitro-hud|village_R01|forest_R02|ice_R01|desert_R01|rider-1|kart-(?:1|373|1449|1574|1587|1636))\.json|[a-f0-9]{64}\.(?:png|1s|ogg))$/.exec(route);
  if (asset) {
    const file = path.join(ROOT, 'public/race-assets', asset[1]);
    if (!existsSync(file)) { json(res, { error: '3D scene not generated yet' }, 404); return true; }
    const type = path.extname(file);
    res.setHeader('Content-Type', MIME[type]);
    if (type === '.png' || type === '.1s' || type === '.ogg') res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    createReadStream(file).on('error', () => res.destroy()).pipe(res); return true;
  }
  return false;
}
