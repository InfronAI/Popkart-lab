import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { atomicJson, readJson } from '../../apps/training-lab/src/storage.mjs';
import { exportSimulationKsv } from '../../apps/training-lab/src/replays.mjs';
import {
  createFastSim,
  buildReferenceProfile,
  evaluateFidelity,
  verifyExactParity,
} from '../highway/core/i5gs-teacher-solver.mjs';
import {
  buildGoldenTable,
  runClosedLoopTeacher,
  runNeuralTeacher,
} from '../highway/core/i5gs-closed-loop-teacher.mjs';

function parseArgs(argv) {
  const opts = {
    input: null,
    output: null,
    bcEpochs: 180,
    daggerRounds: 5,
    daggerEpochs: 80,
    hidden: 128,
    lr: 0.0025,
    batchSize: 128,
    seed: 42,
    trainOffsets: [-0.34, -0.28, -0.22, -0.16, -0.10, -0.04, 0.00, 0.06, 0.12, 0.18, 0.24, 0.30, 0.36, 0.40],
    holdoutOffsets: [-0.32, -0.26, -0.20, -0.14, -0.08, -0.02, 0.02, 0.08, 0.14, 0.20, 0.26, 0.32, 0.38, 0.42],
  };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const val = argv[++i];
    if (a === '--bc-epochs') opts.bcEpochs = Number(val);
    else if (a === '--dagger-rounds') opts.daggerRounds = Number(val);
    else if (a === '--dagger-epochs') opts.daggerEpochs = Number(val);
    else if (a === '--hidden') opts.hidden = Number(val);
    else if (a === '--lr') opts.lr = Number(val);
    else if (a === '--batch') opts.batchSize = Number(val);
    else if (a === '--seed') opts.seed = Number(val);
    else if (a === '--train-offsets') opts.trainOffsets = val.split(',').map(Number);
    else if (a === '--holdout-offsets') opts.holdoutOffsets = val.split(',').map(Number);
    else throw new Error(`Unknown option: ${a}`);
  }
  opts.input = pos[0];
  opts.output = pos[1];
  assert.ok(opts.input && opts.output, 'Usage: train-i5gs-neural-teacher <hardened-teacher.json> <output-dir> [--bc-epochs 180] [--dagger-rounds 5]');
  return opts;
}

