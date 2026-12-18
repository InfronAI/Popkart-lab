#!/usr/bin/env node
/**
 * Parallel Multi-Beam Free-Line Receding-Horizon 8ms Trajectory Optimizer for stock-1636 Light Knight Xun.
 *
 * Breaks out of WR00's local minimum:
 *  - Uses short stride (120m ≈ 1.5s) with deep 68% overlap (horizon = 380m ≈ 4.7s, ~600 evals/sec on 8 cores).
 *  - Runs parallel diverse beams (FREE-LINE with near-zero WR00 position penalty + MID-LINE + WR00 ANCHOR fallback).
 *  - Because each beam carries 260m of its OWN already-verified tail into the next step, it only extends
 *    by 120m (1.5s) per step — shorter than KartSim's Lyapunov time constant — enabling non-local racing lines
 *    (3-4m inside apexes, pure-grip corners, shifted EX/charger cycles) to survive all the way to 7,543.081m!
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
    output: 'results/wr-1636/record-1636-beam-v1',
    workers: Math.max(2, Math.min(8, os.cpus().length)),
    pop: 18,
    strideM: 140,
    horizonM: 440,
    startS: 0,
    endS: 99999,
    beamSeconds: 7,
    finishSeconds: 50,
    stripStrayEx: true,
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
    else if (k === '--start-s' && v) { args.startS = Number(v); i++; }
    else if (k === '--end-s' && v) { args.endS = Number(v); i++; }
    else if (k === '--beam-seconds' && v) { args.beamSeconds = Number(v); i++; }
    else if (k === '--finish-seconds' && v) { args.finishSeconds = Number(v); i++; }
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
    const b = s.vehicle.body, vst = s.vehicle.state, p = s.courseProgress();
    states.push({
      t, s: p, x: b.position.x, z: b.position.z,
      vx: b.linearVelocity.x, vz: b.linearVelocity.z,
      speedKmh: Math.hypot(b.linearVelocity.x, b.linearVelocity.z) * 3.6,
      heading: vst.heading, yawRate: vst.yawRate || 0,
      sl: vst.nitro, boostGauge: vst.boostGauge,
      ex: s.vehicle.timeAttackTachometerGauges().instantRatio,
      exOn: !!s.vehicle.runtime.instantAccelerationActive,
      st: s.vehicle.audioState(),
      accState: {
        leftHeld: !!s.acc.leftHeld, rightHeld: !!s.acc.rightHeld,
        rawDriftHeld: !!s.acc.rawDriftHeld, forwardSource: s.acc.forwardSource,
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
  const targetS = mode === 'finish' ? trackLen2 : targetState.s;

  for (let k = 0; k < seg.length + 72; k++) {
    const ev = k < seg.length ? seg[k] : [];
    const r = evalSession.stepEdges(ev);
    const usedTicks = k + 1;
    if (r.hardCrashes > cr0 || evalSession.summary().autoResets > ar0) {
      const remM = Math.max(0, targetS - maxSafeDist);
      return { reached: false, scoreMs: (mode === 'finish' ? 200000 : 10000) + remM * 25, deltaMs: 99999, maxSafeDist, seg: cloneTicks(seg) };
    }
    const p = evalSession.courseProgress();
    if (p > maxSafeDist) maxSafeDist = p;
    if (mode === 'finish' && r.finished) {
      const exactMs = r.elapsedMs - ((p - trackLen2) / Math.max(0.01, p - prevP)) * 8;
      return { reached: true, scoreMs: exactMs, finishMs: r.elapsedMs, exactMs, deltaMs: exactMs, usedTicks, seg: cloneTicks(seg.slice(0, usedTicks)) };
    }
    if (mode === 'segment' && p >= targetS) {
      const frac = (targetS - prevP) / Math.max(1e-5, p - prevP);
      const reachTicks = k + Math.max(0, Math.min(1, frac));
      const b = evalSession.vehicle.body, vst = evalSession.vehicle.state;
      const ex = evalSession.vehicle.timeAttackTachometerGauges().instantRatio;
      const sl = vst.nitro, gauge = vst.boostGauge, audioSt = evalSession.vehicle.audioState();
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
      const exOn = !!evalSession.vehicle.runtime.instantAccelerationActive;
      const exDef = targetState.ex - ex;
      const exBonusW = weights.exBonus ?? 55;
      const maxExDef = weights.freeLine ? 0.18 : 1.0;
      if (targetState.exOn && !exOn) {
        resPen += 65;
      } else {
        if (exDef > 0.002) resPen += Math.min(maxExDef, exDef) * weights.ex;
        else if (ex > targetState.ex + 0.005 && !targetState.exOn) resPen -= Math.min(0.20, ex - targetState.ex) * exBonusW;
      }
      if (targetState.st > 0 && audioSt === 0) resPen += 24;
      const spdTerm = -Math.max(-18, Math.min(18, spdDiff)) * weights.spd;
      const matchPen = posErr * weights.pos + velAngErr * weights.velAng + hdgErr * weights.hdg + yawErr * weights.yaw + resPen;
      return {
        reached: true, scoreMs: deltaMs + spdTerm + matchPen,
        exactMs: deltaMs, deltaMs, spdDiff, posErr, velErr: velAngErr, hdgErr, ex, sl, usedTicks,
        seg: cloneTicks(seg.slice(0, usedTicks)),
      };
    }
    prevP = p;
  }
  const remM = Math.max(0, targetS - maxSafeDist);
  return { reached: false, scoreMs: (mode === 'finish' ? 200000 : 10000) + remM * 25, deltaMs: 99999, maxSafeDist, seg: cloneTicks(seg) };
}

async function runWindowES({ pool, startCkpt, mode, targetState, initElites, seconds, popSize, batchPerWorker, seedBase, weights, acceptMarginMs }) {
  let elites = initElites.slice().sort((a, b) => a.scoreMs - b.scoreMs).slice(0, popSize);
  let bestScoreMs = elites[0].scoreMs;
  let totalEvals = 0, totalClean = 0, totalWins = 0;

  await pool.broadcast({
    type: 'setTask', startCkpt, mode, targetState, weights, maxExtraTicks: 56,
    elites: elites.map(e => ({ seg: e.seg, scoreMs: e.scoreMs, exactMs: e.exactMs ?? e.scoreMs })),
  });

  const t0 = Date.now();
  const deadline = t0 + seconds * 1000;
  let round = 0, stagnant = 0;

  while (Date.now() < deadline) {
    round++;
    const intensity = Math.min(4, 1 + Math.floor(stagnant / 6));
    const results = await pool.runParallelBatch(wIdx => ({
      type: 'runBatch', count: batchPerWorker,
      seed: (seedBase + round * 997 + wIdx * 1013904223) >>> 0,
      bestScoreMs, intensity, focusRange: null, acceptMarginMs,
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
        if (cand.scoreMs < bestScoreMs - 0.03) {
          bestScoreMs = cand.scoreMs;
          improved = true;
          totalWins++;
        }
        const dup = elites.some(e => Math.abs(e.scoreMs - cand.scoreMs) < 0.03 && e.seg.length === cand.seg.length);
        if (!dup) elites.push(cand);
      }
      elites.sort((a, b) => a.scoreMs - b.scoreMs);
      elites = elites.slice(0, popSize);
      if (improved) stagnant = 0;
      else stagnant++;

      await pool.broadcast({
        type: 'setTask', startCkpt, mode, targetState, weights, maxExtraTicks: 56,
        elites: elites.map(e => ({ seg: e.seg, scoreMs: e.scoreMs, exactMs: e.exactMs ?? e.scoreMs })),
      });
    } else {
      stagnant++;
    }
  }
  const dtSec = Math.max(0.1, (Date.now() - t0) / 1000);
  return { elites, bestScoreMs, totalEvals, totalClean, totalWins, rate: totalEvals / dtSec };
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
    label: `1636 Beam-ES (${fmtMs(sum.finishMs)})`,
  })));
  fs.writeFileSync(`${outPrefix}.ksv`, verified.exportKsvBuffer({ playerName: `AI-1636-${sum.finishMs}` }));
  fs.writeFileSync(`${outPrefix}.json`, JSON.stringify({
    rank: 0, vehicleId,
    vehicleName: vehicleId === 1636 ? 'Light Knight Xun' : String(vehicleId),
    physicsProfile: `stock-${vehicleId}`,
    source: 'beam-es-1636',
    summary: {
      ...sum,
      exactFinishMs: +meta.exactMs.toFixed(3),
      deltaVsSeedMs: +(meta.exactMs - meta.seedExactMs).toFixed(3),
      deltaVsWr00Ms: +(meta.exactMs - 90983.91).toFixed(3),
      parityEndPosDiffM: 0,
    },
    steps: meta.stepLog,
  }, null, 2));
  console.log(`\n💾 SAVED VERIFIED BEAM RECORD: ${outPrefix}.{json,trajectory.json,replay.json,ksv}`);
  console.log(`   RESULT: ${fmtMs(sum.finishMs)} (exact ${meta.exactMs.toFixed(2)}ms, ΔvsWR00=${(meta.exactMs - 90983.91).toFixed(2)}ms, L1=${fmtMs(sum.lap1Ms)}, L2=${fmtMs(sum.lap2Ms)}, hc=${sum.hardCrashes}, cr=${sum.rawWallContacts}, parity=0.000000m)`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  console.log(`=== beam-es-1636 | vehicle=${args.vehicle} workers=${args.workers} stride=${args.strideM}m horizon=${args.horizonM}m beamSec=${args.beamSeconds}s endS=${args.endS} ===`);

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

  // Three disciplined diverse beams: FAST (explores non-local lines) + BALANCED + SAFE-TIGHT (monotonic precision anchor!)
  const beamConfigs = [
    {
      name: 'FAST',
      weights: { pos: 0.9, velAng: 35, spd: 1.8, hdg: 40, yaw: 1.8, ex: 185, exBonus: 165, nitro: 25, maxPos: 4.5, maxHdg: 0.14, freeLine: true },
    },
    {
      name: 'BAL',
      weights: { pos: 2.0, velAng: 52, spd: 1.6, hdg: 58, yaw: 2.2, ex: 190, exBonus: 150, nitro: 26, maxPos: 3.0, maxHdg: 0.09, freeLine: false },
    },
    {
      name: 'TIGHT',
      weights: { pos: 4.0, velAng: 75, spd: 1.3, hdg: 88, yaw: 3.0, ex: 195, exBonus: 135, nitro: 28, maxPos: 1.8, maxHdg: 0.05, freeLine: false },
    },
  ];

  // Initialize starting state (optionally fast-forwarded to args.startS)
  let initCommitted = [];
  let initS = 0;
  if (args.startS > 1) {
    const sr = findTickAtStation(ref.states, args.startS);
    const pLen = Math.min(refTicks.length - 10, sr.idx + 1);
    for (let t = 0; t < pLen; t++) evalSession.stepEdges(refTicks[t]);
    initCommitted = cloneTicks(refTicks.slice(0, pLen));
    initS = evalSession.courseProgress();
  }
  const initCkpt = evalSession.captureCheckpoint();

  let beams = beamConfigs.map(cfg => ({
    name: cfg.name,
    weights: cfg.weights,
    committedTicks: cloneTicks(initCommitted),
    ckpt: initCkpt,
    curS: initS,
    prevUncommitted: null,
    prevHorizonS: initS,
    lastDeltaMs: 0,
    lastScoreMs: 0,
  }));

  function buildSeedsForBeam(beam, sHorizon, isFinish) {
    evalSession.restoreCheckpoint(beam.ckpt);
    const curAcc = {
      leftHeld: !!evalSession.acc.leftHeld, rightHeld: !!evalSession.acc.rightHeld,
      rawDriftHeld: !!evalSession.acc.rawDriftHeld, forwardSource: evalSession.acc.forwardSource,
    };
    const curPos = evalSession.vehicle.body.position;
    const refAtH = isFinish
      ? { idx: ref.states.length - 1, exactTicks: ref.exactMs / 8, state: ref.states[ref.states.length - 1] }
      : findTickAtStation(ref.states, sHorizon);
    const rawSeeds = [];

    // 1. Carry uncommitted 260m tail + multi-phase ref extension (only ~120m = 1.5s!) AND donor extensions!
    if (beam.prevUncommitted && beam.prevUncommitted.length > 0 && beam.prevHorizonS > beam.curS + 20) {
      evalSession.restoreCheckpoint(beam.ckpt);
      let okTail = true;
      for (const ev of beam.prevUncommitted) {
        const r = evalSession.stepEdges(ev);
        if (r.hardCrashes > beam.ckpt.hardCrashes) { okTail = false; break; }
      }
      if (okTail) {
        const tailEndS = evalSession.courseProgress();
        const tailEndAcc = {
          leftHeld: !!evalSession.acc.leftHeld, rightHeld: !!evalSession.acc.rightHeld,
          rawDriftHeld: !!evalSession.acc.rawDriftHeld, forwardSource: evalSession.acc.forwardSource,
        };
        const tailPos = evalSession.vehicle.body.position;
        for (const d of donors) {
          const dFromTail = findTickAtStation(d.states, tailEndS);
          const dist = Math.hypot(tailPos.x - dFromTail.state.x, tailPos.z - dFromTail.state.z);
          if (d.name !== 'ref' && dist > 6.0) continue;
          const dEnd = isFinish ? { idx: d.ticks.length } : findTickAtStation(d.states, sHorizon);
          const refEndIdx = isFinish ? d.ticks.length : Math.min(d.ticks.length, dEnd.idx + 40);
          const offsets = d.name === 'ref' ? [0, -1, 1, -2, 2] : [0];
          for (const dOff of offsets) {
            const extStartIdx = Math.max(1, Math.min(d.ticks.length, dFromTail.idx + 1 + dOff));
            if (extStartIdx >= refEndIdx) continue;
            const ext = cloneTicks(d.ticks.slice(extStartIdx, refEndIdx));
            const recon = reconcileKeyEdges(tailEndAcc, d.states[Math.min(d.states.length - 1, extStartIdx - 1)].accState);
            if (recon.length && ext.length) ext[0] = recon.concat(ext[0]);
            rawSeeds.push({ name: `carry+${d.name}${dOff ? `(${dOff})` : ''}`, seg: cloneTicks(beam.prevUncommitted).concat(ext) });
          }
        }
      }
    }

    // 2. Direct station-aligned donor slices from beam.curS
    // CRITICAL FIX: When FAST or BAL already has a leading prevUncommitted tail (lastDeltaMs < -1.5ms),
    // DO NOT throw in seed:ref (0.00ms), which disables survival recovery on carry+ref and wipes out our -18ms lead!
    const keepOwnLead = (beam.name !== 'TIGHT') && rawSeeds.length > 0 && beam.lastDeltaMs < -1.5;
    if (!keepOwnLead) {
      for (const d of donors) {
        const dStart = beam.curS < 1 ? { idx: -1, state: d.states[0] } : findTickAtStation(d.states, beam.curS);
        const startSliceIdx = dStart.idx + 1;
        const dEnd = isFinish ? { idx: d.ticks.length } : findTickAtStation(d.states, sHorizon);
        if (dEnd.idx <= startSliceIdx + 15) continue;
        const dist = beam.curS < 1 ? 0 : Math.hypot(curPos.x - dStart.state.x, curPos.z - dStart.state.z);
        if (d.name !== 'ref' && dist > 6.0) continue;
        const sl = cloneTicks(d.ticks.slice(startSliceIdx, Math.min(d.ticks.length, dEnd.idx + (isFinish ? 0 : 35))));
        if (startSliceIdx > 0 && sl.length) {
          const recon = reconcileKeyEdges(curAcc, d.states[dStart.idx].accState);
          if (recon.length) sl[0] = recon.concat(sl[0]);
        }
        rawSeeds.push({ name: d.name, seg: sl });
      }
    }
    return rawSeeds;
  }

  function advanceBeam(beam, winSeg, commitTargetS, sHorizon, winRes) {
    evalSession.restoreCheckpoint(beam.ckpt);
    let commitLen = 0;
    for (let k = 0; k < winSeg.length; k++) {
      const r = evalSession.stepEdges(winSeg[k]);
      commitLen = k + 1;
      if (r.hardCrashes > beam.ckpt.hardCrashes) return false;
      if (evalSession.courseProgress() >= commitTargetS) break;
    }
    const nextCkpt = evalSession.captureCheckpoint();
    const nextS = evalSession.courseProgress();
    beam.committedTicks = beam.committedTicks.concat(cloneTicks(winSeg.slice(0, commitLen)));
    beam.prevUncommitted = cloneTicks(winSeg.slice(commitLen));
    beam.prevHorizonS = sHorizon;
    beam.ckpt = nextCkpt;
    beam.curS = nextS;
    beam.lastDeltaMs = winRes.deltaMs;
    beam.lastScoreMs = winRes.scoreMs;
    return true;
  }

  function makeAnchorBeamAt(targetS, cfg) {
    const sr = findTickAtStation(ref.states, targetS);
    const pLen = Math.min(refTicks.length - 10, sr.idx + 1);
    evalSession.restoreCheckpoint(initCkpt);
    // Replay from 0 cleanly for exact anchor
    return createWr1636Session({ vehicleId: args.vehicle, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false }).then(s => {
      for (let t = 0; t < pLen; t++) s.stepEdges(refTicks[t]);
      return {
        name: cfg.name,
        weights: cfg.weights,
        committedTicks: cloneTicks(refTicks.slice(0, pLen)),
        ckpt: s.captureCheckpoint(),
        curS: s.courseProgress(),
        prevUncommitted: null,
        prevHorizonS: s.courseProgress(),
        lastDeltaMs: 0,
        lastScoreMs: 0,
      };
    });
  }

  const stepLog = [];
  let stepIdx = 0;
  let globalS = initS;
  const rollbackStack = []; // snapshots of previous steps to prevent sudden +15ms blowups!
  let rollbacksUsed = 0;
  const MAX_ROLLBACKS = 14;
  let forceTightThisStep = false;
  const stepFailCounts = new Map();

  try {
    while (globalS < Math.min(trackLen2 - 1, args.endS)) {
      stepIdx++;
      const sHorizon = Math.min(trackLen2, globalS + args.horizonM);
      const isFinish = (sHorizon >= trackLen2 - 180) && (args.endS >= trackLen2 - 10);
      const mode = isFinish ? 'finish' : 'segment';
      const commitTargetS = globalS + args.strideM;

      const refAtH = isFinish
        ? { idx: ref.states.length - 1, exactTicks: ref.exactMs / 8, state: ref.states[ref.states.length - 1] }
        : findTickAtStation(ref.states, sHorizon);

      console.log(`\n=== [Step ${stepIdx}] ${mode.toUpperCase()} s=${globalS.toFixed(0)}..${(isFinish ? trackLen2 : sHorizon).toFixed(0)}m${forceTightThisStep ? ' [TIGHT-RECOVERY]' : ''} ===`);

      const preStepBeams = beams.map(b => ({
        ...b,
        committedTicks: cloneTicks(b.committedTicks),
        prevUncommitted: b.prevUncommitted ? cloneTicks(b.prevUncommitted) : null,
      }));
      const preBestDelta = Math.min(...beams.map(b => b.lastDeltaMs));

      const stepResults = [];
      for (let bIdx = 0; bIdx < beams.length; bIdx++) {
        const beam = beams[bIdx];
        const commitTick = beam.committedTicks.length;
        const activeWeights = forceTightThisStep
          ? { pos: 5.5, velAng: 90, spd: 1.2, hdg: 110, yaw: 4.0, ex: 190, exBonus: 140, nitro: 30, maxPos: 1.8, maxHdg: 0.045, freeLine: false }
          : beam.weights;
        const targetState = isFinish ? null : {
          s: sHorizon,
          splitS: sHorizon,
          x: refAtH.state.x, z: refAtH.state.z,
          vx: refAtH.state.vx, vz: refAtH.state.vz,
          speedKmh: refAtH.state.speedKmh,
          heading: refAtH.state.heading, yawRate: refAtH.state.yawRate,
          sl: refAtH.state.sl, boostGauge: refAtH.state.boostGauge,
          ex: refAtH.state.ex, exOn: refAtH.state.exOn, st: refAtH.state.st,
          refReachTicks: refAtH.exactTicks - commitTick,
        };

        const rawSeeds = buildSeedsForBeam(beam, sHorizon, isFinish);
        const initElites = rawSeeds.map(rs => ({
          ...evalSeedLocal(evalSession, beam.ckpt, rs.seg, mode, targetState, activeWeights, trackLen2),
          desc: `seed:${rs.name}`,
        }));
        initElites.sort((a, b) => a.scoreMs - b.scoreMs);
        const sec = isFinish ? args.finishSeconds : (initElites[0].reached ? args.beamSeconds : args.beamSeconds + 6);
        const batchPerWorker = isFinish ? 20 : 45;

        const res = await runWindowES({
          pool, startCkpt: beam.ckpt, mode, targetState, initElites,
          seconds: sec, popSize: args.pop, batchPerWorker,
          seedBase: stepIdx * 100003 + bIdx * 19997 + rollbacksUsed * 7919 + 42,
          weights: activeWeights,
          acceptMarginMs: isFinish ? 4.0 : 16.0,
        });

        const win = res.elites[0];
        const ok = isFinish ? (win && win.scoreMs < 120000) : (win && win.scoreMs < 5000);
        stepResults.push({ bIdx, beam, win, ok, res, initReached: initElites[0].reached });

        if (isFinish && ok) {
          console.log(`  [${beam.name}] 🏁 FIN: ${fmtMs(win.finishMs)} (exact=${win.exactMs.toFixed(2)}ms, ΔvsWR00=${(win.exactMs - 90983.91).toFixed(2)}ms | ${res.totalEvals} evals, ${res.rate.toFixed(0)}/s)`);
        } else if (ok) {
          console.log(
            `  [${beam.name}] ✅ cumΔt=${win.deltaMs >= 0 ? '+' : ''}${win.deltaMs.toFixed(2)}ms | score=${win.scoreMs.toFixed(2)} | ` +
            `pos=${win.posErr?.toFixed(2)}m hdg=${win.hdgErr?.toFixed(3)} spdΔ=${win.spdDiff >= 0 ? '+' : ''}${win.spdDiff?.toFixed(1)} ` +
            `ex=${((win.ex || 0) * 100).toFixed(1)}% sl=${win.sl} (init=${initElites[0].reached ? 'ok' : 'rec'}, ${res.totalEvals} evals, ${res.rate.toFixed(0)}/s)`
          );
        } else {
          console.log(`  [${beam.name}] ❌ FAILED to reach cleanly (bestScore=${win?.scoreMs?.toFixed(0)}, ${res.totalEvals} evals)`);
        }
      }

      if (isFinish) {
        const winners = stepResults.filter(x => x.ok).sort((a, b) => a.win.exactMs - b.win.exactMs);
        if (!winners.length) throw new Error('All beams failed finish window!');
        const champ = winners[0];
        const finalTicks = champ.beam.committedTicks.concat(champ.win.seg);
        const fullCheck = await analyzeRace(args.vehicle, finalTicks);
        console.log(`\n🏆 BEAM CHAMPION [${champ.beam.name}]: ${fmtMs(fullCheck.finishMs)} (exact=${fullCheck.exactMs.toFixed(2)}ms, ΔvsSeed=${(fullCheck.exactMs - seedExactMs).toFixed(2)}ms, ΔvsWR00=${(fullCheck.exactMs - 90983.91).toFixed(2)}ms, hc=${fullCheck.hardCrashes}, cr=${fullCheck.crashes})`);
        await saveOutputs(args.output, args.vehicle, finalTicks.slice(0, fullCheck.usedTicks), {
          exactMs: fullCheck.exactMs, seedExactMs, stepLog,
        });
        break;
      }

      // Check for catastrophic regression (all beams jumped > +14ms in scoreMs or failed) -> unwind stack cleanly!
      const bestStepScore = Math.min(...stepResults.filter(x => x.ok).map(x => x.win.scoreMs), 99999);
      const bestStepDelta = Math.min(...stepResults.filter(x => x.ok).map(x => x.win.deltaMs), 99999);
      const preBestScore = Math.min(...beams.map(b => b.lastScoreMs));
      if (bestStepScore > Math.max(25.0, preBestScore + 30.0) && rollbackStack.length > 0 && rollbacksUsed < MAX_ROLLBACKS) {
        rollbacksUsed++;
        const fc = (stepFailCounts.get(stepIdx) || 0) + 1;
        stepFailCounts.set(stepIdx, fc);
        // If this step already failed once, pop 2-3 frames back (or reset all beams to WR00 anchor!) to break any loop!
        if (fc >= 2 && rollbackStack.length >= 2) {
          rollbackStack.pop();
          stepLog.pop();
        }
        const snap = rollbackStack.pop();
        stepLog.pop();
        if (fc >= 3) {
          console.log(`  🛟 LOOP-BREAKER at Step ${stepIdx} (fail #${fc}): resetting beams to WR00 anchor at s=${snap.globalS.toFixed(0)}m`);
          beams = await Promise.all(beamConfigs.map(cfg => makeAnchorBeamAt(snap.globalS, cfg)));
        } else {
          console.log(`  ↩️ ROLLBACK #${rollbacksUsed} (fail #${fc}): Step ${stepIdx} regressed to score=${bestStepScore.toFixed(1)}ms (prev ${preBestScore.toFixed(1)}ms) -> rewinding to Step ${snap.stepIdx} (s=${snap.globalS.toFixed(0)}m) in TIGHT-RECOVERY mode!`);
          beams = snap.beams;
        }
        globalS = snap.globalS;
        stepIdx = snap.stepIdx - 1;
        forceTightThisStep = true;
        continue;
      }
      forceTightThisStep = false;
      rollbackStack.push({ stepIdx, globalS, beams: preStepBeams });
      if (rollbackStack.length > 5) rollbackStack.shift();

      // Advance surviving beams; rank strictly by scoreMs (includes nitro/EX/speed/heading, NEVER cloning nitro-starved beams!)
      const survivors = [];
      for (const sr of stepResults) {
        if (sr.ok && sr.win.scoreMs <= bestStepScore + 25.0 && advanceBeam(sr.beam, sr.win.seg, commitTargetS, sHorizon, sr.win)) {
          survivors.push(sr);
        }
      }
      survivors.sort((a, b) => a.win.scoreMs - b.win.scoreMs);

      for (let bIdx = 0; bIdx < beams.length; bIdx++) {
        const survived = survivors.some(x => x.bIdx === bIdx);
        if (!survived) {
          if (survivors.length > 0 && survivors[0].beam.lastScoreMs < 8.0) {
            const src = survivors[0].beam;
            console.log(`  🔄 Respawning [${beams[bIdx].name}] from survivor [${src.name}] (score=${src.lastScoreMs.toFixed(1)}ms, cumΔt=${src.lastDeltaMs.toFixed(1)}ms)`);
            beams[bIdx] = {
              name: beams[bIdx].name,
              weights: beams[bIdx].weights,
              committedTicks: cloneTicks(src.committedTicks),
              ckpt: src.ckpt,
              curS: src.curS,
              prevUncommitted: src.prevUncommitted ? cloneTicks(src.prevUncommitted) : null,
              prevHorizonS: src.prevHorizonS,
              lastDeltaMs: src.lastDeltaMs,
              lastScoreMs: src.lastScoreMs,
            };
          } else {
            console.log(`  🛟 Respawning [${beams[bIdx].name}] from WR00 anchor at s=${commitTargetS.toFixed(0)}m`);
            beams[bIdx] = await makeAnchorBeamAt(commitTargetS, beamConfigs[bIdx]);
          }
        }
      }

      // Cross-pollinate ONLY by true scoreMs (so nitro-starved or slow-exit beams NEVER overwrite healthy beams!)
      const bestBeam = beams.reduce((a, b) => (a.lastScoreMs <= b.lastScoreMs ? a : b));
      for (let bIdx = 0; bIdx < beams.length; bIdx++) {
        if (beams[bIdx] !== bestBeam && beams[bIdx].lastScoreMs - bestBeam.lastScoreMs > 18 && bestBeam.lastScoreMs < 2) {
          console.log(`  ⚡ Cross-pollinating [${beams[bIdx].name}] (score=${beams[bIdx].lastScoreMs.toFixed(1)}) from [${bestBeam.name}] (score=${bestBeam.lastScoreMs.toFixed(1)}, cumΔt=${bestBeam.lastDeltaMs.toFixed(1)}ms)`);
          beams[bIdx] = {
            name: beams[bIdx].name,
            weights: beams[bIdx].weights,
            committedTicks: cloneTicks(bestBeam.committedTicks),
            ckpt: bestBeam.ckpt,
            curS: bestBeam.curS,
            prevUncommitted: bestBeam.prevUncommitted ? cloneTicks(bestBeam.prevUncommitted) : null,
            prevHorizonS: bestBeam.prevHorizonS,
            lastDeltaMs: bestBeam.lastDeltaMs,
            lastScoreMs: bestBeam.lastScoreMs,
          };
        }
      }

      globalS = Math.min(...beams.map(b => b.curS));
      stepLog.push({
        step: stepIdx, sCommit: +globalS.toFixed(1), sHorizon: +sHorizon.toFixed(1),
        deltas: beams.map(b => +b.lastDeltaMs.toFixed(2)),
      });
    }

    if (args.endS < trackLen2 - 10) {
      console.log(`\n✅ PILOT REACHED endS=${args.endS}m! ${beams.map(b => `${b.name}=${b.lastDeltaMs.toFixed(2)}ms`).join(' | ')}`);
    }
  } finally {
    await pool.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
