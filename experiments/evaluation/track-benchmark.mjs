import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function runTrackBenchmark(dir, track, offsets, models, teacherFile) {
  const target = path.join(dir, track);
  const args = [fileURLToPath(new URL('./benchmark.mjs', import.meta.url)), '--offsets=' + offsets.join(','), '--output', target];
  if (teacherFile) args.push('--teacher', teacherFile);
  execFileSync(process.execPath, [...args, ...models.map(m => m.file)], { stdio: 'inherit' });
  const relative = path.join(track, 'report.json');
  const raw = await readFile(path.join(dir, relative)), report = JSON.parse(raw);
  assert.deepEqual(report.offsets, offsets);
  assert.equal(report.signature.trackId, track);
  const labels = new Map(models.map(m => [path.resolve(m.file), m.name]));
  const controllers = report.controllers.map(c => ({
    name: c.name || labels.get(c.file), ...(c.file && { modelFile: c.file, modelSHA256: c.sha256 }), completed: c.completed, count: c.count,
    medianMs: c.medianMs, collisions: c.episodes.reduce((n, e) => n + e.collisions, 0),
    collisionFreeFinishes: c.episodes.filter(e => e.completed && !e.collisions).length,
    maxProgress: c.maxProgress,
  }));
  return { track, report: relative, reportSHA256: createHash('sha256').update(raw).digest('hex'), controllers };
}
