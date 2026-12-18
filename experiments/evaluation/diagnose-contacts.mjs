import '../../apps/training-lab/src/bootstrap.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateConfig } from '../../apps/training-lab/src/config.mjs';
import { Policy, assertCompatible } from '../../apps/training-lab/src/policy.mjs';
import { policyNames } from '../../apps/training-lab/public/controls.js';
import { KartEnvironment } from '../../apps/training-lab/src/simulator.mjs';
import { atomicJson, readJson } from '../../apps/training-lab/src/storage.mjs';

const [parentDir, homeExpert, awayExpert, ...extra] = process.argv.slice(2);
if (!awayExpert || extra.length)
  throw Error('Usage: node bin/lab.mjs diagnose-contacts <Dual-track directory with holdout> <village_highway_teacher.json> <forest_teacher.json>');
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sourceDir = path.resolve(parentDir),
  summary = readJson(path.join(sourceDir, 'holdout/summary.json'));
const dir = await mkdtemp(fileURLToPath(new URL('../../results/contact-diagnosis-', import.meta.url)));
const leadSteps = [4, 12, 24, 48],
  tailSteps = 5,
  matchRadiusM = 35;
const records = [],
  tracks = [],
  examples = [];
console.log('Collision takeover diagnosis', dir);

// Replay the exact approach, then change only the driver inside one time window.
function race(env, student, expert, offset, startMs, endMs, takeOver) {
  let obs = env.reset(offset);
  const rows = [],
    hits = [];
  while (!env.done) {
    let action = student.predict(obs, true).action;
    if (env.elapsed >= startMs && env.elapsed < endMs) {
      const label = expert.predict(obs, true).action;
      rows.push({ timeMs: env.elapsed, observation: obs, student: action, label });
      if (takeOver) action = label;
    }
    const before = env.vehicle.runtime.resultCrashCount;
    obs = env.step(action).observation;
    const count = env.vehicle.runtime.resultCrashCount - before;
    if (count) {
      const { x, z } = env.vehicle.body.position;
      hits.push({ timeMs: env.elapsed, lap: env.world.getRouteState(env.vehicle).lap, x, z, count });
    }
  }
  return { rows, hits, result: env.result() };
}
for (const [i, expertFile] of [homeExpert, awayExpert].entries()) {
  const raw = await readFile(expertFile),
    expertModel = JSON.parse(raw),
    config = validateConfig(expertModel.config),
    trackId = config.trackId;
  const info = summary.tracks.find((t) => t.track === trackId);
  const source = path.join(sourceDir, i === 0 ? trackId : '', 'model.json');
  const bytes = await readFile(source),
    model = JSON.parse(bytes);
  const reportBytes = await readFile(path.join(sourceDir, 'holdout', info.report));
  assert.equal(hash(reportBytes), info.reportSHA256);
  const report = JSON.parse(reportBytes),
    archived = report.controllers.find((c) => c.sha256 === hash(bytes));
  assert.ok(archived && report.controllers.some((c) => c.sha256 === hash(raw)));
  assert.equal(hash(JSON.stringify(model.policy.weights)), summary.weightsSHA256);
  const env = await KartEnvironment.create(config);
  assertCompatible(expertModel, env.signature);
  assertCompatible(model, env.signature);
  assert.deepEqual(env.signature, report.signature);
  assert.deepEqual(config, validateConfig(model.config));
  assert.equal(config.guidance, 0);
  assert.equal(config.referenceId, '');
  const stepMs = env.signature.actionFrames * env.signature.frameMs;
  tracks.push({
    trackId,
    source,
    sourceSHA256: hash(bytes),
    expertFile: path.resolve(expertFile),
    expertSHA256: hash(raw),
    reportSHA256: info.reportSHA256,
  });
  const student = new Policy(config, model.policy),
    expert = new Policy(config, expertModel.policy);
  try {
    for (const e of archived.episodes)
      for (const hit of e.collisionEvents) {
        const endMs = hit.timeMs + tailSteps * stepMs;
        const base = race(
          env,
          student,
          expert,
          e.startOffset,
          hit.timeMs - leadSteps.at(-1) * stepMs,
          endMs,
          false,
        );
        assert.deepEqual(base.hits, e.collisionEvents);
        assert.equal(base.result.timeMs, e.timeMs);
        assert.equal(base.result.completed, e.completed);
        const trials = [];
        for (const lead of leadSteps) {
          const startMs = Math.max(0, hit.timeMs - lead * stepMs);
          const alt = race(env, student, expert, e.startOffset, startMs, endMs, true);
          const sameCornerHits = alt.hits.filter(
            (h) => h.lap === hit.lap && Math.hypot(h.x - hit.x, h.z - hit.z) <= matchRadiusM,
          );
          const clear =
            alt.result.completed &&
            !sameCornerHits.length &&
            !alt.hits.some((h) => h.timeMs > startMs && h.timeMs <= endMs);
          const disagreements = alt.rows.filter((r) => r.student !== r.label);
          const changes = disagreements.map((r) => ({
            timeMs: r.timeMs,
            student: policyNames[r.student],
            expert: policyNames[r.label],
          }));
          const usedForTraining = clear && alt.result.collisions < base.result.collisions;
          trials.push({
            leadSteps: lead,
            startMs,
            endMs,
            clear,
            usedForTraining,
            changes,
            result: alt.result,
            hits: alt.hits,
          });
          if (usedForTraining)
            for (const rows of [base.rows.filter((r) => r.timeMs >= startMs), alt.rows]) {
              for (const { observation, label } of rows)
                examples.push({ trackId, offset: e.startOffset, hitMs: hit.timeMs, observation, label });
            }
        }
        records.push({ trackId, offset: e.startOffset, hit, original: base.result, trials });
        console.log(
          trackId,
          e.startOffset,
          hit.timeMs,
          'Lookahead decisions to avoid original collision after takeover',
          trials.filter((t) => t.clear).map((t) => t.leadSteps),
        );
      }
  } finally {
    student.dispose();
    expert.dispose();
  }
}
atomicJson(path.join(dir, 'examples.json'), examples);
const examplesSHA256 = hash(await readFile(path.join(dir, 'examples.json')));
atomicJson(path.join(dir, 'diagnosis.json'), {
  sourceDir,
  weightsSHA256: summary.weightsSHA256,
  leadSteps,
  tailSteps,
  matchRadiusM,
  tracks,
  records,
  examples: examples.length,
  examplesSHA256,
});
console.log('Diagnosis complete', records.length, 'Collision start, training sample', examples.length);