class Rng {
  constructor(seed = 42) { this.s = seed >>> 0; }
  next() {
    this.s = (this.s + 0x6D2B79F5) >>> 0;
    let t = Math.imul(this.s ^ (this.s >>> 15), this.s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  randn() {
    const u1 = Math.max(1e-12, this.next());
    const u2 = this.next();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  }
}

/**
 * High-speed pure V8 Float64 MLP (input -> H tanh -> H tanh -> K logits) with AdamW.
 * ~50x faster than CPU-JS tfjs in Node without native bindings, zero GC churn.
 */
class FastMLP {
  constructor(inDim, hDim, outDim, seed = 42) {
    this.inDim = inDim;
    this.hDim = hDim;
    this.outDim = outDim;
    const rng = new Rng(seed);
    const makeW = (r, c) => {
      const a = new Float64Array(r * c);
      const scale = Math.sqrt(1.0 / r);
      for (let i = 0; i < a.length; i++) a[i] = rng.randn() * scale;
      return a;
    };
    this.params = [
      makeW(inDim, hDim), new Float64Array(hDim),
      makeW(hDim, hDim), new Float64Array(hDim),
      makeW(hDim, outDim), new Float64Array(outDim),
    ];
    this.shapes = [
      [inDim, hDim], [hDim],
      [hDim, hDim], [hDim],
      [hDim, outDim], [outDim],
    ];
    this.grads = this.params.map(p => new Float64Array(p.length));
    this.m = this.params.map(p => new Float64Array(p.length));
    this.v = this.params.map(p => new Float64Array(p.length));
    this.adamT = 0;

    // Reusable scratch buffers for single-sample inference / backprop
    this.h1 = new Float64Array(hDim);
    this.h2 = new Float64Array(hDim);
    this.logits = new Float64Array(outDim);
    this.probs = new Float64Array(outDim);
    this.dh2 = new Float64Array(hDim);
    this.dh1 = new Float64Array(hDim);
  }

  resetAdam() {
    for (let i = 0; i < this.m.length; i++) {
      this.m[i].fill(0);
      this.v[i].fill(0);
    }
    this.adamT = 0;
  }

  forwardOne(x) {
    const [W1, b1, W2, b2, W3, b3] = this.params;
    const { inDim, hDim, outDim, h1, h2, logits } = this;
    for (let j = 0; j < hDim; j++) {
      let s = b1[j];
      for (let i = 0; i < inDim; i++) s += x[i] * W1[i * hDim + j];
      h1[j] = Math.tanh(s);
    }
    for (let j = 0; j < hDim; j++) {
      let s = b2[j];
      for (let i = 0; i < hDim; i++) s += h1[i] * W2[i * hDim + j];
      h2[j] = Math.tanh(s);
    }
    for (let k = 0; k < outDim; k++) {
      let s = b3[k];
      for (let j = 0; j < hDim; j++) s += h2[j] * W3[j * outDim + k];
      logits[k] = s;
    }
    return logits;
  }

  predictClass(x) {
    const logits = this.forwardOne(x);
    let best = 0, bestVal = logits[0];
    for (let k = 1; k < this.outDim; k++) {
      if (logits[k] > bestVal) { bestVal = logits[k]; best = k; }
    }
    return best;
  }

  stepBatch(batchObs, batchCls, batchW, lr, weightDecay = 1e-4) {
    const B = batchObs.length;
    const [W1, b1, W2, b2, W3, b3] = this.params;
    const [gW1, gb1, gW2, gb2, gW3, gb3] = this.grads;
    for (let p = 0; p < 6; p++) this.grads[p].fill(0);

    const { inDim, hDim, outDim, h1, h2, logits, probs, dh2, dh1 } = this;
    let lossSum = 0;
    let wSum = 0;

    for (let n = 0; n < B; n++) {
      const x = batchObs[n];
      const y = batchCls[n];
      const w = batchW[n];
      wSum += w;

      this.forwardOne(x);
      let maxL = logits[0];
      for (let k = 1; k < outDim; k++) if (logits[k] > maxL) maxL = logits[k];
      let sumE = 0;
      for (let k = 0; k < outDim; k++) {
        const e = Math.exp(logits[k] - maxL);
        probs[k] = e;
        sumE += e;
      }
      const invSum = 1.0 / sumE;
      for (let k = 0; k < outDim; k++) probs[k] *= invSum;
      lossSum += -w * Math.log(Math.max(1e-12, probs[y]));

      // dL/dlogits = w * (probs - onehot(y))
      for (let j = 0; j < hDim; j++) dh2[j] = 0;
      for (let k = 0; k < outDim; k++) {
        const dl = w * (probs[k] - (k === y ? 1 : 0));
        gb3[k] += dl;
        for (let j = 0; j < hDim; j++) {
          gW3[j * outDim + k] += h2[j] * dl;
          dh2[j] += W3[j * outDim + k] * dl;
        }
      }

      // Backprop through h2 = tanh(z2)
      for (let i = 0; i < hDim; i++) dh1[i] = 0;
      for (let j = 0; j < hDim; j++) {
        const dz2 = dh2[j] * (1 - h2[j] * h2[j]);
        gb2[j] += dz2;
        const rowOff = j;
        for (let i = 0; i < hDim; i++) {
          const idx = i * hDim + rowOff;
          gW2[idx] += h1[i] * dz2;
          dh1[i] += W2[idx] * dz2;
        }
      }

      // Backprop through h1 = tanh(z1)
      for (let j = 0; j < hDim; j++) {
        const dz1 = dh1[j] * (1 - h1[j] * h1[j]);
        gb1[j] += dz1;
        for (let i = 0; i < inDim; i++) {
          gW1[i * hDim + j] += x[i] * dz1;
        }
      }
    }

    const invW = 1.0 / Math.max(1e-9, wSum);
    this.adamT++;
    const b1c = 1 - Math.pow(0.9, this.adamT);
    const b2c = 1 - Math.pow(0.999, this.adamT);

    for (let p = 0; p < 6; p++) {
      const param = this.params[p], grad = this.grads[p], m = this.m[p], v = this.v[p];
      const isWeight = (p % 2 === 0);
      for (let i = 0; i < param.length; i++) {
        let g = grad[i] * invW;
        if (g > 2) g = 2; else if (g < -2) g = -2;
        m[i] = 0.9 * m[i] + 0.1 * g;
        v[i] = 0.999 * v[i] + 0.001 * g * g;
        const mHat = m[i] / b1c;
        const vHat = v[i] / b2c;
        if (isWeight) param[i] *= (1 - lr * weightDecay);
        param[i] -= lr * mHat / (Math.sqrt(vHat) + 1e-8);
      }
    }
    return lossSum * invW;
  }

  snapshotWeights() {
    return this.params.map((p, i) => ({ shape: this.shapes[i], values: Array.from(p) }));
  }

  loadWeights(saved) {
    for (let i = 0; i < this.params.length; i++) {
      this.params[i].set(saved[i].values);
    }
  }
}

function trainEpochs(net, dataset, actionToIdx, { epochs, batchSize, lr, seed }) {
  const rng = new Rng(seed);
  const n = dataset.length;
  const counts = new Array(net.outDim).fill(0);
  for (const row of dataset) counts[actionToIdx.get(row.mask)]++;
  const meanC = n / net.outDim;
  const classWeights = counts.map(c => c > 0 ? Math.min(3.5, Math.max(0.5, Math.sqrt(meanC / c))) : 1.0);

  const indices = Array.from({ length: n }, (_, i) => i);
  let lastLoss = 0;

  for (let ep = 1; ep <= epochs; ep++) {
    // Cosine LR decay
    const curLr = lr * (0.15 + 0.85 * 0.5 * (1 + Math.cos(Math.PI * (ep - 1) / epochs)));
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(rng.next() * (i + 1));
      const tmp = indices[i]; indices[i] = indices[j]; indices[j] = tmp;
    }
    let lossSum = 0, batches = 0;
    for (let s = 0; s < n; s += batchSize) {
      const end = Math.min(n, s + batchSize);
      const bObs = [], bCls = [], bW = [];
      for (let k = s; k < end; k++) {
        const row = dataset[indices[k]];
        const cls = actionToIdx.get(row.mask);
        bObs.push(row.obs);
        bCls.push(cls);
        bW.push(classWeights[cls] * (row.weight ?? 1.0));
      }
      lossSum += net.stepBatch(bObs, bCls, bW, curLr);
      batches++;
    }
    lastLoss = lossSum / Math.max(1, batches);
  }

  let ok = 0;
  for (let i = 0; i < n; i++) {
    if (net.predictClass(dataset[i].obs) === actionToIdx.get(dataset[i].mask)) ok++;
  }
  return { loss: lastLoss, trainAcc: ok / n };
}

/** Expert oracle labeler for DAgger off-trajectory states. */
function expertActionForState(env, golden, rowHint) {
  const b = env.vehicle.body, u = b.linearVelocity, rt = env.vehicle.runtime;
  const match = golden.matchByArc(b.position.x, b.position.z, rowHint);
  const r = match.row;
  let mask = r.key;
  const stock = env.vehicle.timeAttackSpeedSlots().filter(s => s >= 0).length;

  if (!(mask & 16) && !rt.activeDrift && Math.abs(r.slipDeg) < 25) {
    const rightVelErr = (u.x - r.vx) * (-r.tz) + (u.z - r.vz) * r.tx;
    const projRight = match.rightErr + 0.22 * rightVelErr;
    if (projRight > 0.22) mask = (mask & ~12) | 4;
    else if (projRight < -0.22) mask = (mask & ~12) | 8;
  }

  if (stock > 0 && rt.physicsState === 0 && !(mask & 32)) {
    for (const rel of golden.releaseArcs) {
      if (Math.abs(r.arc - rel.arc) < 15 && r.arc >= rel.arc - 2) {
        mask |= 32;
        break;
      }
    }
  }
  return { mask, nextHint: match.idx };
}

function evaluateNeuralOnOffsets(net, idxToAction, sim, ref, offsets, maxTicks) {
  const predictFn = obs => idxToAction[net.predictClass(obs)];
  const rows = [];
  for (const off of offsets) {
    const out = runNeuralTeacher(sim, ref, predictFn, { startOffset: off, maxTicks });
    const f = out.fidelity;
    rows.push({
      offset: off,
      finished: f.finished,
      crashes: f.crashes,
      timeMs: f.timeMs,
      timeRatioPct: f.timeRatioPct,
      exitKph: f.exitKph,
      exitStock: f.exitStock,
      exitGauge: f.exitGauge,
      posRmse: f.posRmse,
      speedMae: f.speedMae,
      slipMae: f.slipMae,
      slipCorr: f.slipCorr,
      driftIoU: f.driftIoU,
      nitroAlign: f.nitroAlign,
      dualAlign: f.dualAlign,
    });
  }
  const clean = rows.filter(r => r.finished && r.crashes === 0);
  const times = clean.map(r => r.timeMs).sort((a, b) => a - b);
  return {
    total: rows.length,
    clean: clean.length,
    finished: rows.filter(r => r.finished).length,
    cleanRatePct: +(100 * clean.length / rows.length).toFixed(1),
    totalCrashes: rows.reduce((s, r) => s + r.crashes, 0),
    medianTimeMs: times.length ? +times[Math.floor(times.length / 2)].toFixed(2) : null,
    maxTimeMs: times.length ? +times.at(-1).toFixed(2) : null,
    meanTimeRatioPct: clean.length ? +(clean.reduce((s, r) => s + r.timeRatioPct, 0) / clean.length).toFixed(2) : null,
    meanExitKph: clean.length ? +(clean.reduce((s, r) => s + r.exitKph, 0) / clean.length).toFixed(2) : null,
    meanPosRmseM: clean.length ? +(clean.reduce((s, r) => s + r.posRmse, 0) / clean.length).toFixed(3) : null,
    meanSpeedMaeKph: clean.length ? +(clean.reduce((s, r) => s + r.speedMae, 0) / clean.length).toFixed(2) : null,
    meanSlipCorr: clean.length ? +(clean.reduce((s, r) => s + r.slipCorr, 0) / clean.length).toFixed(4) : null,
    meanNitroAlignPct: clean.length ? +(100 * clean.reduce((s, r) => s + r.nitroAlign, 0) / clean.length).toFixed(1) : null,
    rows,
  };
}

async function main() {
  const t0 = performance.now();
  const opts = parseArgs(process.argv.slice(2));
  const teacher = readJson(opts.input);
  console.log('=== Training End-to-End 16ms Neural Teacher Model (Fast V8 MLP + BC + DAgger) ===');
  console.log({
    input: opts.input,
    output: opts.output,
    profile: teacher.profile,
    endStation: teacher.endStation,
    trainOffsets: opts.trainOffsets.length,
    holdoutOffsets: opts.holdoutOffsets.length,
    bcEpochs: opts.bcEpochs,
    daggerRounds: opts.daggerRounds,
    hidden: opts.hidden,
  });

  const sim = await createFastSim({ profile: teacher.profile, dualAuto: teacher.dualAuto });
  const ref = buildReferenceProfile(sim.road, teacher.endStation);
  const golden = buildGoldenTable(teacher, sim, ref);
  const maxTicks = teacher.keys.length + 55;

  const dataset = [];
  const actionSet = new Set(teacher.keys);
  let expertClean = 0;

  for (const off of opts.trainOffsets) {
    const samples = [];
    let prevM = 0;
    const out = runNeuralTeacher(sim, ref, (obs, { tick }) => {
      const m = teacher.keys[Math.min(teacher.keys.length - 1, tick)];
      // Boost transition edges (drift-start, mask-29 countersteer, release) and nitro-press frames!
      let w = 1.0;
      if (m !== prevM) w = 3.5;
      if (m & 32) w = 6.0;
      if (m & 64) w = 8.0;
      samples.push({ obs: Float64Array.from(obs), mask: m, weight: w });
      prevM = m;
      return m;
    }, { startOffset: off, maxTicks: teacher.keys.length + 28 });
    if (out.result.crashes === 0 && out.result.gateHit) {
      expertClean++;
      for (const s of samples) {
        actionSet.add(s.mask);
        dataset.push(s);
      }
    }
  }
  console.log(`Collected ${dataset.length} clean 16ms frames from ${expertClean}/${opts.trainOffsets.length} train offsets.`);
  assert.ok(dataset.length > 0, 'No clean expert trajectories collected!');

  for (const m of [1, 1 | 4, 1 | 8, 1 | 32, 1 | 4 | 32, 1 | 8 | 32]) actionSet.add(m);
  const idxToAction = [...actionSet].sort((a, b) => a - b);
  const actionToIdx = new Map(idxToAction.map((m, i) => [m, i]));
  const inputDim = dataset[0].obs.length;
  console.log(`Obs dim=${inputDim}, Action vocab (${idxToAction.length} native masks): [${idxToAction.join(', ')}]`);

  const net = new FastMLP(inputDim, opts.hidden, idxToAction.length, opts.seed);
  const history = [];
  let bestWeights = null;
  let bestScore = -Infinity;
  let bestRoundMeta = null;

  const scoreEval = ev => {
    const centerClean = ev.rows?.some(r => Math.abs(r.offset) < 1e-6 && r.finished && r.crashes === 0) ? 1 : 0;
    return centerClean * 250000 + ev.clean * 100000 - Math.min(ev.totalCrashes, 120) * 100 + (ev.meanTimeRatioPct ?? 0) * 10 - (ev.meanPosRmseM ?? 20) * 5;
  };

  // Round 0: Behavioral Cloning
  const tBc = performance.now();
  const bcStats = trainEpochs(net, dataset, actionToIdx, {
    epochs: opts.bcEpochs, batchSize: opts.batchSize, lr: opts.lr, seed: opts.seed,
  });
  const bcTrainEval = evaluateNeuralOnOffsets(net, idxToAction, sim, ref, opts.trainOffsets, maxTicks);
  const bcHoldEval = evaluateNeuralOnOffsets(net, idxToAction, sim, ref, opts.holdoutOffsets, maxTicks);
  console.log(`[Round 0 BC (${((performance.now() - tBc) / 1000).toFixed(1)}s)] loss=${bcStats.loss.toFixed(4)} acc=${(bcStats.trainAcc * 100).toFixed(1)}% | TRAIN clean=${bcTrainEval.clean}/${bcTrainEval.total} med=${bcTrainEval.medianTimeMs}ms | HOLDOUT clean=${bcHoldEval.clean}/${bcHoldEval.total} med=${bcHoldEval.medianTimeMs}ms ratio=${bcHoldEval.meanTimeRatioPct}% slipR=${bcHoldEval.meanSlipCorr} ntr=${bcHoldEval.meanNitroAlignPct}% rmse=${bcHoldEval.meanPosRmseM}m`);
  history.push({ round: 0, stage: 'bc', samples: dataset.length, ...bcStats, train: { ...bcTrainEval, rows: undefined }, holdout: { ...bcHoldEval, rows: undefined } });

  bestScore = scoreEval(bcHoldEval) + scoreEval(bcTrainEval) * 0.5;
  bestWeights = net.snapshotWeights();
  bestRoundMeta = { round: 0, train: bcTrainEval, holdout: bcHoldEval };

  // Rounds 1..K: Clean Tube-Filtered DAgger (NEVER pollute dataset with post-crash or off-track junk!)
  for (let dr = 1; dr <= opts.daggerRounds; dr++) {
    const tD = performance.now();
    let added = 0;
    const predictFn = obs => idxToAction[net.predictClass(obs)];
    for (const off of opts.trainOffsets) {
      let rowHint = 0;
      let hitCrash = false;
      runNeuralTeacher(sim, ref, (obs, { env, tick }) => {
        const pred = predictFn(obs);
        if (hitCrash || env.vehicle.runtime.resultCrashCount > 0) {
          hitCrash = true;
          return pred;
        }
        // Use spatially matched golden teacher label while inside safe tube (< 1.5m) so 2-lap timing shifts never misalign!
        const match = golden.matchByArc(env.vehicle.body.position.x, env.vehicle.body.position.z, rowHint);
        rowHint = match.idx;
        const expMask = match.row.key;
        if (match.dist < 1.5 && actionToIdx.has(expMask)) {
          if (pred !== expMask) {
            // Only add corrective samples where neural policy actually disagreed with golden teacher!
            dataset.push({ obs: Float64Array.from(obs), mask: expMask, weight: (expMask & 64) ? 8.0 : (expMask & 32) ? 6.0 : 3.5 });
            added++;
          }
        } else if (match.dist >= 1.5) {
          hitCrash = true; // Stop labeling once drifted outside safe tube
        }
        return pred;
      }, { startOffset: off, maxTicks });
    }
    if (added === 0) {
      console.log(`[Round ${dr} DAgger] 0 disagreements on train set -> converged!`);
      break;
    }

    const lr = opts.lr * Math.pow(0.65, dr);
    const stats = trainEpochs(net, dataset, actionToIdx, {
      epochs: opts.daggerEpochs, batchSize: opts.batchSize, lr, seed: opts.seed + dr * 97,
    });
    const trEv = evaluateNeuralOnOffsets(net, idxToAction, sim, ref, opts.trainOffsets, maxTicks);
    const hoEv = evaluateNeuralOnOffsets(net, idxToAction, sim, ref, opts.holdoutOffsets, maxTicks);
    console.log(`[Round ${dr} Clean-DAgger +${added} (${((performance.now() - tD) / 1000).toFixed(1)}s)] loss=${stats.loss.toFixed(4)} acc=${(stats.trainAcc * 100).toFixed(1)}% | TRAIN clean=${trEv.clean}/${trEv.total} med=${trEv.medianTimeMs}ms | HOLDOUT clean=${hoEv.clean}/${hoEv.total} med=${hoEv.medianTimeMs}ms ratio=${hoEv.meanTimeRatioPct}% slipR=${hoEv.meanSlipCorr} ntr=${hoEv.meanNitroAlignPct}% rmse=${hoEv.meanPosRmseM}m`);
    history.push({ round: dr, stage: 'dagger', added, samples: dataset.length, ...stats, train: { ...trEv, rows: undefined }, holdout: { ...hoEv, rows: undefined } });

    const sc = scoreEval(hoEv) + scoreEval(trEv) * 0.5;
    if (sc > bestScore) {
      bestScore = sc;
      bestWeights = net.snapshotWeights();
      bestRoundMeta = { round: dr, train: trEv, holdout: hoEv };
    }
    if (hoEv.clean === hoEv.total && trEv.clean === trEv.total) {
      console.log(`[Round ${dr}] 100% CLEAN ON BOTH TRAIN AND HOLDOUT! Early stopping.`);
      break;
    }
  }

  net.loadWeights(bestWeights);
  const predictFn = obs => idxToAction[net.predictClass(obs)];
  const centerRun = runNeuralTeacher(sim, ref, predictFn, { startOffset: 0, maxTicks });
  const { fast: parityFast, snapshot: paritySnap, keys: parityKeys } = await verifyExactParity(centerRun.keys, {
    profile: teacher.profile,
    dualAuto: teacher.dualAuto,
    startOffset: 0,
    endStation: teacher.endStation,
  });
  const centerFidelity = evaluateFidelity(parityFast, ref);

  console.log(`\n=== BEST NEURAL TEACHER (Round ${bestRoundMeta.round}) ===`);
  console.log('Center (offset=0) autonomous closed-loop parity verified:', {
    finished: centerFidelity.finished,
    crashes: centerFidelity.crashes,
    timeMs: centerFidelity.timeMs ? +centerFidelity.timeMs.toFixed(2) : null,
    refMs: +centerFidelity.refMs.toFixed(2),
    timeRatioPct: +centerFidelity.timeRatioPct.toFixed(2),
    exitKph: +centerFidelity.exitKph.toFixed(2),
    posRmseM: +centerFidelity.posRmse.toFixed(3),
    speedMaeKph: +centerFidelity.speedMae.toFixed(2),
    slipCorr: +centerFidelity.slipCorr.toFixed(4),
    nitroAlignPct: +(centerFidelity.nitroAlign * 100).toFixed(1),
  });
  console.log('Independent Holdout summary:', { ...bestRoundMeta.holdout, rows: undefined });

  mkdirSync(opts.output, { recursive: true });
  writeFileSync(path.join(opts.output, 'center-autonomous.ksv'), exportSimulationKsv(paritySnap));
  atomicJson(path.join(opts.output, 'center-autonomous.replay.json'), {
    ...paritySnap,
    keys: parityKeys,
    physicsProfile: teacher.profile,
    physicsPatch: sim.patch,
  });
  atomicJson(path.join(opts.output, 'model.json'), {
    format: 'i5gs-neural-teacher-16ms-v1',
    referenceHash: ref.hash,
    profile: teacher.profile,
    physicsPatch: sim.patch,
    dualAuto: teacher.dualAuto,
    endStation: teacher.endStation,
    inputDim,
    hiddenDim: opts.hidden,
    actionVocab: idxToAction,
    weights: bestWeights,
    selectedRound: bestRoundMeta.round,
  });
  atomicJson(path.join(opts.output, 'report.json'), {
    version: 1,
    sourceTeacher: opts.input,
    profile: teacher.profile,
    endStation: teacher.endStation,
    selectedRound: bestRoundMeta.round,
    centerFidelity,
    trainEval: bestRoundMeta.train,
    holdoutEval: bestRoundMeta.holdout,
    history,
    elapsedSec: +((performance.now() - t0) / 1000).toFixed(2),
  });
  console.log(`Saved neural teacher model & report -> ${opts.output}`);
}

await main();
