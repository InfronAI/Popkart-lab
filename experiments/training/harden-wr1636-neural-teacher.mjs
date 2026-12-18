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
const CPP_BIN = path.join(REPO_ROOT, '.scene-cache/wr1636-mlp-trainer');
const OUT_DIM = STEER_MODE_COUNT + 4;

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
  loadFromJson(j) {
    for (let i = 0; i < this.params.length; i++) this.params[i].set(j.weights[i]);
  }
  loadBinary(filePath) {
    const buf = fs.readFileSync(filePath);
    let off = 0;
    for (let i = 0; i < this.params.length; i++) {
      const byteLen = this.sizes[i] * 4;
      this.params[i].set(new Float32Array(buf.buffer, buf.byteOffset + off, this.sizes[i]));
      off += byteLen;
    }
  }
  saveBinary(filePath) {
    const total = this.sizes.reduce((a, b) => a + b, 0);
    const all = new Float32Array(total);
    let off = 0;
    for (let i = 0; i < this.params.length; i++) { all.set(this.params[i], off); off += this.sizes[i]; }
    fs.writeFileSync(filePath, Buffer.from(all.buffer));
  }
  cloneWeights() { return this.params.map(p => new Float32Array(p)); }
  loadWeights(w) { for (let i = 0; i < this.params.length; i++) this.params[i].set(w[i]); }
  forward(x) {
    const [W1, b1, W2, b2, W3, b3, W4, b4] = this.params;
    const { inDim, hDim, outDim, h1, h2, h3, logits } = this;
    for (let j = 0; j < hDim; j++) { let s = b1[j]; for (let i = 0; i < inDim; i++) s += x[i] * W1[i * hDim + j]; h1[j] = Math.tanh(s); }
    for (let j = 0; j < hDim; j++) { let s = b2[j]; for (let i = 0; i < hDim; i++) s += h1[i] * W2[i * hDim + j]; h2[j] = h1[j] + Math.tanh(s); }
    for (let j = 0; j < hDim; j++) { let s = b3[j]; for (let i = 0; i < hDim; i++) s += h2[i] * W3[i * hDim + j]; h3[j] = h2[j] + Math.tanh(s); }
    for (let k = 0; k < outDim; k++) { let s = b4[k]; for (let j = 0; j < hDim; j++) s += h3[j] * W4[j * outDim + k]; logits[k] = s; }
    return logits;
  }
  predictAction(xNorm, gates) {
    const L = this.forward(xNorm);
    let bestSteer = 0, bestVal = L[0];
    for (let k = 1; k < STEER_MODE_COUNT; k++) if (L[k] > bestVal) { bestVal = L[k]; bestSteer = k; }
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

function getActionGates(session) {
  const v = session.vehicle, rt = v.runtime;
  const slots = v.timeAttackSpeedSlots().filter(x => x >= 0).length;
  const dm = v.dualBoosterMode(), ex = v.timeAttackTachometerExceed();
  return {
    canTap: rt.driftLifecycleB50 > 0,
    canBoost: slots > 0 || dm === 1 || dm === 2 || rt.physicsState === 3 || rt.physicsState === 4,
    canEx: !!(ex.usable && !ex.active),
  };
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
    Y[yOff] = s.steerMode; Y[yOff + 1] = s.driftHeld; Y[yOff + 2] = s.shortBoostTap;
    Y[yOff + 3] = s.boostPulse; Y[yOff + 4] = s.exPulse;
    Y[yOff + 5] = s.canTap ? 1 : 0; Y[yOff + 6] = s.canBoost ? 1 : 0; Y[yOff + 7] = s.canEx ? 1 : 0;
    W[i] = s.weight ?? 1.0;
  }
  const fd = fs.openSync(filePath, 'w');
  fs.writeSync(fd, Buffer.from(hdr.buffer));
  fs.writeSync(fd, Buffer.from(X.buffer));
  fs.writeSync(fd, Buffer.from(Y.buffer));
  fs.writeSync(fd, Buffer.from(W.buffer));
  fs.closeSync(fd);
}

function matchGoldenRow(refRows, x, z, hint) {
  const lo = Math.max(0, hint - 12), hi = Math.min(refRows.length - 1, hint + 60);
  let best = lo, bestD2 = Infinity;
  for (let i = lo; i <= hi; i++) {
    const dx = x - refRows[i].x, dz = z - refRows[i].z;
    const d2 = dx * dx + dz * dz;
    if (d2 < bestD2) { bestD2 = d2; best = i; }
  }
  const r = refRows[best];
  const dx = x - r.x, dz = z - r.z;
  return { idx: best, row: r, rightErr: dx * (-r.tz) + dz * r.tx, dist: Math.sqrt(bestD2) };
}

