import { readFileSync } from 'node:fs';
import path from 'node:path';
import { summarizeEvaluation } from './policy.mjs';

// Each episode mean is calculated over its own number of valid route matches.
export function referenceAverage(episodes) {
  let sum = 0, samples = 0;
  for (const episode of episodes) {
    const n = episode.referenceSamples, mean = episode.referenceErrorMeters;
    if (!Number.isSafeInteger(n) || n < 0) return {};
    if (!n) continue;
    if (!Number.isFinite(mean) || mean < 0) return {};
    sum += n * mean;
    samples += n;
  }
  return { referenceErrorMeters: samples ? sum / samples : null, referenceSamples: samples };
}

function sameEvaluation(row, episodes) {
  const summary = summarizeEvaluation(episodes);
  return row.evalBestMs === summary.bestMs && row.medianMs === summary.medianMs &&
    row.completionRate === summary.completionRate;
}

function restoreFirstDrift(progress, config, directory) {
  const first = progress.history?.find(row => row.iteration === 1);
  if (!first || first.firstDriftPractice) return;
  let report;
  try { report = JSON.parse(readFileSync(path.join(directory, 'verified-first-drift.json'), 'utf8')); }
  catch { return; }
  const reading = report?.firstDriftPractice;
  if (!reading || report.taskId !== path.basename(directory) || report.seed !== config.seed ||
      typeof report.referenceHash !== 'string' || report.referenceHash.slice(0, 24) !== config.referenceId ||
      report.referenceHash.split(':')[1] !== String(config.referencePlayer) ||
      reading.steps !== first.steps || reading.source !== 'verified-seed') return;
  if (['loss', 'reward', 'meanValue', 'policyEntropy'].every(k => Number.isFinite(first[k]) && first[k] === report.checks?.[k]))
    first.firstDriftPractice = reading;
}

// Early logs stored episode steps in "steps". Attach them only when the entire
// ordered sequence agrees with the recorded evaluations, including all starts.
export function restoreReferenceHistory(progress, config, directory) {
  if (!config.referenceId) return;
  restoreFirstDrift(progress, config, directory);
  const rows = (progress.history || []).filter(row => Object.hasOwn(row, 'evalBestMs'));
  if (!rows.some(row => !Object.hasOwn(row, 'referenceSamples'))) return;
  const size = config.evaluationEpisodes;
  const last = progress.evaluation;
  const savedRow = rows.find(row => row.steps === last?.atSteps);
  if (savedRow && last.episodes?.length === size && sameEvaluation(savedRow, last.episodes))
    Object.assign(savedRow, referenceAverage(last.episodes));
  if (!rows.some(row => !Object.hasOwn(row, 'referenceSamples'))) return;
  let episodes;
  try {
    const log = readFileSync(path.join(directory, 'episodes.jsonl'), 'utf8');
    episodes = log.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(e => e.kind === 'evaluation');
  } catch {
    return;
  }
  if (episodes.length !== rows.length * size) return;
  const batches = rows.map((row, i) => episodes.slice(i * size, (i + 1) * size));
  if (!batches.every((batch, i) => batch.every((e, index) =>
    e.index === index && (e.trainingSteps === undefined || e.trainingSteps === rows[i].steps)) &&
    sameEvaluation(rows[i], batch))) return;
  rows.forEach((row, i) => {
    if (!Object.hasOwn(row, 'referenceSamples')) Object.assign(row, referenceAverage(batches[i]));
  });
}
