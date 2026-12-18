import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { atomicJson } from './storage.mjs';
import { dataDirectory } from './user-context.mjs';
import { loadBendBase } from './bend-base.mjs';
import { runCorner, trainEntries, testEntries } from './bend-course.mjs';
import { chooseFollowup } from './repeat-training.mjs';

export function linkControl(choose, ordinary = false) {
  let choice, releaseMs, windowMs, secondMs, firstPress, secondPress;
  return {
    release(state, ms) {
      choice = choose(state);
      releaseMs = ms;
    },
    tick(mask, t, v, prior) {
      const plan = choice.plan,
        ready = v.runtime.driftLifecycleB50 > 0;
      if (ready && windowMs === undefined) windowMs = t;
      if (!plan) {
        if (ready && firstPress === undefined) {
          firstPress = t;
          return prior & 1 ? [mask & ~1, mask] : mask;
        }
        return mask;
      }
      if (secondMs === undefined && windowMs !== undefined && t > releaseMs && t - windowMs >= plan.wait)
        secondMs = t;
      if (secondMs === undefined) return mask;
      const age = t - secondMs;
      if (age < plan.hold) return 24; // Second drift with throttle up.
      if (ordinary && firstPress === undefined) {
        firstPress = t;
        return 1;
      }
      if (age < plan.hold + plan.counter + (ordinary ? 16 : 0)) return 4; // Countersteer without throttle for the selected duration.
      if (firstPress === undefined) {
        firstPress = t;
        return 1;
      }
      if (ready && secondPress === undefined && t > firstPress) {
        secondPress = t;
        return [mask & ~1, mask];
      }
      return mask;
    },
    result() {
      return { choice, releaseMs, windowMs, secondMs, firstPress, secondPress };
    },
  };
}

const plans = [
  null,
  ...[0, 80, 160].flatMap((wait) =>
    [64, 128, 192, 256, 320].flatMap((hold) => [16, 64].map((counter) => ({ wait, hold, counter }))),
  ),
];

export function linkEvidence(replay, gateMs) {
  const trace = replay.controls;
  const requests = trace.driftStarts.filter((e) => e.timeMs >= gateMs);
  const boosts = replay.shortBoostActivations.filter((t) => t >= gateMs);
  const second = requests[1]?.timeMs;
  const sample = trace.samples.find(([a, b]) => a <= second && b > second);
  const release = trace.samples.find(([a, , mask]) => a > second && !(mask & 16))?.[0];
  const counter = trace.samples.find(([a, , mask]) => a >= release && mask === 4)?.[0];
  const twoDrifts =
    requests.length === 2 && requests.every((e) => e.direction === -1 && e.outcome === 'accepted');
  const double =
    twoDrifts && boosts.length === 2 && boosts[0] >= release && boosts[1] > boosts[0] && sample?.[2] === 24;
  const firstThrottle = trace.commands.find((e) => e.kind === 'forward-down' && e.timeMs >= second)?.timeMs;
  const link = double && counter >= release && counter < firstThrottle && firstThrottle === boosts[0];
  return { twoDrifts, double, link, second, release, counter, boosts };
}
export async function trainLink(id, baseId, onProgress = () => {}) {
  const { parent, line, frozen } = loadBendBase(baseId),
    out = path.join(dataDirectory(), 'bend-training', id);
  const model = {
    format: 'kart-link-knn-v1',
    plans,
    neighbors: 3,
    scales: { speed: 25, lateral: 12, turn: 0.3, holdMs: 160, x: 4, z: 8 },
    samples: [],
  };
  const rows = [];
  const progress = (i) =>
    onProgress({ mode: 'link', iteration: i, total: trainEntries.length + testEntries.length });
  async function run(entry, pick, ordinary = false) {
    const control = linkControl(pick, ordinary);
    const r = await runCorner(line, entry, (_, obs) => frozen.pick(obs, true), true, undefined, control);
    const { choice, releaseMs, windowMs } = control.result();
    const evidence = linkEvidence(r.replay, r.gate.time);
    const metrics = {
      exit: r.exit,
      ms: r.ms,
      kmh: r.kmh,
      collisions: r.collisions,
      releaseMs,
      windowMs,
      state: r.releaseState,
      ...choice,
      ...evidence,
    };
    return { r, metrics };
  }
  try {
    for (const [i, entry] of trainEntries.entries()) {
      const base = (await run(entry, () => ({ plan: null }))).metrics;
      if (base.state) {
        const scores = { practice: [], pace: [] };
        for (const [index, plan] of plans.entries()) {
          const v = index ? (await run(entry, () => ({ plan }))).metrics : base;
          const gain = (base.ms - v.ms) / 1000;
          scores.practice.push(v.exit ? gain + Number(v.twoDrifts) + 4 * Number(v.link) : -10);
          scores.pace.push(v.exit ? gain : -10);
        }
        model.samples.push({ entry, state: base.state, scores });
      }
      progress(i + 1);
    }
    for (const [i, entry] of testEntries.entries()) {
      const row = { entry };
      const central = entry.speed === 185 && entry.offset === 0;
      for (const goal of ['single', 'practice', 'ordinary', 'pace']) {
        const { r, metrics } = await run(
          entry,
          (state) => {
            if (goal === 'single') return { plan: null, action: 0 };
            if (goal === 'ordinary') return { plan: row.practice.plan, action: row.practice.action };
            const pick = chooseFollowup(model, state, goal);
            return { ...pick, plan: plans[pick.action] };
          },
          goal === 'ordinary',
        );
        row[goal] = metrics;
        if (goal === 'single') row.gate = r.gate;
        if (
          JSON.stringify(row.gate) !== JSON.stringify(r.gate) ||
          row.single.releaseMs !== metrics.releaseMs ||
          JSON.stringify(row.single.state) !== JSON.stringify(metrics.state)
        )
          throw Error('Link Comparison First Drift Vehicle State Inconsistent');
        if (central) {
          const c = r.replay.controls;
          c.source = 'bend-skill-policy';
          c.skillEntry = entry;
          c.skillSection = 'link';
          c.skillDecisions = [...r.decisions];
          if (metrics.releaseMs !== undefined)
            c.skillDecisions.push({
              phase: 5,
              ms: metrics.releaseMs,
              state: metrics.state,
              plan: metrics.plan,
              value: metrics.value,
              goal,
            });
          c.linkEvents = {
            window: metrics.windowMs,
            second: metrics.second,
            release: metrics.release,
            counter: metrics.counter,
            boosts: metrics.boosts,
          };
          atomicJson(path.join(out, 'link-' + goal + '.json'), r.replay);
        }
      }
      rows.push(row);
      progress(trainEntries.length + i + 1);
    }
  } finally {
    frozen.dispose();
  }
  const report = {
    id,
    kind: 'link',
    version: 1,
    track: parent.track,
    vehicle: parent.vehicle,
    baseId,
    baseSeed: parent.seed,
    baseCheckpoint: 'imitation-16',
    referenceHash: parent.referenceHash,
    model,
    rows,
    completedAt: new Date().toISOString(),
  };
  atomicJson(path.join(out, 'report.json'), report);
  return report;
}
if (parentPort && workerData?.kind === 'link')
  await trainLink(workerData.id, workerData.baseId, (p) => parentPort.postMessage(p));