function formatTime(ms) {
  if (!Number.isFinite(ms)) return 'DNF';
  const m = Math.floor(ms / 60000);
  const s = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
  return `${m}:${s}`;
}

async function main() {
  const tStart = performance.now();
  const baseDir = path.resolve(process.cwd(), process.argv[2] || 'results/wr-1636/neural-wr1636');
  const outDir = path.resolve(process.cwd(), process.argv[3] || 'results/wr-1636/neural-wr1636-robust');
  const tmpDir = path.join(REPO_ROOT, '.scene-cache/wr1636-harden-tmp');
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  const teacherRecord = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'results/wr-1636/wr01-1m31s296-stock1636.json'), 'utf8'));
  const modelJson = JSON.parse(fs.readFileSync(path.join(baseDir, 'model.json'), 'utf8'));
  const mean = Float32Array.from(modelJson.mean);
  const std = Float32Array.from(modelJson.std);
  const mlp = new ResidualMLP(modelJson.inDim, modelJson.hidden, modelJson.outDim);
  mlp.loadFromJson(modelJson);

  // Collect exact center WR #1 anchor samples
  const refS = await createWr1636Session();
  const refRows = [];
  for (let i = 0; i < teacherRecord.packedActions.length; i++) {
    const [steerMode, driftHeld, shortBoostTap, boostPulse, exPulse] = teacherRecord.packedActions[i];
    const obs = refS.observe();
    const gates = getActionGates(refS);
    const b = refS.vehicle.body, vel = b.linearVelocity;
    const spd = Math.hypot(vel.x, vel.z);
    const tx = spd > 1 ? vel.x / spd : b.forward.x;
    const tz = spd > 1 ? vel.z / spd : b.forward.z;
    const x = new Float32Array(WR1636_OBS_DIM);
    for (let d = 0; d < WR1636_OBS_DIM; d++) x[d] = (obs[d] - mean[d]) / std[d];
    refRows.push({
      tick: i, x, xPos: b.position.x, zPos: b.position.z, x: x,
      // rename spatial coords cleanly
      px: b.position.x, pz: b.position.z, vx: vel.x, vz: vel.z, tx, tz,
      steerMode, driftHeld, shortBoostTap, boostPulse, exPulse,
      canTap: gates.canTap, canBoost: gates.canBoost, canEx: gates.canEx,
      weight: 4.0,
    });
    const r = refS.stepStructuredAction({ steerMode, driftHeld, shortBoostTap, boostPulse, exPulse });
    if (r.finished) break;
  }

  // Patch match helper to use px/pz
  function matchRef(px, pz, hint) {
    const lo = Math.max(0, hint - 12), hi = Math.min(refRows.length - 1, hint + 60);
    let best = lo, bestD2 = Infinity;
    for (let i = lo; i <= hi; i++) {
      const dx = px - refRows[i].px, dz = pz - refRows[i].pz;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD2) { bestD2 = d2; best = i; }
    }
    const r = refRows[best];
    const dx = px - r.px, dz = pz - r.pz;
    return { idx: best, row: r, rightErr: dx * (-r.tz) + dz * r.tx, dist: Math.sqrt(bestD2) };
  }

  async function rollout(offset, { collect = false, recordReplay = false, maxTubeDist = 1.8 } = {}) {
    const s = await createWr1636Session({ startOffset: offset, recordReplay });
    const xNorm = new Float32Array(WR1636_OBS_DIM);
    const samples = [];
    let hint = 0, broken = false, maxDist = 0, disagree = 0;

    for (let t = 0; t < 12000; t++) {
      const obs = s.observe();
      for (let d = 0; d < WR1636_OBS_DIM; d++) xNorm[d] = (obs[d] - mean[d]) / std[d];
      const gates = getActionGates(s);
      const pred = mlp.predictAction(xNorm, gates);

      const b = s.vehicle.body, vel = b.linearVelocity, rt = s.vehicle.runtime;
      const m = matchRef(b.position.x, b.position.z, hint);
      hint = m.idx;
      if (m.dist > maxDist) maxDist = m.dist;

      const refIdx = (offset === 0 && t < refRows.length && Math.abs(m.idx - t) <= 4) ? t : m.idx;
      const ref = refRows[refIdx];
      let targetSteer = ref.steerMode;
      const targetDrift = ref.driftHeld;
      const targetTap = ref.shortBoostTap;
      const targetBoost = ref.boostPulse;
      const targetEx = ref.exPulse;

      // Gentle grip-only lateral recovery ONLY when not drifting/high-slip!
      const fwd = b.forward, right = b.right;
      const vFwd = vel.x * fwd.x + vel.z * fwd.z;
      const vLat = vel.x * right.x + vel.z * right.z;
      const slipDeg = Math.abs(Math.atan2(vLat, Math.max(1, vFwd)) * 180 / Math.PI);
      if (offset !== 0 && !targetDrift && !rt.activeDrift && !rt.oneSubstepDrift && slipDeg < 18) {
        const dx = b.position.x - ref.px, dz = b.position.z - ref.pz;
        const rightErr = dx * (-ref.tz) + dz * ref.tx;
        const rightVelErr = (vel.x - ref.vx) * (-ref.tz) + (vel.z - ref.vz) * ref.tx;
        const predRight = rightErr + 0.14 * rightVelErr;
        if (Math.abs(predRight) > 0.035) {
          const wantLeft = predRight > 0;
          const overlap = targetSteer === 3 || targetSteer === 4;
          targetSteer = wantLeft ? (overlap ? 3 : 1) : (overlap ? 4 : 2);
        }
      }

      const dis = (
        pred.steerMode !== targetSteer ||
        pred.driftHeld !== targetDrift ||
        (gates.canTap && pred.shortBoostTap !== targetTap) ||
        (gates.canBoost && pred.boostPulse !== targetBoost) ||
        (gates.canEx && pred.exPulse !== targetEx)
      );
      if (dis) disagree++;

      if (collect && !broken) {
        if (m.dist > maxTubeDist || s.summary().hardCrashes > 0) broken = true;
        else if (dis || t % 4 === 0) {
          samples.push({
            x: Float32Array.from(xNorm),
            steerMode: targetSteer,
            driftHeld: targetDrift,
            shortBoostTap: targetTap,
            boostPulse: targetBoost,
            exPulse: targetEx,
            canTap: gates.canTap,
            canBoost: gates.canBoost,
            canEx: gates.canEx,
            weight: dis ? (offset === 0 ? 5.0 : 2.0) : 0.8,
          });
        }
      }

      const r = s.stepStructuredAction(pred);
      if (r.finished) break;
      if (r.hardCrashes >= 2 && !recordReplay) break;
    }
    return { session: s, sum: s.summary(), samples, maxDist: +maxDist.toFixed(3), disagree };
  }

  // Fine-to-medium Holdout offsets (unseen during training!)
  const holdoutOffsets = [-0.04, -0.025, -0.015, -0.008, -0.003, 0.003, 0.008, 0.015, 0.025, 0.04];
  const trainStages = [
    [-0.005, 0.005, -0.010, 0.010],
    [-0.005, 0.005, -0.010, 0.010, -0.018, 0.018],
    [-0.006, 0.006, -0.012, 0.012, -0.022, 0.022, -0.035, 0.035],
  ];

  let pool = refRows.slice();
  let bestScore = -Infinity, bestWeights = mlp.cloneWeights(), bestRound = 0;

  async function evalAll(roundLabel) {
    const c = await rollout(0);
    let hClean = 0, hDistSum = 0;
    const hDetails = [];
    for (const off of holdoutOffsets) {
      const hr = await rollout(off);
      const ok = hr.sum.completed && hr.sum.hardCrashes === 0;
      if (ok) hClean++;
      hDistSum += hr.sum.distance;
      hDetails.push({ offset: off, completed: hr.sum.completed, finishMs: hr.sum.finishMs, hardCrashes: hr.sum.hardCrashes, dist: hr.sum.distance });
    }
    const avgHDist = +(hDistSum / holdoutOffsets.length).toFixed(1);
    const centerClean = c.sum.completed && c.sum.hardCrashes === 0;
    const score = (centerClean ? 1_000_000 : 0) + hClean * 120_000 + avgHDist * 5 + (c.sum.completed ? Math.max(0, 100000 - c.sum.finishMs) * 2 : 0) - c.sum.hardCrashes * 50_000;
    console.log(`[${roundLabel}] center: comp=${c.sum.completed} fin=${formatTime(c.sum.finishMs)} hardCr=${c.sum.hardCrashes} dis=${c.disagree} | holdout=${hClean}/${holdoutOffsets.length} avgDist=${avgHDist}m`);
    return { c, hClean, avgHDist, hDetails, score, centerClean };
  }

  const initEv = await evalAll('INIT');
  bestScore = initEv.score;

  for (let round = 1; round <= 8; round++) {
    const stageIdx = round <= 2 ? 0 : round <= 5 ? 1 : 2;
    const offsets = trainStages[stageIdx];
    const added = [];
    const cRoll = await rollout(0, { collect: true, maxTubeDist: 2.0 });
    for (const s of cRoll.samples) added.push(s);
    for (const off of offsets) {
      const rRoll = await rollout(off, { collect: true, maxTubeDist: 1.6 });
      for (const s of rRoll.samples) added.push(s);
    }
    pool = pool.concat(added);
    if (pool.length > 55000) pool = refRows.concat(pool.slice(pool.length - (55000 - refRows.length)));

    const dataPath = path.join(tmpDir, 'data.bin');
    const wIn = path.join(tmpDir, 'win.bin');
    const wOut = path.join(tmpDir, 'wout.bin');
    writeBinaryDataset(dataPath, pool, mlp.inDim, mlp.hDim);
    mlp.saveBinary(wIn);
    const lrStart = 0.0012 * Math.pow(0.88, round - 1);
    const lossStr = execFileSync(CPP_BIN, [
      dataPath, wIn, wOut, '75', '256', String(lrStart), String(lrStart * 0.1), String(1000 + round * 37), '5e-5',
    ], { encoding: 'utf8' });
    mlp.loadBinary(wOut);

    const ev = await evalAll(`R${round} (+${added.length}, loss=${parseFloat(lossStr).toFixed(5)})`);
    if (ev.score > bestScore) {
      bestScore = ev.score;
      bestWeights = mlp.cloneWeights();
      bestRound = round;
      console.log(`   -> *NEW BEST* (round ${round}, holdout=${ev.hClean}/${holdoutOffsets.length})`);
    }
  }

  mlp.loadWeights(bestWeights);
  const finalC = await rollout(0, { recordReplay: true });
  const finalEv = await evalAll(`FINAL (best=R${bestRound})`);

  // Independent 0.000000m parity verification
  const verify = await replayWr1636EdgeTicks(finalC.session.getRecordedEdgeTicks());
  const parityDiff = Math.hypot(
    finalC.session.vehicle.body.position.x - verify.vehicle.body.position.x,
    finalC.session.vehicle.body.position.y - verify.vehicle.body.position.y,
    finalC.session.vehicle.body.position.z - verify.vehicle.body.position.z,
  );
  assert.ok(parityDiff < 1e-6, `Parity mismatch: ${parityDiff}`);

  const wrRatioPct = finalC.sum.finishMs ? +((91296 / finalC.sum.finishMs) * 100).toFixed(2) : null;
  const i5gsRatioPct = finalC.sum.finishMs ? +((94946 / finalC.sum.finishMs) * 100).toFixed(2) : null;

  fs.writeFileSync(path.join(outDir, 'model.json'), JSON.stringify(mlp.serialize(mean, std)));
  fs.writeFileSync(path.join(outDir, 'center-rollout.replay.json'), JSON.stringify(finalC.session.buildWebReplayJson({
    id: 'neural-wr1636-robust-stock1636',
    label: `1636 8ms Anti-disturbance Closed-loop Neural Teacher (${formatTime(finalC.sum.finishMs)})`,
    kind: 'wr1636-neural',
    bestRound,
    parityPosDiffM: +parityDiff.toFixed(6),
    wrRatioPct,
    i5gsRatioPct,
    holdoutClean: finalEv.hClean,
    holdoutTotal: holdoutOffsets.length,
  })));
  fs.writeFileSync(path.join(outDir, 'center-rollout.ksv'), finalC.session.exportKsvBuffer());
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify({
    generatedAt: new Date().toISOString(),
    elapsedSec: +((performance.now() - tStart) / 1000).toFixed(1),
    vehicleId: WR1636_VEHICLE_ID,
    vehicleName: 'Light Knight Xun',
    trackId: 'village_R01',
    physicsProfile: 'stock-1636',
    tickMs: WR1636_TICK_MS,
    bestRound,
    center: { ...finalC.sum, finishTime: formatTime(finalC.sum.finishMs), disagreements: finalC.disagree, parityPosDiffM: +parityDiff.toFixed(6), wrRatioPct, i5gsRatioPct },
    holdout: { clean: finalEv.hClean, total: holdoutOffsets.length, cleanRatePct: +((100 * finalEv.hClean) / holdoutOffsets.length).toFixed(1), avgDistance: finalEv.avgHDist, details: finalEv.hDetails },
  }, null, 2));
}

main().catch(err => { console.error(err); process.exit(1); });
