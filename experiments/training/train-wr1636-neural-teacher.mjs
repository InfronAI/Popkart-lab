import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import {
  createWr1636Session,
  replayWr1636EdgeTicks,
  WR1636_OBS_DIM,
  STEER_MODE_COUNT,
  WR1636_VEHICLE_ID,
  WR1636_TICK_MS,
} from '../highway/core/wr1636-runtime.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const CPP_SRC = path.join(REPO_ROOT, 'experiments/shared/wr1636-mlp-trainer.cpp');
const CPP_BIN = path.join(REPO_ROOT, '.scene-cache/wr1636-mlp-trainer');
const OUT_DIM = STEER_MODE_COUNT + 4; // 5 steerMode + drift + shortBoostTap + boostPulse + exPulse = 9

function ensureTrainerBinary() {
  if (fs.existsSync(CPP_BIN) && fs.statSync(CPP_BIN).mtimeMs >= fs.statSync(CPP_SRC).mtimeMs) {
    return CPP_BIN;
  }
  fs.mkdirSync(path.dirname(CPP_BIN), { recursive: true });
  execFileSync('clang++', [
    '-O3', '-std=c++17', '-DACCELERATE_NEW_LAPACK', '-framework', 'Accelerate',
    CPP_SRC, '-o', CPP_BIN,
  ], { stdio: 'inherit' });
  return CPP_BIN;
}

function parseArgs(argv) {
  const opts = {
    teacher: 'results/wr-1636/wr01-1m31s296-stock1636.json',
    extraTeachers: [],
    output: 'results/wr-1636/neural-wr1636',
    hidden: 256,
    bcEpochs: 240,
    daggerRounds: 12,
    daggerEpochs: 100,
    lr: 0.0028,
    batchSize: 256,
    seed: 42,
    trainOffsets: [-0.14, -0.09, -0.05, -0.02, 0.0, 0.02, 0.05, 0.09, 0.14],
    holdoutOffsets: [-0.15, -0.10, -0.06, -0.03, -0.01, 0.01, 0.03, 0.06, 0.10, 0.15],
  };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const val = argv[++i];
    if (a === '--hidden') opts.hidden = Number(val);
    else if (a === '--bc-epochs') opts.bcEpochs = Number(val);
    else if (a === '--dagger-rounds') opts.daggerRounds = Number(val);
    else if (a === '--dagger-epochs') opts.daggerEpochs = Number(val);
    else if (a === '--lr') opts.lr = Number(val);
    else if (a === '--batch') opts.batchSize = Number(val);
    else if (a === '--seed') opts.seed = Number(val);
    else if (a === '--extra') opts.extraTeachers = val.split(',').filter(Boolean);
    else if (a === '--train-offsets') opts.trainOffsets = val.split(',').map(Number);
    else if (a === '--holdout-offsets') opts.holdoutOffsets = val.split(',').map(Number);
    else throw new Error(`Unknown option: ${a}`);
  }
  if (pos[0]) opts.teacher = pos[0];
  if (pos[1]) opts.output = pos[1];
  return opts;
}

/**
 * 3-Hidden-Layer Residual MLP matching wr1636-mlp-trainer.cpp exactly:
 *   h1 = tanh(x * W1 + b1)
 *   h2 = h1 + tanh(h1 * W2 + b2)
 *   h3 = h2 + tanh(h2 * W3 + b3)
 *   logits = h3 * W4 + b4
 */
class ResidualMLP {
  constructor(inDim, hDim, outDim = OUT_DIM) {
    this.inDim = inDim;
    this.hDim = hDim;
    this.outDim = outDim;
    this.shapes = [
      [inDim, hDim], [hDim],
      [hDim, hDim], [hDim],
      [hDim, hDim], [hDim],
      [hDim, outDim], [outDim],
    ];
    this.sizes = this.shapes.map(s => s.reduce((a, b) => a * b, 1));
    this.params = this.sizes.map(n => new Float32Array(n));
    this.h1 = new Float32Array(hDim);
    this.h2 = new Float32Array(hDim);
    this.h3 = new Float32Array(hDim);
    this.logits = new Float32Array(outDim);
  }

