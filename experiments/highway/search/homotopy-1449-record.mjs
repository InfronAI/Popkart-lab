import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import {
  createWr1636Session,
  loadKartAsset,
  replayWr1636EdgeTicks,
  replayWr1636StructuredActions,
  WR1636_TICK_MS,
} from '../core/wr1636-runtime.mjs';
import { stepSynced } from '../core/homotopy-track-worker.mjs';

const WORKER_URL = new URL('../core/homotopy-track-worker.mjs', import.meta.url);
const BOOTSTRAP_PATH = fileURLToPath(new URL('../../../apps/training-lab/src/bootstrap.mjs', import.meta.url));

function parseArgs(argv) {
  const opts = {
    fromVehicle: 1636,
    vehicle: 1449,
    seed: 'results/wr-1636/wr01-1m31s296-stock1636.json',
    alphas: [0.25, 0.49, 0.50, 0.75, 1.00],
    workers: 8,
    stride: 64,
    horizon: 112,
    beamWidth: 24,
    output: 'results/wr-1449/homotopy-1449-stock',
    scratchDir: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const v = argv[++i];
    if (a === '--from-vehicle') opts.fromVehicle = Number(v);
    else if (a === '--vehicle') opts.vehicle = Number(v);
    else if (a === '--seed') opts.seed = v;
    else if (a === '--alphas') opts.alphas = v.split(',').map(Number).filter(Number.isFinite);
    else if (a === '--workers') opts.workers = Number(v);
    else if (a === '--stride') opts.stride = Number(v);
    else if (a === '--horizon') opts.horizon = Number(v);
    else if (a === '--beam') opts.beamWidth = Number(v);
    else if (a === '--output') opts.output = v;
    else if (a === '--scratch') opts.scratchDir = v;
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function formatTime(ms) {
  if (!Number.isFinite(ms)) return 'DNF';
  const m = Math.floor(ms / 60000);
  const s = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
  return `${m}:${s}`;
}

function nitroTotalOf(vehicle) {
  const rt = vehicle.runtime;
  const slots = vehicle.timeAttackSpeedSlots().filter(x => x >= 0).length;
  const maxG = Math.max(1, vehicle.tuning?.driftMaxGauge || 3740);
  const gFrac = Math.max(0, Math.min(1, (rt.driftGauge || 0) / maxG));
  const activeFrac = (rt.physicsState === 3 || rt.physicsState === 10)
    ? Math.max(0, Math.min(1, (rt.stateRemainingMs || 0) / 2900))
    : 0;
  return slots + gFrac + activeFrac;
}

async function buildReferenceTrace(acts, vehicleId, homotopy = null) {
  const s = await createWr1636Session({ vehicleId, recordReplay: false, recordEdges: false, homotopy });
  const refPts = [];
  let maxP = -1e9;
  for (let i = 0; i < acts.length; i++) {
    const b = s.vehicle.body;
    const vx = b.linearVelocity.x;
    const vz = b.linearVelocity.z;
    const spd = Math.hypot(vx, vz) * 3.6;
    const vF = vx * b.forward.x + vz * b.forward.z;
    const vL = vx * b.right.x + vz * b.right.z;
    const slipDeg = spd > 5 ? Math.atan2(vL, vF) * 180 / Math.PI : 0;
    const vHdg = spd > 5 ? Math.atan2(vx, vz) : Math.atan2(b.forward.x, b.forward.z);
    const p = s.courseProgress();
    if (p > maxP) maxP = p;
    refPts.push({
      tick: i,
      prog: maxP,
      x: b.position.x,
      z: b.position.z,
      spd,
      slipDeg,
      vHdg,
      st: s.vehicle.runtime.physicsState,
      nTot: nitroTotalOf(s.vehicle),
    });
    const [sm, dr, tap, bo, ex] = acts[i];
    const r = s.stepStructuredAction({ steerMode: sm, driftHeld: dr, shortBoostTap: tap, boostPulse: bo, exPulse: ex });
    if (r.finished) break;
  }
  return { refPts, summary: s.summary() };
}

function makeRefLookup(refPts) {
  return function refAtProg(prog, x, z) {
    let lo = 0;
    let hi = refPts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (refPts[mid].prog < prog) lo = mid + 1;
      else hi = mid;
    }
    let bestD2 = Infinity;
    let bestPt = refPts[lo];
    const wLo = Math.max(0, lo - 32);
    const wHi = Math.min(refPts.length - 1, lo + 32);
    for (let i = wLo; i <= wHi; i++) {
      const pt = refPts[i];
      if (Math.abs(pt.prog - prog) > 35) continue;
      const dx = pt.x - x;
      const dz = pt.z - z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestPt = pt;
      }
    }
    if (!Number.isFinite(bestD2)) {
      const dx = refPts[lo].x - x;
      const dz = refPts[lo].z - z;
      bestD2 = dx * dx + dz * dz;
      bestPt = refPts[lo];
    }
    return { dist: Math.sqrt(bestD2), pt: bestPt };
  };
}

