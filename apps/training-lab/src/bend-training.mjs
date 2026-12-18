import path from 'node:path';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { dataDirectory } from './user-context.mjs';
import { atomicJson, readJson } from './storage.mjs';
import { createKeyboardDrive } from './human-drive.mjs';
import { restoreTicks } from './keyboard-input.mjs';
import { BendPolicy } from './bend-policy.mjs';
import {
  config,
  sourceId,
  surveyPath,
  runCorner,
  features,
  turnAhead,
  onset,
  holds,
  trainEntries,
  testEntries,
} from './bend-course.mjs';
import { trainRepeat } from './repeat-training.mjs';
import { atTime } from '../public/controls.js';

const batches = 8,
  perBatch = 24;
const nearest = (values, value) =>
  values.reduce((best, x, i) => (Math.abs(x - value) < Math.abs(values[best] - value) ? i : best), 0);
const key = (entry) => [entry.section, entry.speed, entry.offset].join('@');
const bothSections = (entries) =>
  ['sharp', 'gentle'].flatMap((section) => entries.map((entry) => ({ ...entry, section })));
export async function humanLabels(line) {
  const demos = path.join(dataDirectory(), 'demos'),
    labels = [];
  if (!existsSync(demos)) return labels;
  for (const id of readdirSync(demos)) {
    const dir = path.join(demos, id),
      meta = readJson(path.join(dir, 'meta.json'), null);
    if (
      meta?.status !== 'saved' ||
      meta.inputVersion !== 5 ||
      meta.config.vehicleId !== 1587 ||
      meta.config.trackId !== 'village_R01'
    )
      continue;
    const run = readJson(path.join(dir, 'run.json'), null);
    if (!run?.poses?.length || run.signature?.dimensions !== 'kart-model-p3553') continue;
    const first = run.poses.findIndex((p) => p[2] <= -725);
    if (first < 1) continue;
    const end = run.poses.findIndex((p, i) => i > first && p[1] >= 310);
    if (end < 0 || run.poses[end][2] < -840 || run.poses[end][2] > -804) continue;
    const t0 = run.poses[first][0],
      t1 = run.poses[end][0];
    const counter = run.columns.indexOf('collisions');
    const before = atTime(run.frames, t0),
      after = run.frames.findIndex((r) => r[0] >= t1);
    if (counter < 0 || before < 0 || after < 0 || run.frames[after][counter] !== run.frames[before][counter])
      continue;
    const requests = run.controls.driftStarts.filter((e) => e.timeMs >= t0 && e.timeMs < t1);
    if (
      requests.length !== 1 ||
      requests[0].outcome !== 'accepted' ||
      requests[0].direction !== -1 ||
      !run.boosterStates.some((r) => r[0] >= requests[0].timeMs && r[0] < t1 && r[1] === 2)
    )
      continue;
    const start = requests[0].timeMs,
      i = atTime(run.poses, start);
    const release = run.controls.samples.find((r) => r[0] > start && !(r[2] & 16))?.[0];
    if (!release || release > t1 || release - start < 64 || release - start > 384) continue;
    const depth = -run.poses[i][2];
    if (depth < 740 || depth > 772) continue;
    // Restore the ordered keyboard journal through the same physical entry point as training.
    // Check every recorded pose through the gate before admitting any supervised labels.
    const journal = path.join(dir, 'keys.bin');
    if (!existsSync(journal)) continue;
    const drive = await createKeyboardDrive(config, {
      inputVersion: 5,
      startBoosterWindow: meta.startBoosterWindow === true,
    });
    const rows = [];
    let verified = true;
    restoreTicks(readFileSync(journal), (tick) => {
      const { env } = drive;
      if (!verified || env.elapsed >= t1) return;
      const phase = env.elapsed === t0 ? 0 : env.elapsed === start ? 1 : null;
      if (phase !== null) {
        const v = env.vehicle,
          b = v.body;
        rows.push({
          phase,
          obs: features(
            phase,
            v.displaySpeedKmh(),
            b.position.x,
            Math.atan2(b.forward.x, -b.forward.z),
            v.runtime.localRightSpeed,
            b.position.z,
            turnAhead((line ??= surveyPath())),
          ),
          action: phase ? nearest(holds, release - start) : 1 + nearest(onset.slice(1), depth),
        });
      }
      drive.tick(tick);
      const observed = run.poses[env.elapsed / 16];
      verified = observed?.every((value, k) => value === env.poses.at(-1)[k]);
    });
    if (!verified || drive.env.elapsed !== t1 || rows.length !== 2) continue;
    labels.push({ id, rows });
  }
  return labels;
}
function summary(rows) {
  const clean = rows.filter((r) => r.exit),
    times = clean.map((r) => r.ms).sort((a, b) => a - b);
  const mid = Math.floor(times.length / 2);
  return {
    count: rows.length,
    clean: clean.length,
    skill: rows.filter((r) => r.skill).length,
    short: rows.filter((r) => r.short).length,
    median: times.length ? (times.length % 2 ? times[mid] : (times[mid - 1] + times[mid]) / 2) : null,
  };
}
const compact = (r) => ({
  exit: r.exit,
  ms: r.ms,
  kmh: r.kmh,
  collisions: r.collisions,
  accepted: r.accepted,
  short: r.short,
  skill: r.skill,
  gate: r.gate,
});
export async function trainBend(onProgress = () => {}, { seed = 42, id = randomUUID() } = {}) {
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 2147483647)
    throw Error('Seed must be an integer from 0 to 2147483647');
  const line = surveyPath(),
    referenceHash = createHash('sha256').update(JSON.stringify(line)).digest('hex');
  const out = path.join(dataDirectory(), 'bend-training', id);
  const training = bothSections(trainEntries),
    testing = bothSections(testEntries);
  const humans = await humanLabels(line),
    labels = humans.flatMap((d) => d.rows),
    scripts = [];
  const normal = new Map(),
    teaching = new Map();
  const fixed = (actions) => (phase) => ({ action: actions[phase] });
  for (const entry of [...training, ...testing]) {
    const base = await runCorner(line, entry, fixed([0]));
    if (!base.exit) throw Error('Normal steering control failed, cannot calculate paired time');
    normal.set(key(entry), base);
  }
  // Compare all legal onset/duration pairs against ordinary steering on training entries only.
  let teacherTrials = 0;
  for (const entry of training) {
    let best = normal.get(key(entry));
    for (let start = 1; start < onset.length; start++) {
      for (let hold = 0; hold < holds.length; hold++) {
        const r = await runCorner(line, entry, fixed([start, hold]));
        teacherTrials++;
        if (r.exit && r.ms < best.ms) best = r;
      }
    }
    labels.push(...best.decisions);
    const drift = best.decisions[0].action !== 0;
    teaching.set(key(entry), drift);
    scripts.push({
      entry,
      actions: best.decisions.map((d) => d.action),
      ms: best.ms,
      skill: best.skill,
      normalMs: normal.get(key(entry)).ms,
    });
  }
  const report = {
    id,
    version: 3,
    track: 'village_R01',
    vehicle: 1587,
    sourceId,
    referenceHash,
    seed,
    trainEntries: training,
    testEntries: testing,
    teacherTrials,
    scripts,
    humanIds: humans.map((h) => h.id),
    batches,
    perBatch,
    rows: [],
    baselines: testing.map((e) => compact(normal.get(key(e)))),
  };
  for (const mode of ['scratch', 'imitation']) {
    const policy = new BendPolicy(report.seed);
    try {
      if (mode === 'imitation') policy.clone(labels);
      const history = [],
        saved = [];
      for (let iteration = 0; iteration <= 2 * batches; iteration++) {
        if (iteration % 2 === 0) saved.push({ iteration, model: policy.save() });
        if (iteration === 2 * batches) break;
        const samples = [],
          episodes = [];
        const phase = iteration < batches ? 'skill' : 'race';
        for (let i = 0; i < perBatch; i++) {
          const entry = training[(i + iteration) % training.length],
            baseline = normal.get(key(entry));
          const run = await runCorner(line, entry, (_, obs) => policy.pick(obs, false));
          const delta = (baseline.ms - run.ms) / 1000;
          const correctTechnique = teaching.get(key(entry)) ? run.skill : run.decisions[0].action === 0;
          const reward = !run.exit ? -5 : phase === 'skill' ? (correctTechnique ? 4 : 0) + delta : 8 * delta;
          run.decisions.forEach((d, j) => {
            const done = j === run.decisions.length - 1;
            samples.push({ ...d, done, reward: done ? reward : 0 });
          });
          episodes.push(run);
        }
        const loss = policy.update(samples);
        history.push({
          iteration: iteration + 1,
          phase,
          loss,
          decisions: samples.length,
          ...summary(episodes),
        });
        onProgress({ mode, iteration: iteration + 1, total: 2 * batches });
      }
      // Fixed checkpoints are evaluated on held-out entries only after all optimisation.
      const evaluations = [];
      for (const { iteration, model } of saved) {
        const frozen = new BendPolicy(0, model),
          rows = [];
        try {
          for (const entry of testing) {
            const record =
              entry.speed === 185 && entry.offset === 0 && [batches, 2 * batches].includes(iteration);
            const r = await runCorner(line, entry, (_, obs) => frozen.pick(obs, true), record);
            if (record) {
              r.replay.controls.source = 'bend-skill-policy';
              r.replay.controls.skillSection = entry.section;
              r.replay.controls.skillDecisions = r.decisions;
              atomicJson(
                path.join(
                  out,
                  mode + '-' + iteration + (entry.section === 'gentle' ? '-gentle' : '') + '.json',
                ),
                r.replay,
              );
            }
            if (JSON.stringify(r.gate) !== JSON.stringify(normal.get(key(entry)).gate))
              throw Error('Control entry inconsistent');
            rows.push({ ...compact(r), actions: r.decisions.map((d) => d.action) });
          }
        } finally {
          frozen.dispose();
        }
        evaluations.push({ iteration, ...summary(rows), rows });
      }
      report.rows.push({
        mode,
        history,
        evaluations,
        skillModel: saved.find((c) => c.iteration === batches).model,
        model: policy.save(),
      });
    } finally {
      policy.dispose();
    }
  }
  report.repeat = await trainRepeat(
    line,
    report.rows.find((r) => r.mode === 'imitation').model,
    out,
    onProgress,
  );
  report.completedAt = new Date().toISOString();
  atomicJson(path.join(out, 'report.json'), report);
  return report;
}

if (
  (parentPort && workerData?.kind === 'bend-training') ||
  process.argv[1] === fileURLToPath(import.meta.url)
) {
  const progress = (p) =>
    parentPort ? parentPort.postMessage(p) : console.log(p.mode, p.iteration + '/' + p.total);
  const report = await trainBend(
    progress,
    parentPort ? workerData : { seed: Number(process.env.BEND_SEED ?? 42) },
  );
  if (!parentPort)
    console.log(
      JSON.stringify(
        report.rows.map((r) => ({
          mode: r.mode,
          final: r.evaluations.at(-1).clean,
          skill: r.evaluations.at(4).skill,
        })),
      ),
    );
}