  loadBinary(filePath) {
    const buf = fs.readFileSync(filePath);
    let off = 0;
    for (let i = 0; i < this.params.length; i++) {
      const byteLen = this.sizes[i] * 4;
      const view = new Float32Array(buf.buffer, buf.byteOffset + off, this.sizes[i]);
      this.params[i].set(view);
      off += byteLen;
    }
  }

  saveBinary(filePath) {
    const totalFloats = this.sizes.reduce((a, b) => a + b, 0);
    const all = new Float32Array(totalFloats);
    let off = 0;
    for (let i = 0; i < this.params.length; i++) {
      all.set(this.params[i], off);
      off += this.sizes[i];
    }
    fs.writeFileSync(filePath, Buffer.from(all.buffer, all.byteOffset, all.byteLength));
  }

  cloneWeights() {
    return this.params.map(p => new Float32Array(p));
  }

  loadWeights(w) {
    for (let i = 0; i < this.params.length; i++) this.params[i].set(w[i]);
  }

  forward(x) {
    const [W1, b1, W2, b2, W3, b3, W4, b4] = this.params;
    const { inDim, hDim, outDim, h1, h2, h3, logits } = this;
    for (let j = 0; j < hDim; j++) {
      let s = b1[j];
      for (let i = 0; i < inDim; i++) s += x[i] * W1[i * hDim + j];
      h1[j] = Math.tanh(s);
    }
    for (let j = 0; j < hDim; j++) {
      let s = b2[j];
      for (let i = 0; i < hDim; i++) s += h1[i] * W2[i * hDim + j];
      h2[j] = h1[j] + Math.tanh(s);
    }
    for (let j = 0; j < hDim; j++) {
      let s = b3[j];
      for (let i = 0; i < hDim; i++) s += h2[i] * W3[i * hDim + j];
      h3[j] = h2[j] + Math.tanh(s);
    }
    for (let k = 0; k < outDim; k++) {
      let s = b4[k];
      for (let j = 0; j < hDim; j++) s += h3[j] * W4[j * outDim + k];
      logits[k] = s;
    }
    return logits;
  }

  predictAction(xNorm, gates) {
    const L = this.forward(xNorm);
    let bestSteer = 0, bestVal = L[0];
    for (let k = 1; k < STEER_MODE_COUNT; k++) {
      if (L[k] > bestVal) { bestVal = L[k]; bestSteer = k; }
    }
    return {
      steerMode: bestSteer,
      driftHeld: L[5] > 0 ? 1 : 0,
      shortBoostTap: (gates.canTap && L[6] > 0) ? 1 : 0,
      boostPulse: (gates.canBoost && L[7] > 0) ? 1 : 0,
      exPulse: (gates.canEx && L[8] > 0) ? 1 : 0,
    };
  }

  serialize(mean, std) {
    return {
      format: 'wr1636-resmlp-teacher-v1',
      vehicleId: WR1636_VEHICLE_ID,
      trackId: 'village_R01',
      physicsProfile: 'stock-1636',
      tickMs: WR1636_TICK_MS,
      inDim: this.inDim,
      hidden: this.hDim,
      outDim: this.outDim,
      residualLayers: 3,
      mean: Array.from(mean, v => +v.toFixed(6)),
      std: Array.from(std, v => +v.toFixed(6)),
      shapes: this.shapes,
      weights: this.params.map(p => Array.from(p, v => +v.toFixed(5))),
    };
  }
}