function createWorkerPool(count, workerData) {
  const workers = [];
  for (let i = 0; i < count; i++) {
    workers.push(new Worker(WORKER_URL, {
      execArgv: ['--import', BOOTSTRAP_PATH],
      workerData,
    }));
  }
  let nextId = 1;

  function evalBatchParallel(ckpt, initArmed, startProg, baseSlices, jobs) {
    return new Promise((resolve, reject) => {
      const nW = Math.min(workers.length, Math.max(1, jobs.length));
      const chunk = Math.ceil(jobs.length / nW);
      let remaining = nW;
      let best = null;
      let bestJob = null;
      let bestCost = Infinity;

      for (let w = 0; w < nW; w++) {
        const subJobs = jobs.slice(w * chunk, (w + 1) * chunk);
        if (subJobs.length === 0) {
          remaining--;
          if (remaining === 0) resolve({ best, bestJob });
          continue;
        }
        const id = nextId++;
        const worker = workers[w];
        const onMsg = msg => {
          if (msg.id !== id) return;
          worker.off('message', onMsg);
          worker.off('error', onErr);
          if (msg.best && msg.best.cost < bestCost) {
            bestCost = msg.best.cost;
            best = msg.best;
            bestJob = msg.bestJob;
          }
          remaining--;
          if (remaining === 0) resolve({ best, bestJob });
        };
        const onErr = err => {
          worker.off('message', onMsg);
          reject(err);
        };
        worker.on('message', onMsg);
        worker.on('error', onErr);
        worker.postMessage({ type: 'evalBatch', id, ckpt, initArmed, startProg, baseSlices, jobs: subJobs });
      }
    });
  }

  function expandBeamParallel(items, stepTicks) {
    return new Promise((resolve, reject) => {
      const nW = Math.min(workers.length, Math.max(1, items.length));
      const chunk = Math.ceil(items.length / nW);
      let remaining = nW;
      const allOut = [];
      for (let w = 0; w < nW; w++) {
        const sub = items.slice(w * chunk, (w + 1) * chunk);
        if (sub.length === 0) {
          remaining--;
          if (remaining === 0) resolve(allOut);
          continue;
        }
        const id = nextId++;
        const worker = workers[w];
        const onMsg = msg => {
          if (msg.id !== id) return;
          worker.off('message', onMsg);
          worker.off('error', onErr);
          for (const item of msg.out) allOut.push(item);
          remaining--;
          if (remaining === 0) resolve(allOut);
        };
        const onErr = err => {
          worker.off('message', onMsg);
          reject(err);
        };
        worker.on('message', onMsg);
        worker.on('error', onErr);
        worker.postMessage({ type: 'expandBeam', id, items: sub, stepTicks });
      }
    });
  }

  async function close() {
    await Promise.all(workers.map(w => w.terminate()));
  }

  return { evalBatchParallel, expandBeamParallel, close };
}

function sliceTape(refActions, startIdx, len) {
  const out = new Array(len);
  const last = refActions[refActions.length - 1] || [0, 0, 0, 0, 0];
  for (let i = 0; i < len; i++) {
    const idx = Math.max(0, Math.min(refActions.length - 1, startIdx + i));
    const a = refActions[idx] || last;
    out[i] = [a[0], a[1], a[2], a[3], a[4]];
  }
  return out;
}

