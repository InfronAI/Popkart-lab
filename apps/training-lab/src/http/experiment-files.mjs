import { createReadStream, readFileSync } from 'node:fs';
import path from 'node:path';
import { experimentFile } from '../experiment-history.mjs';
import { exportSimulationKsv } from '../replays.mjs';
import { buildKartwebTrajectory, buildExportFilename } from '../kartweb-export.mjs';
import { dataDirectory } from '../user-context.mjs';
import { json } from './json.mjs';

const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = value => value.replace(/[&<>"']/g, char => entities[char]);

function experimentTag(relative) {
  const base = path.basename(String(relative || ''), '.json').replace(/\.replay$/i, '');
  return base && base !== 'replay' ? base : path.basename(path.dirname(String(relative || '')));
}

async function loadExperimentReplay(res, url, projectHistory, resultsDirectory) {
  const relative = url.searchParams.get('file');
  const result = await experimentFile(dataDirectory(), projectHistory, relative, resultsDirectory);
  if (!result || result.children) { json(res, { error: 'Replay file not found' }, 404); return null; }
  if (!result.file.endsWith('.json')) { json(res, { error: 'This file is not a replay JSON' }, 400); return null; }
  let replay;
  try { replay = JSON.parse(readFileSync(result.file, 'utf8')); }
  catch { json(res, { error: 'Cannot parse replay JSON file' }, 400); return null; }
  return { relative, replay };
}

export async function serveExperimentKsv(res, url, projectHistory, resultsDirectory) {
  const loaded = await loadExperimentReplay(res, url, projectHistory, resultsDirectory);
  if (!loaded) return;
  let bytes;
  try { bytes = exportSimulationKsv(loaded.replay); }
  catch (e) { return json(res, { error: e.message }, 409); }
  const filename = buildExportFilename(loaded.replay, '.ksv', experimentTag(loaded.relative));
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${filename}"`,
  });
  return res.end(bytes);
}

export async function serveExperimentTrajectory(res, url, projectHistory, resultsDirectory) {
  const loaded = await loadExperimentReplay(res, url, projectHistory, resultsDirectory);
  if (!loaded) return;
  let doc;
  try {
    doc = buildKartwebTrajectory(loaded.replay, {
      generator: 'popkart-lab',
      context: { experimentFile: loaded.relative },
    });
  } catch (e) {
    return json(res, { error: e.message }, 409);
  }
  const filename = buildExportFilename(loaded.replay, '.trajectory.json', experimentTag(loaded.relative));
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  return json(res, doc);
}

export async function serveExperimentFile(res, url, projectHistory, resultsDirectory) {
  const relative = url.searchParams.get('file');
  const result = await experimentFile(dataDirectory(), projectHistory, relative, resultsDirectory);
  if (!result) return json(res, { error: 'Record not found' }, 404);

  if (result.children) {
    const links = result.children.map(child => {
      const query = new URLSearchParams({ file: relative + '/' + child.name });
      return '<li><a href="?' + escapeHtml(query.toString()) + '">' +
        escapeHtml(child.name) + (child.dir ? '/' : '') + '</a></li>';
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.end('<!doctype html><html lang="en-US"><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1"><title>Experiment Log</title>' +
      '<h1>' + escapeHtml(relative) + '</h1><ul>' + links.join('') + '</ul></html>');
  }

  res.setHeader('Content-Type', result.file.endsWith('.json') ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8');
  const stream = createReadStream(result.file);
  res.on('close', () => stream.destroy());
  stream.on('error', () => res.destroy()).pipe(res);
}