function writeBinaryDataset(filePath, dataset, inDim, hDim) {
  const N = dataset.length;
  const hdr = new Int32Array([N, inDim, hDim, OUT_DIM]);
  const X = new Float32Array(N * inDim);
  const Y = new Uint8Array(N * 8);
  const W = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const s = dataset[i];
    X.set(s.x, i * inDim);
    const yOff = i * 8;
    Y[yOff] = s.steerMode;
    Y[yOff + 1] = s.driftHeld;
    Y[yOff + 2] = s.shortBoostTap;
    Y[yOff + 3] = s.boostPulse;
    Y[yOff + 4] = s.exPulse;
    Y[yOff + 5] = s.canTap ? 1 : 0;
    Y[yOff + 6] = s.canBoost ? 1 : 0;
    Y[yOff + 7] = s.canEx ? 1 : 0;
    W[i] = s.weight ?? 1.0;
  }
  const fd = fs.openSync(filePath, 'w');
  fs.writeSync(fd, Buffer.from(hdr.buffer));
  fs.writeSync(fd, Buffer.from(X.buffer));
  fs.writeSync(fd, Buffer.from(Y.buffer));
  fs.writeSync(fd, Buffer.from(W.buffer));
  fs.closeSync(fd);
}

function trainWithAccelerate(trainerBin, tmpDir, mlp, dataset, { epochs, batchSize, lrStart, lrEnd, seed, warmStart, wd = 1e-4 }) {
  const dataPath = path.join(tmpDir, 'data.bin');
  const wInPath = path.join(tmpDir, 'w_in.bin');
  const wOutPath = path.join(tmpDir, 'w_out.bin');
  writeBinaryDataset(dataPath, dataset, mlp.inDim, mlp.hDim);
  if (warmStart) mlp.saveBinary(wInPath);
  const out = execFileSync(trainerBin, [
    dataPath,
    warmStart ? wInPath : 'none',
    wOutPath,
    String(epochs),
    String(batchSize),
    String(lrStart),
    String(lrEnd),
    String(seed),
    String(wd),
  ], { encoding: 'utf8' });
  mlp.loadBinary(wOutPath);
  return parseFloat(out.trim());
}

function getActionGates(session) {
  const v = session.vehicle;
  const rt = v.runtime;
  const slots = v.timeAttackSpeedSlots().filter(x => x >= 0).length;
  const dualMode = v.dualBoosterMode();
  const ex = v.timeAttackTachometerExceed();
  return {
    canTap: rt.driftLifecycleB50 > 0,
    canBoost: slots > 0 || dualMode === 1 || dualMode === 2 || rt.physicsState === 3 || rt.physicsState === 4,
    canEx: !!(ex.usable && !ex.active),
  };
}

async function collectTeacherTrajectory(teacherRecord) {
  const s = await createWr1636Session({ startOffset: 0, recordReplay: false });
  const rows = [];
  for (let i = 0; i < teacherRecord.packedActions.length; i++) {
    const [steerMode, driftHeld, shortBoostTap, boostPulse, exPulse] = teacherRecord.packedActions[i];
    const obs = s.observe();
    const gates = getActionGates(s);
    const b = s.vehicle.body;
    const vel = b.linearVelocity;
    const spd = Math.hypot(vel.x, vel.z);
    const tx = spd > 1 ? vel.x / spd : b.forward.x;
    const tz = spd > 1 ? vel.z / spd : b.forward.z;
    const prev = i > 0 ? teacherRecord.packedActions[i - 1] : null;
    const isTransition = !prev || prev[0] !== steerMode || prev[1] !== driftHeld || shortBoostTap || boostPulse || exPulse;
    rows.push({
      tick: i,
      obs: Float32Array.from(obs),
      x: b.position.x,
      z: b.position.z,
      vx: vel.x,
      vz: vel.z,
      tx,
      tz,
      prog: s.courseProgress(),
      steerMode,
      driftHeld,
      shortBoostTap,
      boostPulse,
      exPulse,
      canTap: gates.canTap,
      canBoost: gates.canBoost,
      canEx: gates.canEx,
      isTransition,
    });
    const r = s.stepStructuredAction({ steerMode, driftHeld, shortBoostTap, boostPulse, exPulse });
    if (r.finished) break;
  }
  return { rows, summary: s.summary() };
}

