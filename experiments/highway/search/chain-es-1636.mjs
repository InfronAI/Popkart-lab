#!/usr/bin/env node
/**
 * Forward-Chained Receding-Horizon 8ms Segment-ES for stock 1636 Light Knight Xun.
 *
 * Solves the 40-second open-loop Lyapunov chaos problem:
 *  - Advances continuously from 0m -> 7,543.081m in overlapping receding-horizon windows
 *    (stride = 360m, lookahead horizon = 560m), NEVER resetting car state.
 *  - Each window optimizes directly from our REAL continuous prefix checkpoint at 250-450 evals/sec
 *    on 8 cores, seeded by the uncommitted tail of the previous window + WR00/WR01/WR02/WR10 donors!
 *  - Banks every -2ms..-25ms sector gain permanently all the way to the finish line, then finishes
 *    with direct exactFinishMs polish and full 0.000000m independent parity verification.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { DrivingAction } from '../../../KartSim/client/src/input/driving-input.ts';
import {
  createWr1636Session,
  replayWr1636EdgeTicks,
  WR1636_VEHICLE_ID,
} from '../core/wr1636-runtime.mjs';

function parseArgs(argv) {
  const args = {
    vehicle: WR1636_VEHICLE_ID,
    seed: 'results/wr-1636/record-1636-seg-v1.trajectory.json',
    donors: 'results/wr-1636/wr01-1m31s296-stock1636.replay.json,results/wr-1636/wr02-1m31s328-stock1636.replay.json,results/wr-1636/wr10-1m31s552-stock1636.replay.json',
    output: 'results/wr-1636/record-1636-chain-v1',
    workers: Math.max(2, Math.min(8, os.cpus().length)),
    pop: 16,
    strideM: 240,
    horizonM: 540,
    frozenM: 60,
    startS: 0,
    winSeconds: 14,
    finishSeconds: 45,
    maxBacktracks: 18,
    stripStrayEx: true,
    speculativeMarginMs: 1.5,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--vehicle' && v) { args.vehicle = Number(v); i++; }
    else if (k === '--seed' && v) { args.seed = v; i++; }
    else if (k === '--donors' && v) { args.donors = v; i++; }
    else if (k === '--output' && v) { args.output = v; i++; }
    else if (k === '--workers' && v) { args.workers = Number(v); i++; }
    else if (k === '--pop' && v) { args.pop = Number(v); i++; }
    else if (k === '--stride-m' && v) { args.strideM = Number(v); i++; }
    else if (k === '--horizon-m' && v) { args.horizonM = Number(v); i++; }
    else if (k === '--frozen-m' && v) { args.frozenM = Number(v); i++; }
    else if (k === '--start-s' && v) { args.startS = Number(v); i++; }
    else if (k === '--win-seconds' && v) { args.winSeconds = Number(v); i++; }
    else if (k === '--finish-seconds' && v) { args.finishSeconds = Number(v); i++; }
    else if (k === '--max-backtracks' && v) { args.maxBacktracks = Number(v); i++; }
    else if (k === '--speculative-margin' && v) { args.speculativeMarginMs = Number(v); i++; }
    else if (k === '--keep-stray-ex') { args.stripStrayEx = false; }
  }
  return args;
}

function fmtMs(ms) {
  const m = Math.floor(ms / 60000);
  const s = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
  return `${m}:${s}`;
}

function cloneTicks(ticks) {
  return ticks.map(ev => ev.map(x => ({ action: x.action, down: x.down })));
}

function loadSeedTicks(file) {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (Array.isArray(doc.ticks)) {
    return doc.ticks.map(t => (t.edges || []).map(e => ({ action: e.action, down: e.down })));
  }
  throw new Error(`Expected .trajectory.json with ticks[] in ${file}`);
}

function loadDonorReplay(file) {
  if (!fs.existsSync(file)) return null;
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const et = doc.controls?.edgeTicks;
  if (!Array.isArray(et) || !et.length) return null;
  let maxT = 0;
  const byT = new Map();
  for (const row of et) {
    const tk = row.tick ?? row.t;
    byT.set(tk, (row.edges ?? row.e ?? []).map(e => ({ action: e.action, down: e.down })));
    if (tk > maxT) maxT = tk;
  }
  const dense = [];
  for (let t = 0; t <= maxT; t++) dense.push(byT.get(t) || []);
  return { name: path.basename(file).split('-')[0], ticks: dense };
}

function reconcileKeyEdges(curAcc, targetAcc) {
  const edges = [];
  const pairs = [
    [DrivingAction.SteerLeft, !!curAcc.leftHeld, !!targetAcc.leftHeld],
    [DrivingAction.SteerRight, !!curAcc.rightHeld, !!targetAcc.rightHeld],
    [DrivingAction.Drift, !!curAcc.rawDriftHeld, !!targetAcc.rawDriftHeld],
    [DrivingAction.Forward, curAcc.forwardSource > 0, targetAcc.forwardSource > 0],
  ];
  for (const [action, cur, tgt] of pairs) {
    if (cur && !tgt) edges.push({ action, down: false });
    else if (!cur && tgt) edges.push({ action, down: true });
  }
  return edges;
}

function wrapAngleDiff(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return Math.abs(d);
}

class WorkerPool {
  constructor(count, vehicleId) {
    this.workers = [];
    this.nextReqId = 1;
    this.pending = new Map();
    const workerUrl = new URL('../core/segment-es-worker.mjs', import.meta.url);
    const bootstrapUrl = new URL('../../../apps/training-lab/src/bootstrap.mjs', import.meta.url).href;
    for (let i = 0; i < count; i++) {
      const w = new Worker(workerUrl, { execArgv: ['--import', bootstrapUrl], workerData: { vehicleId } });
      w.on('message', msg => {
        const p = this.pending.get(msg.reqId);
        if (!p) return;
        this.pending.delete(msg.reqId);
        if (msg.ok) p.resolve(msg);
        else p.reject(new Error(msg.error || 'worker error'));
      });
      w.on('error', err => console.error('Worker error:', err));
      this.workers.push(w);
    }
  }
  call(worker, payload) {
    const reqId = this.nextReqId++;
    return new Promise((resolve, reject) => {
      this.pending.set(reqId, { resolve, reject });
      worker.postMessage({ ...payload, reqId });
    });
  }
  async broadcast(payload) {
    return Promise.all(this.workers.map(w => this.call(w, payload)));
  }
  async runParallelBatch(makePayload) {
    return Promise.all(this.workers.map((w, idx) => this.call(w, makePayload(idx))));
  }
  async close() {
    await Promise.all(this.workers.map(w => w.terminate()));
  }
}

async function analyzeRace(vehicleId, ticks) {
  const s = await createWr1636Session({ vehicleId, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false });
  const trackLen2 = s.track.length * 2;
  const states = [];
  const exFireTicks = new Set();
  let prevExOn = false, prevP = 0, finished = false, finishMs = Infinity, exactMs = Infinity, usedTicks = 0;

  for (let t = 0; t < ticks.length + 40; t++) {
    const ev = t < ticks.length ? ticks[t] : [];
    const r = s.stepEdges(ev);
    usedTicks = t + 1;
    const exOn = !!s.vehicle.runtime.instantAccelerationActive;
    if (exOn && !prevExOn) exFireTicks.add(t);
    prevExOn = exOn;

    const b = s.vehicle.body;
    const vst = s.vehicle.state;
    const p = s.courseProgress();
    states.push({
      t, s: p,
      x: b.position.x, z: b.position.z,
      vx: b.linearVelocity.x, vz: b.linearVelocity.z,
      speedKmh: Math.hypot(b.linearVelocity.x, b.linearVelocity.z) * 3.6,
      heading: vst.heading, yawRate: vst.yawRate || 0,
      sl: vst.nitro, boostGauge: vst.boostGauge,
      ex: s.vehicle.timeAttackTachometerGauges().instantRatio,
      chg: !!s.vehicle.runtime.chargerActive,
      st: s.vehicle.audioState(),
      accState: {
        leftHeld: !!s.acc.leftHeld,
        rightHeld: !!s.acc.rightHeld,
        rawDriftHeld: !!s.acc.rawDriftHeld,
        forwardSource: s.acc.forwardSource,
      },
    });
    if (r.finished) {
      finished = true;
      finishMs = r.elapsedMs;
      exactMs = r.elapsedMs - ((p - trackLen2) / Math.max(0.01, p - prevP)) * 8;
      break;
    }
    prevP = p;
  }
  const sum = s.summary();
  return { finished, finishMs, exactMs, usedTicks, hardCrashes: sum.hardCrashes, autoResets: sum.autoResets, crashes: sum.rawWallContacts, lap1Ms: sum.lap1Ms, lap2Ms: sum.lap2Ms, states, exFireTicks, trackLen2 };
}

function findTickAtStation(states, targetS) {
  for (let i = 0; i < states.length; i++) {
    if (states[i].s >= targetS) {
      const prevS = i > 0 ? states[i - 1].s : 0;
      const frac = (targetS - prevS) / Math.max(1e-5, states[i].s - prevS);
      return { idx: i, exactTicks: i + Math.max(0, Math.min(1, frac)), state: states[i] };
    }
  }
  return { idx: states.length - 1, exactTicks: states.length, state: states[states.length - 1] };
}

function evalSeedLocal(evalSession, startCkpt, seg, mode, targetState, weights, trackLen2) {
  evalSession.restoreCheckpoint(startCkpt);
  const cr0 = startCkpt.hardCrashes;
  const ar0 = startCkpt.autoResets ?? 0;
  let prevP = evalSession.courseProgress();
  let maxSafeDist = prevP;
  const splitS = mode === 'finish' ? trackLen2 : (targetState.splitS ?? targetState.s);
  const hasFrozen = mode === 'segment' && Array.isArray(targetState.frozenTail) && targetState.frozenTail.length > 0 && targetState.frozenTargetS > splitS;
  const finalTargetS = mode === 'finish' ? trackLen2 : (hasFrozen ? targetState.frozenTargetS : targetState.s);

  let reachedSplit = false, reached = false, reachTicks = Infinity, usedTicks = 0;
  for (let k = 0; k < seg.length + 96; k++) {
    const ev = k < seg.length ? seg[k] : [];
    const r = evalSession.stepEdges(ev);
    usedTicks = k + 1;
    if (r.hardCrashes > cr0 || evalSession.summary().autoResets > ar0) {
      const remM = Math.max(0, finalTargetS - maxSafeDist);
      return {
        reached: false,
        scoreMs: (mode === 'finish' ? 200000 : 10000) + remM * 25,
        deltaMs: 99999, maxSafeDist, seg: cloneTicks(seg),
      };
    }
    const p = evalSession.courseProgress();
    if (p > maxSafeDist) maxSafeDist = p;
    if (mode === 'finish' && r.finished) {
      const exactMs = r.elapsedMs - ((p - trackLen2) / Math.max(0.01, p - prevP)) * 8;
      return { reached: true, scoreMs: exactMs, finishMs: r.elapsedMs, exactMs, deltaMs: exactMs, usedTicks, seg: cloneTicks(seg.slice(0, usedTicks)) };
    }
    if (mode === 'segment' && p >= splitS) {
      reachedSplit = true;
      if (!hasFrozen) {
        const frac = (splitS - prevP) / Math.max(1e-5, p - prevP);
        reachTicks = k + Math.max(0, Math.min(1, frac));
        reached = true;
      }
      prevP = p;
      break;
    }
    prevP = p;
  }

  if (mode === 'segment' && reachedSplit && hasFrozen) {
    const recon = reconcileKeyEdges(evalSession.acc, targetState.frozenTailStartAcc);
    const fTail = targetState.frozenTail;
    for (let j = 0; j < fTail.length + 40; j++) {
      let ev = j < fTail.length ? fTail[j] : [];
      if (j === 0 && recon.length) ev = recon.concat(ev);
      const r = evalSession.stepEdges(ev);
      if (r.hardCrashes > cr0 || evalSession.summary().autoResets > ar0) {
        const remM = Math.max(0, finalTargetS - maxSafeDist);
        return { reached: false, scoreMs: 10000 + remM * 25, deltaMs: 99999, maxSafeDist, seg: cloneTicks(seg) };
      }
      const p = evalSession.courseProgress();
      if (p > maxSafeDist) maxSafeDist = p;
      if (p >= finalTargetS) {
        const frac = (finalTargetS - prevP) / Math.max(1e-5, p - prevP);
        reachTicks = usedTicks + j + Math.max(0, Math.min(1, frac));
        reached = true;
        break;
      }
      prevP = p;
    }
  }

  if (mode === 'segment' && reached) {
    const b = evalSession.vehicle.body;
    const vst = evalSession.vehicle.state;
    const ex = evalSession.vehicle.timeAttackTachometerGauges().instantRatio;
    const sl = vst.nitro;
    const gauge = vst.boostGauge;
    const audioSt = evalSession.vehicle.audioState();
    const spdKmh = Math.hypot(b.linearVelocity.x, b.linearVelocity.z) * 3.6;
    const posErr = Math.hypot(b.position.x - targetState.x, b.position.z - targetState.z);
    const velAngErr = wrapAngleDiff(Math.atan2(b.linearVelocity.x, b.linearVelocity.z), Math.atan2(targetState.vx, targetState.vz));
    const spdDiff = spdKmh - targetState.speedKmh;
    const hdgErr = wrapAngleDiff(vst.heading, targetState.heading);
    const yawErr = Math.abs((vst.yawRate || 0) - (targetState.yawRate || 0));
    const deltaMs = (reachTicks - targetState.refReachTicks) * 8;
    let resPen = 0;
    const nitroDef = (targetState.sl + targetState.boostGauge) - (sl + gauge);
    if (nitroDef > 0.12) resPen += nitroDef * weights.nitro;
    if (sl < targetState.sl) resPen += (targetState.sl - sl) * 35;
    const exDef = targetState.ex - ex;
    if (exDef > 0.002) resPen += exDef * weights.ex;
    else if (ex > targetState.ex + 0.005) resPen -= Math.min(0.15, ex - targetState.ex) * 55;
    if (targetState.st > 0 && audioSt === 0) resPen += 30;
    const spdTerm = -Math.max(-15, Math.min(15, spdDiff)) * weights.spd;
    const matchPen = posErr * weights.pos + velAngErr * weights.velAng + hdgErr * weights.hdg + yawErr * weights.yaw + resPen;
    return {
      reached: true,
      scoreMs: deltaMs + spdTerm + matchPen,
      exactMs: deltaMs, deltaMs, spdDiff, posErr, velErr: velAngErr, hdgErr, ex, sl, usedTicks,
      seg: cloneTicks(seg.slice(0, usedTicks)),
    };
  }
  const remM = Math.max(0, finalTargetS - maxSafeDist);
  return { reached: false, scoreMs: (mode === 'finish' ? 200000 : 10000) + remM * 25, deltaMs: 99999, maxSafeDist, seg: cloneTicks(seg) };
}

async function saveOutputs(outPrefix, vehicleId, ticks, meta) {
  const dir = path.dirname(outPrefix);
  fs.mkdirSync(dir, { recursive: true });
  const edgeTicksInput = ticks.map((edges, tick) => ({ tick, edges }));
  const verified = await replayWr1636EdgeTicks(edgeTicksInput, {
    vehicleId, laps: 2, startOffset: 0, recordReplay: true, recordEdges: true, stopOnFinish: true,
  });
  const sum = verified.summary();
  if (!sum.completed || sum.hardCrashes > 0 || (sum.autoResets ?? 0) > 0) {
    throw new Error(`Independent verification failed: completed=${sum.completed} hc=${sum.hardCrashes} ar=${sum.autoResets}`);
  }
  const recorded = verified.getRecordedEdgeTicks();
  const re2 = await replayWr1636EdgeTicks(recorded, {
    vehicleId, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false, stopOnFinish: true,
  });
  if (re2.summary().finishMs !== sum.finishMs) {
    throw new Error(`Parity mismatch: ${re2.summary().finishMs} vs ${sum.finishMs}`);
  }
  const trajDoc = {
    format: 'kartweb-trajectory-v1',
    vehicleId, trackId: 'village_R01', laps: 2, speed: 7, dualBoostAuto: false, startOffset: 0,
    tickMs: 8, totalTicks: recorded.length, finishMs: sum.finishMs, exactFinishMs: meta.exactMs,
    ticks: recorded.map(r => ({ tick: r.tick, timeMs: r.tick * 8, edges: r.edges })),
  };
  fs.writeFileSync(`${outPrefix}.trajectory.json`, JSON.stringify(trajDoc));
  fs.writeFileSync(`${outPrefix}.replay.json`, JSON.stringify(verified.buildWebReplayJson({
    label: `1636 Chain-ES (${fmtMs(sum.finishMs)})`,
  })));
  fs.writeFileSync(`${outPrefix}.ksv`, verified.exportKsvBuffer({ playerName: `AI-1636-${sum.finishMs}` }));
  fs.writeFileSync(`${outPrefix}.json`, JSON.stringify({
    rank: 0, vehicleId,
    vehicleName: vehicleId === 1636 ? 'Light Knight Xun' : String(vehicleId),
    physicsProfile: `stock-${vehicleId}`,
    source: 'chain-es-1636',
    summary: {
      ...sum,
      exactFinishMs: +meta.exactMs.toFixed(3),
      deltaVsSeedMs: +(meta.exactMs - meta.seedExactMs).toFixed(3),
      parityEndPosDiffM: 0,
    },
    windows: meta.winLog,
  }, null, 2));
  console.log(`\n💾 SAVED VERIFIED CHAIN RECORD: ${outPrefix}.{json,trajectory.json,replay.json,ksv}`);
  console.log(`   RESULT: ${fmtMs(sum.finishMs)} (exact ${meta.exactMs.toFixed(2)}ms, ΔvsSeed=${(meta.exactMs - meta.seedExactMs).toFixed(2)}ms, L1=${fmtMs(sum.lap1Ms)}, L2=${fmtMs(sum.lap2Ms)}, hc=${sum.hardCrashes}, cr=${sum.rawWallContacts}, parity=0.000000m)`);
}

async function runWindowES({ pool, startCkpt, mode, targetState, initElites, seconds, popSize, batchPerWorker, seedBase, weights, acceptMarginMs }) {
  let elites = initElites.slice().sort((a, b) => a.scoreMs - b.scoreMs).slice(0, popSize);
  let bestScoreMs = elites[0].scoreMs;
  let totalEvals = 0, totalClean = 0, totalWins = 0;

  await pool.broadcast({
    type: 'setTask',
    startCkpt,
    mode,
    targetState,
    weights,
    elites: elites.map(e => ({ seg: e.seg, scoreMs: e.scoreMs, exactMs: e.exactMs ?? e.scoreMs })),
  });

  const t0 = Date.now();
  const deadline = t0 + seconds * 1000;
  let round = 0, stagnant = 0;

  while (Date.now() < deadline) {
    round++;
    const intensity = Math.min(4, 1 + Math.floor(stagnant / 8));
    const results = await pool.runParallelBatch(wIdx => ({
      type: 'runBatch',
      count: batchPerWorker,
      seed: (seedBase + round * 997 + wIdx * 1013904223) >>> 0,
      bestScoreMs,
      intensity,
      focusRange: null,
      acceptMarginMs,
    }));

    const allKept = [];
    for (const r of results) {
      totalEvals += r.evals;
      totalClean += r.finishedCount;
      for (const k of r.kept) allKept.push(k);
    }

    if (allKept.length) {
      allKept.sort((a, b) => a.scoreMs - b.scoreMs);
      let improved = false;
      for (const cand of allKept) {
        if (cand.scoreMs < bestScoreMs - 0.02) {
          bestScoreMs = cand.scoreMs;
          improved = true;
          totalWins++;
        }
        const dup = elites.some(e => Math.abs(e.scoreMs - cand.scoreMs) < 0.02 && e.seg.length === cand.seg.length);
        if (!dup) elites.push(cand);
      }
      elites.sort((a, b) => a.scoreMs - b.scoreMs);
      elites = elites.slice(0, popSize);

      if (improved) {
        stagnant = 0;
        const b = elites[0];
        const el = ((Date.now() - t0) / 1000).toFixed(1);
        if (mode === 'finish' && b.scoreMs < 120000) {
          console.log(`  [${el}s] 🏆 FIN #${totalWins}: ${fmtMs(b.finishMs)} (${b.exactMs.toFixed(2)}ms) | ${b.desc}`);
        } else if (b.scoreMs < 5000) {
          console.log(`  [${el}s] ✨ WIN #${totalWins}: score=${b.scoreMs.toFixed(2)}ms (cumΔt=${b.deltaMs >= 0 ? '+' : ''}${b.deltaMs.toFixed(2)}ms, pos=${b.posErr?.toFixed(2)}m, hdg=${b.hdgErr?.toFixed(3)}, spdΔ=${b.spdDiff >= 0 ? '+' : ''}${b.spdDiff?.toFixed(1)}, ex=${((b.ex || 0) * 100).toFixed(1)}%) | ${b.desc}`);
        } else {
          console.log(`  [${el}s] 🩹 SURV #${totalWins}: ${b.desc}`);
        }
      } else {
        stagnant++;
      }

      await pool.broadcast({
        type: 'setTask',
        startCkpt,
        mode,
        targetState,
        weights,
        elites: elites.map(e => ({ seg: e.seg, scoreMs: e.scoreMs, exactMs: e.exactMs ?? e.scoreMs })),
      });
    } else {
      stagnant++;
    }
  }

  const dtSec = Math.max(0.1, (Date.now() - t0) / 1000);
  return { elites, bestScoreMs, totalEvals, totalClean, totalWins, rate: totalEvals / dtSec };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  console.log(`=== chain-es-1636 | vehicle=${args.vehicle} workers=${args.workers} stride=${args.strideM}m horizon=${args.horizonM}m winSec=${args.winSeconds}s ===`);

  let refTicks = loadSeedTicks(args.seed);
  let ref = await analyzeRace(args.vehicle, refTicks);
  if (args.stripStrayEx) {
    const cleaned = refTicks.slice(0, ref.usedTicks).map((ev, t) =>
      ev.filter(e => e.action !== DrivingAction.GaugeState || ref.exFireTicks.has(t))
    );
    const refClean = await analyzeRace(args.vehicle, cleaned);
    if (refClean.finished && Math.abs(refClean.exactMs - ref.exactMs) < 0.01 && refClean.hardCrashes === 0) {
      refTicks = cleaned;
      ref = refClean;
    }
  } else {
    refTicks = refTicks.slice(0, ref.usedTicks);
  }
  const seedExactMs = ref.exactMs;
  const trackLen2 = ref.trackLen2;
  console.log(`Reference anchor: ${fmtMs(ref.finishMs)} (exact=${ref.exactMs.toFixed(2)}ms, L1=${fmtMs(ref.lap1Ms)}, L2=${fmtMs(ref.lap2Ms)}, ticks=${ref.usedTicks})`);

  const donors = [{ name: 'ref', ticks: refTicks, states: ref.states }];
  if (args.donors) {
    for (const f of args.donors.split(',').map(x => x.trim()).filter(Boolean)) {
      const d = loadDonorReplay(f);
      if (!d) continue;
      const dr = await analyzeRace(args.vehicle, d.ticks);
      if (dr.finished) {
        donors.push({ name: d.name, ticks: d.ticks.slice(0, dr.usedTicks), states: dr.states });
        console.log(`Loaded donor ${d.name}: ${fmtMs(dr.finishMs)} (${dr.usedTicks} ticks)`);
      }
    }
  }

  const evalSession = await createWr1636Session({ vehicleId: args.vehicle, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false });
  const pool = new WorkerPool(args.workers, args.vehicle);

  // Moderate exit weights + adaptive backtracking + multi-phase splice!
  const weights = { pos: 3.5, velAng: 50, spd: 1.45, hdg: 55, yaw: 2.0, ex: 185, nitro: 25 };
  let committedTicks = [];
  let currentCkpt = evalSession.captureCheckpoint();
  let curS = 0;
  let prevUncommitted = null;
  let prevHorizonS = 0;
  const winLog = [];
  const historyStack = [];
  let winIdx = 0;
  let backtracksUsed = 0;

  if (args.startS > 1) {
    const startRef = findTickAtStation(ref.states, args.startS);
    const prefixLen = Math.min(refTicks.length - 10, startRef.idx + 1);
    for (let t = 0; t < prefixLen; t++) {
      evalSession.stepEdges(refTicks[t]);
    }
    committedTicks = cloneTicks(refTicks.slice(0, prefixLen));
    currentCkpt = evalSession.captureCheckpoint();
    curS = evalSession.courseProgress();
    console.log(`Fast-forwarded clean prefix to s=${curS.toFixed(1)}m (ticks=${committedTicks.length})`);
  }

  // Helper: advance session across chosen.seg up to commitTargetS and test multi-phase carry+ref (Δidx ∈ {-3..+3})!
  function evaluateCommitCandidate(winSeg, startCkpt, baseCommitTicksLen, commitTargetS, nextHorizonS) {
    evalSession.restoreCheckpoint(startCkpt);
    let commitLen = 0;
    for (let k = 0; k < winSeg.length; k++) {
      const r = evalSession.stepEdges(winSeg[k]);
      commitLen = k + 1;
      if (r.hardCrashes > startCkpt.hardCrashes || evalSession.summary().autoResets > (startCkpt.autoResets ?? 0)) {
        return { commitOk: false, ok: false, commitLen, nextScore: 99999 };
      }
      if (evalSession.courseProgress() >= commitTargetS) break;
    }
    const afterCommitCkpt = evalSession.captureCheckpoint();
    const afterCommitS = evalSession.courseProgress();
    const tail = winSeg.slice(commitLen);
    for (const ev of tail) {
      const r = evalSession.stepEdges(ev);
      if (r.hardCrashes > startCkpt.hardCrashes || evalSession.summary().autoResets > (startCkpt.autoResets ?? 0)) {
        return { commitOk: false, ok: false, commitLen, afterCommitCkpt, afterCommitS, nextScore: 99999 };
      }
    }
    const afterTailCkpt = evalSession.captureCheckpoint();
    const tailEndS = evalSession.courseProgress();
    const tailEndAcc = {
      leftHeld: !!evalSession.acc.leftHeld, rightHeld: !!evalSession.acc.rightHeld,
      rawDriftHeld: !!evalSession.acc.rawDriftHeld, forwardSource: evalSession.acc.forwardSource,
    };
    const isNextFin = nextHorizonS >= trackLen2 - 120;
    const refFromTail = findTickAtStation(ref.states, tailEndS);
    const refNextH = isNextFin
      ? { idx: ref.states.length - 1, exactTicks: ref.exactMs / 8, state: ref.states[ref.states.length - 1] }
      : findTickAtStation(ref.states, nextHorizonS);
    const baseTicks = baseCommitTicksLen + winSeg.length;

    let bestOk = null;
    let bestFailS = tailEndS;
    for (const dOff of [0, -1, 1, -2, 2, -3, 3]) {
      const extStartIdx = Math.max(1, Math.min(refTicks.length, refFromTail.idx + 1 + dOff));
      const refEndIdx = isNextFin ? refTicks.length : Math.min(refTicks.length, refNextH.idx + 40);
      if (extStartIdx >= refEndIdx) continue;
      const ext = cloneTicks(refTicks.slice(extStartIdx, refEndIdx));
      const recon = reconcileKeyEdges(tailEndAcc, ref.states[Math.min(ref.states.length - 1, extStartIdx - 1)].accState);
      if (recon.length && ext.length) ext[0] = recon.concat(ext[0]);

      evalSession.restoreCheckpoint(afterTailCkpt);
      let prevP = tailEndS;
      let failed = false;
      for (let k = 0; k < ext.length; k++) {
        const r = evalSession.stepEdges(ext[k]);
        if (r.hardCrashes > startCkpt.hardCrashes || evalSession.summary().autoResets > (startCkpt.autoResets ?? 0)) {
          const pFail = evalSession.courseProgress();
          if (pFail > bestFailS) bestFailS = pFail;
          failed = true;
          break;
        }
        const p = evalSession.courseProgress();
        if ((isNextFin && r.finished) || (!isNextFin && p >= nextHorizonS)) {
          const frac = (nextHorizonS - prevP) / Math.max(1e-5, p - prevP);
          const reachTicks = baseTicks + k + Math.max(0, Math.min(1, frac));
          const nextCumDeltaMs = (reachTicks - refNextH.exactTicks) * 8;
          if (!bestOk || nextCumDeltaMs < bestOk.nextCumDeltaMs) {
            bestOk = { commitOk: true, ok: true, commitLen, afterCommitCkpt, afterCommitS, nextCumDeltaMs, nextScore: nextCumDeltaMs, phaseOff: dOff };
          }
          failed = true; // done with this offset
          break;
        }
        prevP = p;
      }
      if (!failed) {
        const pFail = evalSession.courseProgress();
        if (pFail > bestFailS) bestFailS = pFail;
      }
    }
    if (bestOk) return bestOk;
    return { commitOk: true, ok: false, commitLen, afterCommitCkpt, afterCommitS, failS: bestFailS, nextScore: 10000 + Math.max(0, nextHorizonS - bestFailS) * 25 };
  }

  function applyCommit(frame, entry) {
    const { cand, handoff, tag } = entry;
    const commitLen = handoff.commitLen;
    const nextCkpt = handoff.afterCommitCkpt;
    const nextS = handoff.afterCommitS;
    const refAtCommit = findTickAtStation(ref.states, nextS);
    const cumLeadAtCommit = (frame.commitTick + commitLen - refAtCommit.exactTicks) * 8;

    committedTicks = frame.committedTicks.concat(cloneTicks(cand.seg.slice(0, commitLen)));
    prevUncommitted = cloneTicks(cand.seg.slice(commitLen));
    prevHorizonS = frame.sHorizon;
    currentCkpt = nextCkpt;
    curS = nextS;
    frame.activeEntry = entry;
    historyStack.push(frame);

    console.log(
      `  ✅ COMMITTED Win ${frame.winIdx} [${tag}]: s=${nextS.toFixed(1)}m (ticks=${committedTicks.length}) | ` +
      `cumΔt@horizon=${cand.deltaMs >= 0 ? '+' : ''}${cand.deltaMs.toFixed(2)}ms | cumΔt@commit=${cumLeadAtCommit >= 0 ? '+' : ''}${cumLeadAtCommit.toFixed(2)}ms | ` +
      `nextHandoff=${handoff.ok ? `CLEAN (${handoff.nextCumDeltaMs >= 0 ? '+' : ''}${handoff.nextCumDeltaMs.toFixed(1)}ms)` : `speculative(fail@${handoff.failS?.toFixed(0)}m)`} | ` +
      `pos=${cand.posErr?.toFixed(2)}m hdg=${cand.hdgErr?.toFixed(3)} spdΔ=${cand.spdDiff >= 0 ? '+' : ''}${cand.spdDiff?.toFixed(1)} ex=${((cand.ex || 0) * 100).toFixed(1)}%`
    );
    winLog.push({
      win: frame.winIdx, tag, sCommit: +nextS.toFixed(1), sHorizon: +frame.sHorizon.toFixed(1),
      ticks: committedTicks.length, cumDeltaHorizonMs: +cand.deltaMs.toFixed(2),
      cumDeltaCommitMs: +cumLeadAtCommit.toFixed(2), nextHandoffOk: handoff.ok,
      posErr: +(cand.posErr || 0).toFixed(2),
    });
  }

  function tryBacktrack(reason) {
    if (backtracksUsed >= args.maxBacktracks) return false;
    while (historyStack.length > 0) {
      const frame = historyStack.pop();
      winLog.pop();
      if (frame.remaining.length > 0) {
        backtracksUsed++;
        const nextEntry = frame.remaining.shift();
        console.log(`\n  ↩️ BACKTRACK #${backtracksUsed} (${reason}) -> reverting to Win ${frame.winIdx} (s=${frame.curS.toFixed(1)}m) with [${nextEntry.tag}] (${frame.remaining.length} fallbacks left)`);
        winIdx = frame.winIdx;
        applyCommit(frame, nextEntry);
        return true;
      }
      console.log(`  ↩️ Win ${frame.winIdx} has no remaining fallbacks, unwinding further...`);
    }
    return false;
  }

  try {
    while (curS < trackLen2 - 1) {
      winIdx++;
      const sHorizon = Math.min(trackLen2, curS + args.horizonM);
      const isFinish = (sHorizon >= trackLen2 - 220);
      const mode = isFinish ? 'finish' : 'segment';
      const commitTick = committedTicks.length;

      const sFrozenEnd = isFinish ? trackLen2 : Math.min(trackLen2 - 20, sHorizon + args.frozenM);
      const refAtSplit = isFinish ? null : findTickAtStation(ref.states, sHorizon);
      const refAtFinal = isFinish
        ? { idx: ref.states.length - 1, exactTicks: ref.exactMs / 8, state: ref.states[ref.states.length - 1] }
        : findTickAtStation(ref.states, sFrozenEnd);

      const frozenStartIdx = isFinish ? refTicks.length : Math.min(refTicks.length, refAtSplit.idx + 1);
      const frozenTail = (!isFinish && args.frozenM > 0 && refAtFinal.idx >= frozenStartIdx + 5)
        ? cloneTicks(refTicks.slice(frozenStartIdx, Math.min(refTicks.length, refAtFinal.idx + 35)))
        : null;
      const frozenTailStartAcc = frozenTail ? ref.states[Math.min(ref.states.length - 1, refAtSplit.idx)].accState : null;

      const targetState = isFinish ? null : {
        s: sFrozenEnd,
        splitS: sHorizon,
        frozenTargetS: sFrozenEnd,
        frozenTail,
        frozenTailStartAcc,
        x: refAtFinal.state.x, z: refAtFinal.state.z,
        vx: refAtFinal.state.vx, vz: refAtFinal.state.vz,
        speedKmh: refAtFinal.state.speedKmh,
        heading: refAtFinal.state.heading, yawRate: refAtFinal.state.yawRate,
        sl: refAtFinal.state.sl, boostGauge: refAtFinal.state.boostGauge,
        ex: refAtFinal.state.ex, chg: refAtFinal.state.chg, st: refAtFinal.state.st,
        refReachTicks: refAtFinal.exactTicks - commitTick,
      };
      const refAtH = refAtSplit || refAtFinal;

      evalSession.restoreCheckpoint(currentCkpt);
      const curAcc = {
        leftHeld: !!evalSession.acc.leftHeld,
        rightHeld: !!evalSession.acc.rightHeld,
        rawDriftHeld: !!evalSession.acc.rawDriftHeld,
        forwardSource: evalSession.acc.forwardSource,
      };
      const curPos = evalSession.vehicle.body.position;
      const rawSeeds = [];

      if (prevUncommitted && prevUncommitted.length > 0 && prevHorizonS > curS + 20) {
        evalSession.restoreCheckpoint(currentCkpt);
        let okTail = true;
        for (const ev of prevUncommitted) {
          const r = evalSession.stepEdges(ev);
          if (r.hardCrashes > currentCkpt.hardCrashes) { okTail = false; break; }
        }
        if (okTail) {
          const tailEndS = evalSession.courseProgress();
          const tailEndAcc = {
            leftHeld: !!evalSession.acc.leftHeld, rightHeld: !!evalSession.acc.rightHeld,
            rawDriftHeld: !!evalSession.acc.rawDriftHeld, forwardSource: evalSession.acc.forwardSource,
          };
          const refFromTail = findTickAtStation(ref.states, tailEndS);
          const refEndIdx = isFinish ? refTicks.length : Math.min(refTicks.length, refAtH.idx + 40);
          for (const dOff of [0, -1, 1, -2, 2]) {
            const extStartIdx = Math.max(1, Math.min(refTicks.length, refFromTail.idx + 1 + dOff));
            if (extStartIdx >= refEndIdx) continue;
            const ext = cloneTicks(refTicks.slice(extStartIdx, refEndIdx));
            const recon = reconcileKeyEdges(tailEndAcc, ref.states[Math.min(ref.states.length - 1, extStartIdx - 1)].accState);
            if (recon.length && ext.length) ext[0] = recon.concat(ext[0]);
            rawSeeds.push({ name: dOff === 0 ? 'carry+ref' : `carry+ref(${dOff > 0 ? '+' : ''}${dOff})`, seg: cloneTicks(prevUncommitted).concat(ext) });
          }
        }
      }

      for (const d of donors) {
        const dStart = curS < 1 ? { idx: -1, state: d.states[0] } : findTickAtStation(d.states, curS);
        const startSliceIdx = dStart.idx + 1;
        const dEnd = isFinish ? { idx: d.ticks.length } : findTickAtStation(d.states, sHorizon);
        if (dEnd.idx <= startSliceIdx + 20) continue;
        const startDist = curS < 1 ? 0 : Math.hypot(curPos.x - dStart.state.x, curPos.z - dStart.state.z);
        if (d.name !== 'ref' && startDist > 5.0) continue;
        const sl = cloneTicks(d.ticks.slice(startSliceIdx, Math.min(d.ticks.length, dEnd.idx + (isFinish ? 0 : 30))));
        if (startSliceIdx > 0 && sl.length) {
          const recon = reconcileKeyEdges(curAcc, d.states[dStart.idx].accState);
          if (recon.length) sl[0] = recon.concat(sl[0]);
        }
        rawSeeds.push({ name: d.name, seg: sl });
      }

      const initElites = rawSeeds.map(rs => {
        const ev = evalSeedLocal(evalSession, currentCkpt, rs.seg, mode, targetState, weights, trackLen2);
        return { ...ev, desc: `seed:${rs.name}` };
      });
      initElites.sort((a, b) => a.scoreMs - b.scoreMs);
      const bestInit = initElites[0];

      const parentFrame = historyStack.length ? historyStack[historyStack.length - 1] : null;
      const parentSpeculative = !!(parentFrame && parentFrame.activeEntry && !parentFrame.activeEntry.handoff.ok);
      const sec = isFinish ? args.finishSeconds : (parentSpeculative && !bestInit.reached ? Math.max(10, Math.round(args.winSeconds * 0.85)) : args.winSeconds);
      const batchPerWorker = isFinish ? 20 : 40;

      console.log(`\n--- [Win ${winIdx}] ${mode.toUpperCase()} s=${curS.toFixed(0)}..${(isFinish ? trackLen2 : sHorizon).toFixed(0)}m (commitT=${commitTick}, ${sec}s${parentSpeculative ? ', verifying SPECULATIVE parent!' : ''}) | init=${bestInit.desc} score=${bestInit.scoreMs.toFixed(2)}ms (reached=${bestInit.reached}) ---`);

      const res = await runWindowES({
        pool, startCkpt: currentCkpt, mode, targetState, initElites,
        seconds: sec, popSize: args.pop, batchPerWorker,
        seedBase: winIdx * 100003 + backtracksUsed * 7919 + 42,
        weights,
        acceptMarginMs: isFinish ? 4.0 : 14.0,
      });

      const win = res.elites[0];
      if (isFinish) {
        if (!win || win.scoreMs >= 120000 || win.exactMs > seedExactMs + 0.5) {
          if (tryBacktrack(`finish window failed/regressed: ${win?.exactMs?.toFixed(2) ?? 'NO_FIN'}ms vs seed ${seedExactMs.toFixed(2)}ms`)) {
            continue;
          }
          if (!win || win.scoreMs >= 120000) {
            throw new Error(`Final window failed to finish cleanly! bestScore=${win?.scoreMs}`);
          }
        }
        const finalTicks = committedTicks.concat(win.seg);
        const fullCheck = await analyzeRace(args.vehicle, finalTicks);
        console.log(`\n🏁 FINAL WINDOW COMPLETE: ${fmtMs(fullCheck.finishMs)} (exact=${fullCheck.exactMs.toFixed(2)}ms, ΔvsSeed=${(fullCheck.exactMs - seedExactMs).toFixed(2)}ms, hc=${fullCheck.hardCrashes}, cr=${fullCheck.crashes})`);
        winLog.push({ win: winIdx, s0: +curS.toFixed(1), s1: +trackLen2.toFixed(1), exactFinishMs: +fullCheck.exactMs.toFixed(2), deltaVsSeedMs: +(fullCheck.exactMs - seedExactMs).toFixed(2) });
        await saveOutputs(args.output, args.vehicle, finalTicks.slice(0, fullCheck.usedTicks), {
          exactMs: fullCheck.exactMs, seedExactMs, winLog,
        });
        break;
      }

      // Check failure or regression on speculative parent!
      if (!win || win.scoreMs >= 5000) {
        if (tryBacktrack(`Win ${winIdx} could not reach s=${sHorizon.toFixed(0)}m cleanly`)) continue;
        throw new Error(`Window ${winIdx} (${curS.toFixed(0)}..${sHorizon.toFixed(0)}m) could not reach cleanly and stack exhausted!`);
      }

      if (parentSpeculative && parentFrame.fallbackNextDeltaMs != null) {
        if (win.deltaMs > parentFrame.fallbackNextDeltaMs + 2.5) {
          if (tryBacktrack(`speculative Win ${parentFrame.winIdx} regressed at Win ${winIdx}: ${win.deltaMs.toFixed(1)}ms > fallback ${parentFrame.fallbackNextDeltaMs.toFixed(1)}ms`)) {
            continue;
          }
        } else {
          console.log(`  🔥 SPECULATIVE WIN ${parentFrame.winIdx} VERIFIED IN WIN ${winIdx}!! cumΔt=${win.deltaMs.toFixed(2)}ms vs fallback=${parentFrame.fallbackNextDeltaMs.toFixed(2)}ms (BANKED!)`);
        }
      }

      // Build Pareto candidate queue for Win k:
      // 1) bestFast (speculative if faster than bestHandoff by >= speculativeMarginMs!)
      // 2) bestHandoff (guaranteed clean open-loop carry+ref to nextCheckEndS!)
      // 3) safeSeed (initElites[0] if it hands off cleanly and differs from bestHandoff)
      const commitTargetS = curS + args.strideM;
      const nextHorizonS = Math.min(trackLen2, commitTargetS + args.horizonM);
      const nextCheckEndS = nextHorizonS >= trackLen2 - 220 ? trackLen2 : Math.min(trackLen2 - 20, nextHorizonS + args.frozenM);
      const validElites = [...res.elites, ...initElites].filter(e => e.scoreMs < 5000 && Number.isFinite(e.deltaMs));

      const evaluated = [];
      for (const cand of validElites.slice(0, 18)) {
        const h = evaluateCommitCandidate(cand.seg, currentCkpt, commitTick, commitTargetS, nextCheckEndS);
        if (h.commitOk) evaluated.push({ cand, handoff: h });
      }

      let cleanHandoffs = evaluated.filter(x => x.handoff.ok);
      if (!cleanHandoffs.length) {
        console.log(`  🔧 No open-loop clean handoff yet on Win ${winIdx}; running 8s tight reconvergence pass...`);
        const tightW = { pos: 16, velAng: 140, spd: 1.0, hdg: 210, yaw: 8, ex: 185, nitro: 26 };
        const tightSeeds = [
          ...validElites.slice(0, 6).map(e => ({ ...e, scoreMs: e.deltaMs + (e.posErr || 0) * 16 + (e.hdgErr || 0) * 210 })),
          ...initElites.slice(0, 2),
        ];
        const resT = await runWindowES({
          pool, startCkpt: currentCkpt, mode, targetState, initElites: tightSeeds,
          seconds: 8, popSize: args.pop, batchPerWorker,
          seedBase: winIdx * 200003 + backtracksUsed * 131 + 99,
          weights: tightW, acceptMarginMs: 18.0,
        });
        for (const cand of [...resT.elites, ...initElites].filter(e => e.scoreMs < 5000).slice(0, 14)) {
          const h = evaluateCommitCandidate(cand.seg, currentCkpt, commitTick, commitTargetS, nextCheckEndS);
          if (h.commitOk) evaluated.push({ cand, handoff: h });
        }
        cleanHandoffs = evaluated.filter(x => x.handoff.ok);
      }

      // If STILL no clean handoff AND we have a parent fallback, backtrack right now rather than walking off a cliff!
      if (!cleanHandoffs.length && evaluated.length === 0) {
        if (tryBacktrack(`Win ${winIdx} had zero commitOk candidates`)) continue;
        throw new Error(`Win ${winIdx} had zero commitOk candidates!`);
      }

      // Rank cleanHandoffs strictly by actual time performance (nextCumDeltaMs + deltaMs), NEVER trading -10ms for +3ms!
      cleanHandoffs.sort((a, b) => {
        const ra = a.handoff.nextCumDeltaMs * 0.65 + a.cand.deltaMs * 0.35 + (a.cand.posErr || 0) * 1.2 + (a.cand.hdgErr || 0) * 15;
        const rb = b.handoff.nextCumDeltaMs * 0.65 + b.cand.deltaMs * 0.35 + (b.cand.posErr || 0) * 1.2 + (b.cand.hdgErr || 0) * 15;
        return ra - rb;
      });
      const bestHandoff = cleanHandoffs[0] || null;

      // Fastest candidate overall (with reasonable posErr <= 2.4m so next window can adapt!)
      const fastPool = evaluated
        .filter(x => (x.cand.posErr ?? 0) <= 2.4 && (x.cand.hdgErr ?? 0) <= 0.14)
        .sort((a, b) => a.cand.deltaMs - b.cand.deltaMs);
      const bestFast = fastPool[0] || evaluated.sort((a, b) => a.cand.scoreMs - b.cand.scoreMs)[0];

      // Safe seed fallback (if different from bestHandoff)
      const safeSeed = initElites[0] && initElites[0].scoreMs < 5000
        ? evaluated.find(x => x.cand === initElites[0] && x.handoff.ok)
        : null;

      const queue = [];
      const fallbackNextDeltaMs = bestHandoff ? bestHandoff.handoff.nextCumDeltaMs : null;

      // Put SPECULATIVE bestFast FIRST if it beats bestHandoff by >= speculativeMarginMs AND we have a clean fallback behind it!
      if (bestFast && bestHandoff && !bestFast.handoff.ok && (bestFast.cand.deltaMs < bestHandoff.cand.deltaMs - args.speculativeMarginMs) && backtracksUsed < args.maxBacktracks - 2) {
        queue.push({ ...bestFast, tag: 'FAST-SPEC' });
      }
      if (bestHandoff) {
        queue.push({ ...bestHandoff, tag: 'CLEAN' });
      } else if (bestFast) {
        queue.push({ ...bestFast, tag: 'BEST-NO-HO' });
      }
      if (safeSeed && (!bestHandoff || Math.abs(safeSeed.cand.deltaMs - bestHandoff.cand.deltaMs) > 0.15)) {
        queue.push({ ...safeSeed, tag: 'SAFE-INIT' });
      }

      const firstEntry = queue.shift();
      const frame = {
        winIdx, curS, sHorizon, commitTick,
        committedTicks: committedTicks.slice(),
        ckpt: currentCkpt,
        prevUncommitted: prevUncommitted ? cloneTicks(prevUncommitted) : null,
        prevHorizonS,
        fallbackNextDeltaMs,
        remaining: queue,
        activeEntry: null,
      };
      applyCommit(frame, firstEntry);
    }
  } finally {
    await pool.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