function applyJobLocal(baseSlice, job) {
  const out = baseSlice.slice();
  if (!job || job.type === 'raw') return out;
  if (job.type === 'patch') {
    const end = Math.min(out.length, job.off + job.len);
    for (let k = job.off; k < end; k++) {
      const a = out[k];
      out[k] = [job.sm, job.dr, a[2], a[3], a[4]];
    }
    return out;
  }
  if (job.type === 'patch2') {
    const e1 = Math.min(out.length, job.off1 + job.len1);
    for (let k = job.off1; k < e1; k++) {
      const a = out[k];
      out[k] = [job.sm1, job.dr1, a[2], a[3], a[4]];
    }
    const e2 = Math.min(out.length, job.off2 + job.len2);
    for (let k = job.off2; k < e2; k++) {
      const a = out[k];
      out[k] = [job.sm2, job.dr2, a[2], a[3], a[4]];
    }
    return out;
  }
  return out;
}

async function runLocalBeam(pool, ckpt, armed0, refTick0, refActions, steps, stepTicks, beamWidth) {
  let nodes = [{ ckpt, armed: armed0, refTick: refTick0, acts: [], score: 0, finished: false, finishMs: null }];
  let bestFinished = null;
  let completedSteps = 0;

  for (let s = 0; s < steps; s++) {
    const items = nodes.map((n, idx) => ({
      parentIdx: idx,
      ckpt: n.ckpt,
      armed: n.armed,
      refTick0: n.refTick,
    }));
    const expanded = await pool.expandBeamParallel(items, stepTicks);
    if (expanded.length === 0) {
      nodes = [];
      break;
    }

    const next = [];
    for (const e of expanded) {
      const parent = nodes[e.parentIdx];
      const fullActs = parent.acts.concat(e.execActs);
      if (e.finished) {
        if (!bestFinished || e.finishMs < bestFinished.finishMs) {
          bestFinished = { acts: fullActs, finishMs: e.finishMs, finished: true };
        }
        continue;
      }
      next.push({
        ckpt: e.ckpt,
        armed: e.armed,
        refTick: e.refTick,
        acts: fullActs,
        score: e.score,
        dist: e.dist,
        prog: e.prog,
      });
    }
    if (bestFinished) return bestFinished;
    if (next.length === 0) {
      nodes = [];
      break;
    }

    next.sort((a, b) => b.score - a.score);
    // Keep diverse beam by (prog bin, dist bin, steer bin)
    const picked = [];
    const seen = new Set();
    for (const cand of next) {
      const key = `${Math.round(cand.prog / 2.5)}_${Math.round(cand.dist * 2)}_${cand.acts[cand.acts.length - 1]?.[0] ?? 0}_${cand.acts[cand.acts.length - 1]?.[1] ?? 0}`;
      if (seen.has(key) && picked.length >= Math.floor(beamWidth / 2)) continue;
      seen.add(key);
      picked.push(cand);
      if (picked.length >= beamWidth) break;
    }
    nodes = picked;
    completedSteps = s + 1;
  }

  if (nodes.length === 0 || completedSteps < Math.min(steps, 10)) return null;
  nodes.sort((a, b) => b.score - a.score);
  return { acts: nodes[0].acts, finished: false, endDist: nodes[0].dist, prog: nodes[0].prog };
}