function matchGoldenRow(refRows, x, z, hint) {
  const lo = Math.max(0, hint - 12);
  const hi = Math.min(refRows.length - 1, hint + 60);
  let best = lo, bestD2 = Infinity;
  for (let i = lo; i <= hi; i++) {
    const dx = x - refRows[i].x, dz = z - refRows[i].z;
    const d2 = dx * dx + dz * dz;
    if (d2 < bestD2) { bestD2 = d2; best = i; }
  }
  const r = refRows[best];
  const dx = x - r.x, dz = z - r.z;
  const rightErr = dx * (-r.tz) + dz * r.tx;
  return { idx: best, row: r, rightErr, dist: Math.sqrt(bestD2) };
}

async function rolloutPolicy(mlp, mean, std, {
  startOffset = 0,
  maxTicks = 12200,
  recordReplay = false,
  refRows = null,
  collectDagger = false,
  daggerMaxDist = 3.5,
} = {}) {
  const s = await createWr1636Session({ startOffset, recordReplay });
  const xNorm = new Float32Array(WR1636_OBS_DIM);
  const daggerSamples = [];
  let hint = 0;
  let disagreements = 0;
  let firstDisagreeTick = -1;
  let maxDistToRef = 0;
  let tubeBroken = false;
  let postBreakCount = 0;

  for (let t = 0; t < maxTicks; t++) {
    const obs = s.observe();
    for (let i = 0; i < WR1636_OBS_DIM; i++) xNorm[i] = (obs[i] - mean[i]) / std[i];
    const gates = getActionGates(s);
    const pred = mlp.predictAction(xNorm, gates);

    if (refRows) {
      const b = s.vehicle.body, vel = b.linearVelocity;
      const m = matchGoldenRow(refRows, b.position.x, b.position.z, hint);
      hint = m.idx;
      if (m.dist > maxDistToRef) maxDistToRef = m.dist;

      const refIdx = (startOffset === 0 && t < refRows.length && Math.abs(m.idx - t) <= 4) ? t : m.idx;
      const ref = refRows[refIdx];
      let targetSteer = ref.steerMode;
      const targetDrift = ref.driftHeld;
      const targetTap = ref.shortBoostTap;
      const targetBoost = ref.boostPulse;
      const targetEx = ref.exPulse;

      if (startOffset !== 0 || m.dist > 0.25) {
        const dx = b.position.x - ref.x, dz = b.position.z - ref.z;
        const rightErr = dx * (-ref.tz) + dz * ref.tx;
        const rightVelErr = (vel.x - ref.vx) * (-ref.tz) + (vel.z - ref.vz) * ref.tx;
        const predRight = rightErr + 0.16 * rightVelErr;
        if (!targetDrift && !s.vehicle.runtime.activeDrift && Math.abs(predRight) > 0.20) {
          const wantLeft = predRight > 0;
          const overlap = targetSteer === 3 || targetSteer === 4;
          targetSteer = wantLeft ? (overlap ? 3 : 1) : (overlap ? 4 : 2);
        }
      }

      const disagree = (
        pred.steerMode !== targetSteer ||
        pred.driftHeld !== targetDrift ||
        (gates.canTap && pred.shortBoostTap !== targetTap) ||
        (gates.canBoost && pred.boostPulse !== targetBoost) ||
        (gates.canEx && pred.exPulse !== targetEx)
      );
      if (disagree) {
        disagreements++;
        if (firstDisagreeTick < 0) firstDisagreeTick = t;
      }

      if (collectDagger && !tubeBroken) {
        if (m.dist > daggerMaxDist || s.summary().hardCrashes > 0) {
          postBreakCount++;
          if (postBreakCount > 10) tubeBroken = true;
        }
        if (!tubeBroken && (disagree || (startOffset === 0 && t % 2 === 0) || (startOffset !== 0 && t % 4 === 0))) {
          daggerSamples.push({
            obs: Float32Array.from(obs),
            steerMode: targetSteer,
            driftHeld: targetDrift,
            shortBoostTap: targetTap,
            boostPulse: targetBoost,
            exPulse: targetEx,
            canTap: gates.canTap,
            canBoost: gates.canBoost,
            canEx: gates.canEx,
            weight: disagree ? (startOffset === 0 ? 6.0 : 3.0) : 1.0,
          });
        }
      }
    }

    const r = s.stepStructuredAction(pred);
    if (r.finished) break;
    if (r.hardCrashes >= 3 && !recordReplay) break;
  }

  return {
    session: s,
    summary: s.summary(),
    disagreements,
    firstDisagreeTick,
    maxDistToRef: +maxDistToRef.toFixed(3),
    daggerSamples,
  };
}

