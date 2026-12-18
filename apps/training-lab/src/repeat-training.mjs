// Fit the decision taken on releasing the first drift, keeping both entry decisions frozen.
import { BendPolicy } from './bend-policy.mjs';
import { runCorner, trainEntries, testEntries } from './bend-course.mjs';
import { atomicJson } from './storage.mjs';
import path from 'node:path';

const plans = [
  null,
  ...[640, 960, 1120, 1280, 1440, 1600].flatMap((waitMs) =>
    [160, 224, 288, 352].map((holdMs) => ({ waitMs, holdMs })),
  ),
];
const scales = { speed: 30, lateral: 15, turn: 0.35, cooldownMs: 300, holdMs: 160, gauge: 0.4 };
function distance(a, b, scales) {
  return Object.entries(scales).reduce((d, [key, scale]) => d + ((a[key] - b[key]) / scale) ** 2, 0);
}
export function chooseFollowup(model, state, goal) {
  if (!model.samples.length) return { action: 0, value: 0 };
  const neighbors = model.samples
    .map((sample) => ({ sample, d: distance(state, sample.state, model.scales) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, model.neighbors);
  const weights = neighbors.map((n) => 1 / (0.001 + n.d));
  const total = weights.reduce((a, b) => a + b, 0);
  const scores = model.plans.map(
    (_, i) => neighbors.reduce((sum, n, j) => sum + weights[j] * n.sample.scores[goal][i], 0) / total,
  );
  const value = Math.max(...scores);
  return { action: scores.indexOf(value), value };
}
export function repeatOutcome(r) {
  const repeated = r.accepted === 2 && r.requests.length === 2;
  // The command must consume an open window and set native physics state 2 on the edge itself.
  const boosted = (t) => t !== undefined && r.boosts.includes(t);
  return {
    exit: r.exit,
    ms: r.ms,
    kmh: r.kmh,
    accepted: r.accepted,
    repeated,
    collisions: r.collisions,
    doubleBoost: repeated && boosted(r.firstTapMs) && boosted(r.repeatTapMs),
    refills: r.refills,
    charge: 100 * (r.refills + r.gaugeAtExit - r.gaugeAtEntry),
    gaugePct: 100 * r.gaugeAtExit,
  };
}
export async function trainRepeat(line, entryModel, out, onProgress) {
  const frozen = new BendPolicy(0, entryModel);
  const model = { format: 'kart-repeat-knn-v1', neighbors: 3, scales, plans, samples: [] };
  const rows = [],
    run = (entry, decide, record = false) =>
      runCorner(line, entry, (_, obs) => frozen.pick(obs, true), record, decide);
  try {
    for (const [j, entry] of trainEntries.entries()) {
      const baseline = await run(entry, () => null);
      if (baseline.releaseState) {
        const scores = { practice: [], pace: [] };
        for (const [i, plan] of plans.entries()) {
          const attempt = i ? await run(entry, () => plan) : baseline;
          const outcome = repeatOutcome(attempt);
          const timeGain = (baseline.ms - attempt.ms) / 1000;
          const valid = outcome.exit && (i === 0 || outcome.repeated);
          // Pace gives equal times to the simpler plan. Practice rewards two distinct boosts separately.
          scores.pace.push(valid ? timeGain : -10);
          scores.practice.push(
            valid ? timeGain + Number(outcome.repeated) * 2 + Number(outcome.doubleBoost) * 2 : -10,
          );
        }
        model.samples.push({ entry, state: baseline.releaseState, scores });
      }
      onProgress({ mode: 'repeat', iteration: j + 1, total: trainEntries.length + testEntries.length });
    }
    let savedDouble = false;
    for (const [j, entry] of testEntries.entries()) {
      const baseline = await run(entry, () => null);
      const row = { entry, gate: baseline.gate, single: repeatOutcome(baseline) };
      for (const goal of ['practice', 'pace']) {
        let pick;
        const record = entry.offset === 0 && entry.speed === 185;
        const r = await run(
          entry,
          (s) => {
            pick = chooseFollowup(model, s, goal);
            return model.plans[pick.action];
          },
          record || (!savedDouble && goal === 'practice'),
        );
        if (
          JSON.stringify(baseline.gate) !== JSON.stringify(r.gate) ||
          baseline.firstRelease !== r.firstRelease ||
          JSON.stringify(baseline.releaseState) !== JSON.stringify(r.releaseState)
        )
          throw Error('Pre-drift decision vehicle state inconsistent.');
        row[goal] = {
          ...repeatOutcome(r),
          action: pick?.action ?? 0,
          firstRelease: r.firstRelease,
          repeatAt: r.repeatAt,
        };
        const example = !savedDouble && goal === 'practice' && r.exit && row[goal].doubleBoost;
        if (record || example) {
          const controls = r.replay.controls;
          controls.source = 'bend-skill-policy';
          controls.skillSection = 'sharp';
          controls.skillEntry = entry;
          controls.skillDecisions = [...r.decisions];
          if (pick)
            controls.skillDecisions.push({
              phase: 2,
              ms: r.firstRelease,
              ...pick,
              plan: plans[pick.action],
              state: r.releaseState,
              goal,
            });
          if (record) atomicJson(path.join(out, 'repeat-' + goal + '.json'), r.replay);
          if (example) {
            atomicJson(path.join(out, 'repeat-double.json'), r.replay);
            savedDouble = true;
          }
        }
      }
      rows.push(row);
      onProgress({
        mode: 'repeat',
        iteration: trainEntries.length + j + 1,
        total: trainEntries.length + testEntries.length,
      });
    }
  } finally {
    frozen.dispose();
  }
  return { base: 'imitation-16', model, rows };
}