async function trackHomotopyStep(refActions, refPts, { fromVehicle, vehicle, alpha, workers, stride, horizon, beamWidth }) {
  const t0 = performance.now();
  const homotopy = alpha < 1 ? { fromVehicleId: fromVehicle, alpha } : null;
  const session = await createWr1636Session({ vehicleId: vehicle, recordReplay: false, recordEdges: false, homotopy });
  const refLookup = makeRefLookup(refPts);
  const pool = createWorkerPool(workers, { vehicleId: vehicle, fromVehicleId: fromVehicle, alpha, refPts, refActions });

  const outActs = [];
  const history = []; // [{ outLen, ckpt, armed, prog }]
  let curCkpt = session.captureCheckpoint();
  let curArmed = false;
  let totalPatches = 0;
  let beamRecoveries = 0;
  let backtracks = 0;
  const maxTicks = Math.max(refActions.length + 1200, 14000);

  try {
    while (outActs.length < maxTicks) {
      session.restoreCheckpoint(curCkpt);
      const curProg = session.courseProgress();
      const nowRef = refLookup(curProg, curCkpt.body.position.x, curCkpt.body.position.z);
      const baseRefTick = nowRef.pt.tick;

      history.push({ outLen: outActs.length, ckpt: curCkpt, armed: curArmed, prog: curProg, refTick: baseRefTick });
      if (history.length > 10) history.shift();

      // Build spatially-aligned base tape variants with small phase shifts around baseRefTick
      const shifts = [0, -2, 2, -5, 5, -9, 9];
      const baseSlices = shifts.map(sh => sliceTape(refActions, baseRefTick + sh, horizon));

      // Step 1: Quick check on raw aligned tapes
      const rawJobs = baseSlices.map((_, baseIdx) => ({ type: 'raw', baseIdx }));
      let { best, bestJob } = await pool.evalBatchParallel(curCkpt, curArmed, curProg, baseSlices, rawJobs);

      let chosenSlice = null;
      if (best && best.finished) {
        chosenSlice = baseSlices[bestJob.baseIdx];
      } else if (best && best.maxD <= 0.75 && best.endDist <= 0.65 && best.dH <= 0.06) {
        chosenSlice = baseSlices[bestJob.baseIdx];
      } else {
        // Step 2: Fast parallel 1-interval steer/drift patches on best aligned base tape
        const patchJobs = [];
        const baseIndices = bestJob ? [bestJob.baseIdx] : [0, 1, 2];
        for (const baseIdx of baseIndices) {
          for (let off = 0; off < stride; off += 8) {
            for (const len of [6, 14]) {
              for (const [sm, dr] of [[0,0],[1,0],[2,0],[3,0],[4,0],[1,1],[2,1],[3,1],[4,1]]) {
                patchJobs.push({ type: 'patch', baseIdx, off, len, sm, dr });
              }
            }
          }
        }
        const pRes = await pool.evalBatchParallel(curCkpt, curArmed, curProg, baseSlices, patchJobs);
        if (pRes.best && (!best || pRes.best.cost < best.cost)) {
          best = pRes.best;
          bestJob = pRes.bestJob;
          totalPatches++;
        }
        if (best && bestJob) {
          chosenSlice = applyJobLocal(baseSlices[bestJob.baseIdx], bestJob);
        }
      }

      // Step 3: Local 8-core beam recovery if patch failed OR drifted > 2.6m
      let commitLen = stride;
      if (!chosenSlice || (!best.finished && best.maxD > 2.6)) {
        let beamRes = await runLocalBeam(pool, curCkpt, curArmed, baseRefTick, refActions, 18, 8, beamWidth);
        if (beamRes && (beamRes.finished || beamRes.acts.length >= stride)) {
          chosenSlice = beamRes.acts;
          commitLen = Math.min(beamRes.acts.length, stride);
          beamRecoveries++;
        } else if (backtracks < 24 && history.length >= 2) {
          // Try backtracking 1, then 2, then 3 strides to escape before the wall
          for (const pop of [1, 2, 3]) {
            if (history.length - 1 - pop < 0) break;
            backtracks++;
            const snap = history[history.length - 1 - pop];
            console.log(`  [a=${alpha.toFixed(2)}] backtrack #${backtracks} (pop=${pop}) -> tick ${snap.outLen} (prog=${snap.prog.toFixed(0)}m)`);
            const bSteps = Math.min(36, 18 + pop * 8);
            beamRes = await runLocalBeam(pool, snap.ckpt, snap.armed, snap.refTick, refActions, bSteps, 8, Math.max(beamWidth, 40));
            if (beamRes && (beamRes.finished || beamRes.acts.length >= stride)) {
              history.length = history.length - pop;
              outActs.length = snap.outLen;
              curCkpt = snap.ckpt;
              curArmed = snap.armed;
              chosenSlice = beamRes.acts;
              commitLen = Math.min(beamRes.acts.length, Math.max(stride, Math.floor(beamRes.acts.length * 0.6)));
              beamRecoveries++;
              break;
            }
          }
        }
      }

      if (!chosenSlice || chosenSlice.length === 0) {
        return { ok: false, prog: curProg, tick: outActs.length, elapsedSec: (performance.now() - t0) / 1000 };
      }

      // Commit commitLen ticks (writing exact executed synced actions)
      session.restoreCheckpoint(curCkpt);
      let armed = curArmed;
      const limit = Math.min(commitLen, chosenSlice.length);
      for (let i = 0; i < limit; i++) {
        const { r, executed, armed: na } = stepSynced(session, chosenSlice[i], armed, refLookup);
        armed = na;
        outActs.push(executed);
        if (r.hardCrashes > 0 || session.summary().autoResets > 0) {
          return { ok: false, prog: session.courseProgress(), tick: outActs.length, reason: 'commit_crash', elapsedSec: (performance.now() - t0) / 1000 };
        }
        if (r.finished) {
          return {
            ok: true,
            acts: outActs,
            finishMs: r.elapsedMs,
            summary: session.summary(),
            totalPatches,
            beamRecoveries,
            backtracks,
            elapsedSec: (performance.now() - t0) / 1000,
          };
        }
      }

      curCkpt = session.captureCheckpoint();
      curArmed = armed;

      if (Math.floor((outActs.length - limit) / 512) !== Math.floor(outActs.length / 512)) {
        const spd = Math.hypot(curCkpt.body.linearVelocity.x, curCkpt.body.linearVelocity.z) * 3.6;
        const m = refLookup(session.courseProgress(), curCkpt.body.position.x, curCkpt.body.position.z);
        console.log(`  [a=${alpha.toFixed(2)} t=${(outActs.length * WR1636_TICK_MS / 1000).toFixed(1)}s] prog=${session.courseProgress().toFixed(1)}m v=${spd.toFixed(1)} (ref ${m.pt.spd.toFixed(1)}) d=${m.dist.toFixed(2)}m patches=${totalPatches} beam=${beamRecoveries} bt=${backtracks}`);
      }
    }
    return { ok: false, prog: session.courseProgress(), tick: outActs.length, reason: 'max_ticks', elapsedSec: (performance.now() - t0) / 1000 };
  } finally {
    await pool.close();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const tStart = performance.now();
  const seedRaw = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), opts.seed), 'utf8'));
  let curActs = seedRaw.packedActions.map(a => a.slice());
  let curAlpha = 0;

  const targetAsset = loadKartAsset(opts.vehicle);
  console.log(`Homotopy Continuation: ${opts.fromVehicle} -> ${opts.vehicle} (${targetAsset.vehicleName})`);
  console.log(`Seed: ${opts.seed} (${curActs.length} ticks) | Schedule: [${opts.alphas.join(', ')}] | Workers: ${opts.workers}`);

  let curTrace = await buildReferenceTrace(curActs, opts.fromVehicle, null);
  console.log(`Initial ref (${opts.fromVehicle}): finish=${formatTime(curTrace.summary.finishMs)} L1=${curTrace.summary.lap1Ms} L2=${curTrace.summary.lap2Ms}`);

  // Build queue of target alphas; dynamically bisect on failure!
  const queue = [...opts.alphas];
  if (queue[queue.length - 1] !== 1) queue.push(1);

  while (queue.length > 0) {
    const nextAlpha = queue[0];
    console.log(`\n=== Homotopy Step: alpha ${curAlpha.toFixed(3)} -> ${nextAlpha.toFixed(3)} ===`);
    const res = await trackHomotopyStep(curActs, curTrace.refPts, {
      fromVehicle: opts.fromVehicle,
      vehicle: opts.vehicle,
      alpha: nextAlpha,
      workers: opts.workers,
      stride: opts.stride,
      horizon: opts.horizon,
      beamWidth: opts.beamWidth,
    });

    if (res.ok) {
      queue.shift();
      curAlpha = nextAlpha;
      curActs = res.acts;
      console.log(`  PASS alpha=${nextAlpha.toFixed(3)}: finish=${formatTime(res.finishMs)} (L1=${res.summary.lap1Ms} L2=${res.summary.lap2Ms}) patches=${res.totalPatches} beam=${res.beamRecoveries} bt=${res.backtracks} in ${res.elapsedSec.toFixed(1)}s`);
      if (opts.scratchDir) {
        fs.mkdirSync(opts.scratchDir, { recursive: true });
        fs.writeFileSync(path.join(opts.scratchDir, `alpha-${nextAlpha.toFixed(3)}.json`), JSON.stringify({
          vehicleId: opts.vehicle,
          fromVehicleId: opts.fromVehicle,
          alpha: nextAlpha,
          finishMs: res.finishMs,
          packedActions: curActs,
        }));
      }
      if (nextAlpha < 1) {
        curTrace = await buildReferenceTrace(curActs, opts.vehicle, { fromVehicleId: opts.fromVehicle, alpha: nextAlpha });
      }
    } else {
      const gap = nextAlpha - curAlpha;
      if (gap < 0.015) {
        throw new Error(`Homotopy failed at alpha=${nextAlpha.toFixed(3)} (prog=${res.prog.toFixed(1)}m) even after step bisection.`);
      }
      const midAlpha = Number(((curAlpha + nextAlpha) / 2).toFixed(4));
      console.log(`  RETRY via step bisection: inserting alpha=${midAlpha.toFixed(4)} (failed at prog=${res.prog.toFixed(1)}m in ${res.elapsedSec.toFixed(1)}s)`);
      queue.unshift(midAlpha);
    }
  }

  // Independent 100% unmodified stock verification!
  console.log(`\n=== Independent Pure Stock-${opts.vehicle} Verification (homotopy=null) ===`);
  const verify = await replayWr1636StructuredActions(curActs, { vehicleId: opts.vehicle, recordReplay: false, recordEdges: true });
  assert.equal(verify.summary.completed, true, 'Stock vehicle run must complete 2 laps');
  assert.equal(verify.summary.hardCrashes, 0, 'Stock vehicle run must have 0 hard crashes');
  assert.equal(verify.summary.autoResets, 0, 'Stock vehicle run must have 0 auto resets');

  const edgeVerify = await replayWr1636EdgeTicks(verify.edgeTicks, { vehicleId: opts.vehicle, recordReplay: false });
  const posDiff = Math.hypot(
    verify.summary.endPos.x - edgeVerify.summary.endPos.x,
    verify.summary.endPos.y - edgeVerify.summary.endPos.y,
    verify.summary.endPos.z - edgeVerify.summary.endPos.z,
  );
  assert.ok(posDiff < 1e-6, `Edge parity failed: ${posDiff}m`);
  assert.equal(verify.summary.finishMs, edgeVerify.summary.finishMs, 'Edge finishMs mismatch');

  const outBase = path.resolve(process.cwd(), opts.output);
  fs.mkdirSync(path.dirname(outBase), { recursive: true });
  const jsonPath = `${outBase}.json`;
  fs.writeFileSync(jsonPath, JSON.stringify({
    kind: 'homotopy-stock-seed',
    vehicleId: opts.vehicle,
    vehicleName: targetAsset.vehicleName,
    fromVehicleId: opts.fromVehicle,
    seed: opts.seed,
    physicsProfile: `stock-${opts.vehicle}`,
    dualBoostAuto: false,
    finishMs: verify.summary.finishMs,
    lap1Ms: verify.summary.lap1Ms,
    lap2Ms: verify.summary.lap2Ms,
    hardCrashes: verify.summary.hardCrashes,
    autoResets: verify.summary.autoResets,
    maxSpeedKmh: verify.summary.maxSpeedKmh,
    parityEndPosDiffM: posDiff,
    packedActions: curActs,
    edgeTicks: verify.edgeTicks,
  }));

  console.log(`\nSUCCESS! Verified pure stock-${opts.vehicle} (${targetAsset.vehicleName}) 2-lap seed saved to ${jsonPath}`);
  console.log(`  finish=${formatTime(verify.summary.finishMs)} (${verify.summary.finishMs}ms) L1=${verify.summary.lap1Ms} L2=${verify.summary.lap2Ms} maxV=${verify.summary.maxSpeedKmh.toFixed(1)} km/h crashes=0 resets=0 parity=${posDiff.toFixed(6)}m`);
  console.log(`  Total wall time: ${((performance.now() - tStart) / 1000).toFixed(1)}s`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