function formatTime(ms) {
  if (!Number.isFinite(ms)) return 'DNF';
  const m = Math.floor(ms / 60000);
  const s = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
  return `${m}:${s}`;
}

function computeNormStats(samples) {
  const mean = new Float64Array(WR1636_OBS_DIM);
  const std = new Float64Array(WR1636_OBS_DIM);
  for (const s of samples) {
    for (let i = 0; i < WR1636_OBS_DIM; i++) mean[i] += s.obs[i];
  }
  for (let i = 0; i < WR1636_OBS_DIM; i++) mean[i] /= samples.length;
  for (const s of samples) {
    for (let i = 0; i < WR1636_OBS_DIM; i++) {
      const d = s.obs[i] - mean[i];
      std[i] += d * d;
    }
  }
  for (let i = 0; i < WR1636_OBS_DIM; i++) {
    std[i] = Math.sqrt(std[i] / samples.length);
    if (std[i] < 1e-4) std[i] = 1.0;
  }
  return { mean: Float32Array.from(mean), std: Float32Array.from(std) };
}

function normalizeAll(samples, mean, std) {
  return samples.map(s => {
    const x = new Float32Array(WR1636_OBS_DIM);
    for (let i = 0; i < WR1636_OBS_DIM; i++) x[i] = (s.obs[i] - mean[i]) / std[i];
    return { ...s, x };
  });
}

async function main() {
  const tStart = performance.now();
  const trainerBin = ensureTrainerBinary();
  const opts = parseArgs(process.argv.slice(2));
  const teacherPath = path.resolve(process.cwd(), opts.teacher);
  const outDir = path.resolve(process.cwd(), opts.output);
  const tmpDir = path.join(REPO_ROOT, '.scene-cache/wr1636-train-tmp');
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  const teacherRecord = JSON.parse(fs.readFileSync(teacherPath, 'utf8'));
  console.log(`Loaded primary golden teacher: ${teacherRecord.id} (${teacherRecord.summary.finishTime}, ${teacherRecord.totalTicks} ticks)`);

  const primary = await collectTeacherTrajectory(teacherRecord);
  const refRows = primary.rows;
  console.log(`Collected ${refRows.length} primary reference ticks (fin=${formatTime(primary.summary.finishMs)}, hardCr=${primary.summary.hardCrashes}, grz=${primary.summary.chargerGrazes}, obsDim=${WR1636_OBS_DIM})`);

  // Primary WR #1 samples: upweight transition/pulse edges 2.5x so sharp 8ms timings nail cleanly
  const baseSamples = refRows.map(r => ({ ...r, weight: r.isTransition ? 2.5 : 1.0 }));
  for (const extraPath of opts.extraTeachers) {
    const rec = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), extraPath), 'utf8'));
    const extra = await collectTeacherTrajectory(rec);
    for (const r of extra.rows) baseSamples.push({ ...r, weight: r.isTransition ? 1.5 : 0.7 });
    console.log(`Added extra golden teacher: ${rec.id} (+${extra.rows.length} ticks, fin=${formatTime(extra.summary.finishMs)})`);
  }

  const { mean, std } = computeNormStats(baseSamples);
  let pool = normalizeAll(baseSamples, mean, std);
  const mlp = new ResidualMLP(WR1636_OBS_DIM, opts.hidden, OUT_DIM);

  let bestScore = -Infinity;
  let bestWeights = null;
  let bestMeta = null;
  const roundLogs = [];

  function scoreCandidate(centerRes, holdoutClean) {
    const s = centerRes.summary;
    const centerClean = (s.completed && s.hardCrashes === 0) ? 1 : 0;
    const speedBonus = s.completed ? Math.max(0, 110000 - s.finishMs) : 0;
    return (
      centerClean * 1_000_000
      + holdoutClean * 100_000
      + (s.completed ? 200_000 : 0)
      + s.distance * 10
      + speedBonus * 5
      - s.hardCrashes * 20_000
      - centerRes.disagreements * 5
    );
  }

  // Round 0: Behavior Cloning (Apple Accelerate AMX!)
  const t0 = performance.now();
  console.log(`\n=== Round 0: Behavior Cloning (${opts.bcEpochs} epochs, ResMLP ${WR1636_OBS_DIM}->${opts.hidden}x3->${OUT_DIM}, N=${pool.length}) ===`);
  const bcLoss = trainWithAccelerate(trainerBin, tmpDir, mlp, pool, {
    epochs: opts.bcEpochs,
    batchSize: opts.batchSize,
    lrStart: opts.lr,
    lrEnd: opts.lr * 0.08,
    seed: opts.seed,
    warmStart: false,
    wd: 1e-4,
  });
  const evalCenter0 = await rolloutPolicy(mlp, mean, std, { startOffset: 0, refRows, collectDagger: true });
  const c0 = evalCenter0.summary;
  let h0Clean = 0;
  if (c0.completed && c0.hardCrashes === 0) {
    for (const off of opts.holdoutOffsets) {
      const hr = await rolloutPolicy(mlp, mean, std, { startOffset: off, refRows });
      if (hr.summary.completed && hr.summary.hardCrashes === 0) h0Clean++;
    }
  }
  const sc0 = scoreCandidate(evalCenter0, h0Clean);
  bestScore = sc0;
  bestWeights = mlp.cloneWeights();
  bestMeta = { round: 0, center: c0, disagreements: evalCenter0.disagreements, holdoutClean: h0Clean, holdoutTotal: opts.holdoutOffsets.length };
  roundLogs.push({ round: 0, loss: +bcLoss.toFixed(5), poolSize: pool.length, ...bestMeta });
  console.log(
    `[R0] (${((performance.now() - t0) / 1000).toFixed(1)}s) loss=${bcLoss.toFixed(5)} | center: comp=${c0.completed} fin=${formatTime(c0.finishMs)}`
    + ` hardCr=${c0.hardCrashes} grz=${c0.chargerGrazes} dist=${c0.distance}m disagree=${evalCenter0.disagreements} firstDis=${evalCenter0.firstDisagreeTick}`
    + ` | holdout=${h0Clean}/${opts.holdoutOffsets.length}`,
  );

  // Clean Tube-DAgger Curriculum Rounds
  let centerMastered = c0.completed && c0.hardCrashes === 0;
  for (let round = 1; round <= opts.daggerRounds; round++) {
    const tr = performance.now();
    const added = [];
    const centerRoll = await rolloutPolicy(mlp, mean, std, {
      startOffset: 0, refRows, collectDagger: true, daggerMaxDist: 3.0,
    });
    for (const s of centerRoll.daggerSamples) added.push(s);

    // Phase B: once center is clean, add perturbation recovery DAgger from trainOffsets
    if (centerMastered) {
      for (const off of opts.trainOffsets.filter(o => o !== 0)) {
        const offRoll = await rolloutPolicy(mlp, mean, std, {
          startOffset: off, refRows, collectDagger: true, daggerMaxDist: 2.5,
        });
        for (const s of offRoll.daggerSamples) added.push(s);
      }
    }

    const normAdded = normalizeAll(added, mean, std);
    pool = pool.concat(normAdded);
    if (pool.length > 70000) {
      const baseCount = baseSamples.length;
      pool = pool.slice(0, baseCount).concat(pool.slice(pool.length - (70000 - baseCount)));
    }

    const lrStart = opts.lr * Math.pow(0.86, Math.min(round, 8));
    const lrEnd = lrStart * 0.08;
    const rLoss = trainWithAccelerate(trainerBin, tmpDir, mlp, pool, {
      epochs: opts.daggerEpochs,
      batchSize: opts.batchSize,
      lrStart,
      lrEnd,
      seed: opts.seed + round * 97,
      warmStart: true,
      wd: 5e-5,
    });

    const cRes = await rolloutPolicy(mlp, mean, std, { startOffset: 0, refRows });
    const cs = cRes.summary;
    if (cs.completed && cs.hardCrashes === 0) centerMastered = true;

    let hClean = 0;
    if (centerMastered) {
      for (const off of opts.holdoutOffsets) {
        const hr = await rolloutPolicy(mlp, mean, std, { startOffset: off, refRows });
        if (hr.summary.completed && hr.summary.hardCrashes === 0) hClean++;
      }
    }

    const sc = scoreCandidate(cRes, hClean);
    const isBest = sc > bestScore;
    if (isBest) {
      bestScore = sc;
      bestWeights = mlp.cloneWeights();
      bestMeta = { round, center: cs, disagreements: cRes.disagreements, holdoutClean: hClean, holdoutTotal: opts.holdoutOffsets.length };
    }
    roundLogs.push({
      round,
      loss: +rLoss.toFixed(5),
      addedSamples: added.length,
      poolSize: pool.length,
      centerCompleted: cs.completed,
      centerFinishMs: cs.finishMs,
      centerHardCrashes: cs.hardCrashes,
      centerGrazes: cs.chargerGrazes,
      centerDistance: cs.distance,
      disagreements: cRes.disagreements,
      firstDisagreeTick: cRes.firstDisagreeTick,
      holdoutClean: hClean,
      holdoutTotal: opts.holdoutOffsets.length,
      isBest,
    });

    console.log(
      `[R${round}] (${((performance.now() - tr) / 1000).toFixed(1)}s) +${added.length} (N=${pool.length}) loss=${rLoss.toFixed(5)}`
      + ` | center: comp=${cs.completed} fin=${formatTime(cs.finishMs)} hardCr=${cs.hardCrashes} grz=${cs.chargerGrazes} dist=${cs.distance}m disagree=${cRes.disagreements} firstDis=${cRes.firstDisagreeTick}`
      + ` | holdout=${hClean}/${opts.holdoutOffsets.length}${isBest ? ' *BEST*' : ''}`,
    );
  }

  // Restore best checkpoint & run full recorded rollout + independent 0.000000m verification!
  mlp.loadWeights(bestWeights);
  console.log(`\n=== Final Verification (Best Checkpoint from Round ${bestMeta.round}) ===`);
  const finalRoll = await rolloutPolicy(mlp, mean, std, { startOffset: 0, refRows, recordReplay: true });
  const finalSum = finalRoll.summary;
  const recordedEdgeTicks = finalRoll.session.getRecordedEdgeTicks();

  const verifySession = await replayWr1636EdgeTicks(recordedEdgeTicks, { recordReplay: false, stopOnFinish: false });
  const parityPosDiffM = Math.hypot(
    finalRoll.session.vehicle.body.position.x - verifySession.vehicle.body.position.x,
    finalRoll.session.vehicle.body.position.y - verifySession.vehicle.body.position.y,
    finalRoll.session.vehicle.body.position.z - verifySession.vehicle.body.position.z,
  );
  assert.ok(parityPosDiffM < 1e-6, `Neural rollout parity mismatch: ${parityPosDiffM}m`);

  const finalHoldout = [];
  let finalHoldoutClean = 0;
  for (const off of opts.holdoutOffsets) {
    const hr = await rolloutPolicy(mlp, mean, std, { startOffset: off, refRows });
    const ok = hr.summary.completed && hr.summary.hardCrashes === 0;
    if (ok) finalHoldoutClean++;
    finalHoldout.push({
      offset: off,
      completed: hr.summary.completed,
      finishMs: hr.summary.finishMs,
      finishTime: formatTime(hr.summary.finishMs),
      hardCrashes: hr.summary.hardCrashes,
      chargerGrazes: hr.summary.chargerGrazes,
      distance: hr.summary.distance,
      maxDistToRef: hr.maxDistToRef,
    });
  }

  const wrRatioPct = finalSum.finishMs ? +((teacherRecord.summary.finishMs / finalSum.finishMs) * 100).toFixed(2) : null;
  const i5gsRatioPct = finalSum.finishMs ? +((94946 / finalSum.finishMs) * 100).toFixed(2) : null;

  fs.writeFileSync(path.join(outDir, 'model.json'), JSON.stringify(mlp.serialize(mean, std)));
  const replayJson = finalRoll.session.buildWebReplayJson({
    id: 'neural-wr1636-stock1636',
    label: `1636 8ms Closed-loop Neural Teacher (${formatTime(finalSum.finishMs)})`,
    kind: 'wr1636-neural',
    bestRound: bestMeta.round,
    parityPosDiffM: +parityPosDiffM.toFixed(6),
    wrRatioPct,
    i5gsRatioPct,
    holdoutClean: finalHoldoutClean,
    holdoutTotal: opts.holdoutOffsets.length,
  });
  fs.writeFileSync(path.join(outDir, 'center-rollout.replay.json'), JSON.stringify(replayJson));
  fs.writeFileSync(path.join(outDir, 'center-rollout.ksv'), finalRoll.session.exportKsvBuffer());

  const report = {
    generatedAt: new Date().toISOString(),
    elapsedSec: +((performance.now() - tStart) / 1000).toFixed(1),
    vehicleId: WR1636_VEHICLE_ID,
    vehicleName: 'Light Knight Xun',
    trackId: 'village_R01',
    physicsProfile: 'stock-1636',
    tickMs: WR1636_TICK_MS,
    primaryTeacher: teacherRecord.id,
    extraTeachers: opts.extraTeachers,
    architecture: `ResidualMLP(${WR1636_OBS_DIM}->${opts.hidden}x3->${OUT_DIM}, tanh+res, masked-BCE, Apple Accelerate)`,
    bestRound: bestMeta.round,
    center: {
      ...finalSum,
      finishTime: formatTime(finalSum.finishMs),
      disagreements: finalRoll.disagreements,
      maxDistToRef: finalRoll.maxDistToRef,
      parityPosDiffM: +parityPosDiffM.toFixed(6),
      wrRatioPct,
      i5gsRatioPct,
    },
    holdout: {
      clean: finalHoldoutClean,
      total: opts.holdoutOffsets.length,
      cleanRatePct: +((100 * finalHoldoutClean) / opts.holdoutOffsets.length).toFixed(1),
      details: finalHoldout,
    },
    rounds: roundLogs,
  };
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));

  console.log(
    `\nDONE in ${report.elapsedSec}s!`
    + `\n  Center autonomous 2-lap: ${formatTime(finalSum.finishMs)} (L1 ${formatTime(finalSum.lap1Ms)} / L2 ${formatTime(finalSum.lap2Ms)})`
    + `\n  vs WR #1 (1:31.296): ${wrRatioPct}% | vs i5gs (1:34.946): ${i5gsRatioPct}%`
    + `\n  hardCr=${finalSum.hardCrashes} grz=${finalSum.chargerGrazes} disagree=${finalRoll.disagreements} parity=${parityPosDiffM.toFixed(6)}m`
    + `\n  Holdout clean: ${finalHoldoutClean}/${opts.holdoutOffsets.length} (${report.holdout.cleanRatePct}%)`,
  );
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
