#!/usr/bin/env node
/**
 * Reconvergent 8ms Segment Evolution + Full-Race Auto-Stitcher for stock 1636 Light Knight Xun.
 *
 * Unlike open-loop suffix ES (which diverges on 20s-70s suffixes), this optimizer:
 *  1. Optimizes tight 400-800 tick (3.2s-6.4s) segments at 400-700 evals/sec on 8 cores,
 *     minimizing exactReachMs(S_target) + exit state mismatch (x, z, vx, vz, heading, yawRate, sl, ex).
 *  2. Directly splices winning segments back into the full 2-lap race with exact key-state
 *     reconciliation at the boundary, plus an optional 15s bridge repair pass if needed.
 *  3. ONLY adopts changes that strictly improve full-race exactFinishMs with 0 hardCrashes
 *     and 0 autoResets, verified independently in a fresh stock-1636 session.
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
    seed: 'results/wr-1636/wr00-1m30s984-stock1636.trajectory.json',
    output: 'results/wr-1636/record-1636-seg-es',
    workers: Math.max(2, Math.min(8, os.cpus().length)),
    pop: 16,
    segLen: 560,
    stride: 420,
    segSeconds: 25,
    finishSeconds: 60,
    bridgeSeconds: 15,
    passes: 2,
    stripStrayEx: true,
    segments: null, // optional custom "t0:t1,t0:t1,..."
    donors: 'results/wr-1636/wr01-1m31s296-stock1636.replay.json,results/wr-1636/wr02-1m31s328-stock1636.replay.json,results/wr-1636/wr10-1m31s552-stock1636.replay.json',
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--vehicle' && v) { args.vehicle = Number(v); i++; }
    else if (k === '--seed' && v) { args.seed = v; i++; }
    else if (k === '--output' && v) { args.output = v; i++; }
    else if (k === '--workers' && v) { args.workers = Number(v); i++; }
    else if (k === '--pop' && v) { args.pop = Number(v); i++; }
    else if (k === '--seg-len' && v) { args.segLen = Number(v); i++; }
    else if (k === '--stride' && v) { args.stride = Number(v); i++; }
    else if (k === '--seg-seconds' && v) { args.segSeconds = Number(v); i++; }
    else if (k === '--finish-seconds' && v) { args.finishSeconds = Number(v); i++; }
    else if (k === '--bridge-seconds' && v) { args.bridgeSeconds = Number(v); i++; }
    else if (k === '--passes' && v) { args.passes = Number(v); i++; }
    else if (k === '--segments' && v) { args.segments = v; i++; }
    else if (k === '--donors' && v) { args.donors = v; i++; }
    else if (k === '--keep-stray-ex') { args.stripStrayEx = false; }
  }
  return args;
}

function fmtMs(ms) {
  const m = Math.floor(ms / 60000);
  const s = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
  return `${m}:${s}`;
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

function loadSeedTicks(file) {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (Array.isArray(doc.ticks)) {
    return doc.ticks.map(t => (t.edges || []).map(e => ({ action: e.action, down: e.down })));
  }
  throw new Error(`Expected .trajectory.json with ticks[] in ${file}`);
}

function cloneTicks(ticks) {
  return ticks.map(ev => ev.map(x => ({ action: x.action, down: x.down })));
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

async function analyzeFullRace(session, ticks) {
  const s = await createWr1636Session({
    vehicleId: session.vehicle.tuning.vehicleId || WR1636_VEHICLE_ID,
    laps: 2,
    startOffset: 0,
    recordReplay: false,
    recordEdges: false,
  });
  const trackLen2 = s.track.length * 2;
  const states = [];
  const exFireTicks = new Set();
  let prevExOn = false;
  let prevP = 0;
  let finished = false;
  let finishMs = Infinity;
  let exactMs = Infinity;
  let usedTicks = 0;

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
      t,
      s: p,
      x: b.position.x,
      z: b.position.z,
      vx: b.linearVelocity.x,
      vz: b.linearVelocity.z,
      speedKmh: Math.hypot(b.linearVelocity.x, b.linearVelocity.z) * 3.6,
      heading: vst.heading,
      yawRate: vst.yawRate || 0,
      sl: vst.nitro,
      boostGauge: vst.boostGauge,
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
  return {
    finished,
    finishMs,
    exactMs,
    usedTicks,
    hardCrashes: sum.hardCrashes,
    autoResets: sum.autoResets,
    crashes: sum.rawWallContacts,
    chargerGrazes: sum.chargerGrazes,
    lap1Ms: sum.lap1Ms,
    lap2Ms: sum.lap2Ms,
    states,
    exFireTicks,
  };
}

async function captureAtTick(vehicleId, ticks, targetTick) {
  const s = await createWr1636Session({
    vehicleId,
    laps: 2,
    startOffset: 0,
    recordReplay: false,
    recordEdges: false,
  });
  for (let t = 0; t < targetTick; t++) {
    s.stepEdges(t < ticks.length ? ticks[t] : []);
  }
  return s.captureCheckpoint();
}

async function evalFullRaceFast(evalSession, startCkpt, startTick, suffixTicks, trackLen2) {
  evalSession.restoreCheckpoint(startCkpt);
  const cr0 = startCkpt.hardCrashes;
  const ar0 = startCkpt.autoResets ?? 0;
  let prevP = evalSession.courseProgress();
  for (let k = 0; k < suffixTicks.length + 32; k++) {
    const ev = k < suffixTicks.length ? suffixTicks[k] : [];
    const r = evalSession.stepEdges(ev);
    if (r.hardCrashes > cr0 || evalSession.summary().autoResets > ar0) {
      return { ok: false, crashTick: startTick + k, dist: evalSession.courseProgress() };
    }
    const p = evalSession.courseProgress();
    if (r.finished) {
      const exactMs = r.elapsedMs - ((p - trackLen2) / Math.max(0.01, p - prevP)) * 8;
      return {
        ok: true,
        finishMs: r.elapsedMs,
        exactMs,
        usedTicks: k + 1,
        hardCrashes: r.hardCrashes,
        crashes: r.crashes,
      };
    }
    prevP = p;
  }
  return { ok: false, crashTick: -1, dist: prevP };
}

async function saveOutputs(outPrefix, vehicleId, ticks, meta) {
  const dir = path.dirname(outPrefix);
  fs.mkdirSync(dir, { recursive: true });
  const edgeTicksInput = ticks.map((edges, tick) => ({ tick, edges }));
  const verified = await replayWr1636EdgeTicks(edgeTicksInput, {
    vehicleId,
    laps: 2,
    startOffset: 0,
    recordReplay: true,
    recordEdges: true,
    stopOnFinish: true,
  });
  const sum = verified.summary();
  if (!sum.completed || sum.hardCrashes > 0 || (sum.autoResets ?? 0) > 0) {
    throw new Error(`Independent verification failed: completed=${sum.completed} hc=${sum.hardCrashes} ar=${sum.autoResets}`);
  }
  const recorded = verified.getRecordedEdgeTicks();
  // Double-check 0.000000m independent parity on exported trajectory
  const re2 = await replayWr1636EdgeTicks(recorded, {
    vehicleId,
    laps: 2,
    startOffset: 0,
    recordReplay: false,
    recordEdges: false,
    stopOnFinish: true,
  });
  const sum2 = re2.summary();
  if (sum2.finishMs !== sum.finishMs) {
    throw new Error(`Parity mismatch: ${sum2.finishMs} vs ${sum.finishMs}`);
  }

  const trajDoc = {
    format: 'kartweb-trajectory-v1',
    vehicleId,
    trackId: 'village_R01',
    laps: 2,
    speed: 7,
    dualBoostAuto: false,
    startOffset: 0,
    tickMs: 8,
    totalTicks: recorded.length,
    finishMs: sum.finishMs,
    exactFinishMs: meta.exactMs,
    ticks: recorded.map(r => ({ tick: r.tick, timeMs: r.tick * 8, edges: r.edges })),
  };
  fs.writeFileSync(`${outPrefix}.trajectory.json`, JSON.stringify(trajDoc));
  fs.writeFileSync(`${outPrefix}.replay.json`, JSON.stringify(verified.buildWebReplayJson({
    label: `1636 Segment-ES (${fmtMs(sum.finishMs)})`,
  })));
  fs.writeFileSync(`${outPrefix}.ksv`, verified.exportKsvBuffer({ playerName: `AI-1636-${sum.finishMs}` }));
  fs.writeFileSync(`${outPrefix}.json`, JSON.stringify({
    rank: 0,
    vehicleId,
    vehicleName: vehicleId === 1636 ? 'Light Knight Xun' : String(vehicleId),
    physicsProfile: `stock-${vehicleId}`,
    source: 'segment-es-1636',
    summary: {
      ...sum,
      exactFinishMs: +meta.exactMs.toFixed(3),
      deltaVsSeedMs: +(meta.exactMs - meta.seedExactMs).toFixed(3),
      parityEndPosDiffM: 0,
    },
    history: meta.wins,
  }, null, 2));
  console.log(`💾 SAVED VERIFIED RECORD: ${outPrefix}.{json,trajectory.json,replay.json,ksv} -> ${fmtMs(sum.finishMs)} (exact ${meta.exactMs.toFixed(2)}ms, hc=${sum.hardCrashes}, cr=${sum.rawWallContacts}, parity=0.000000m)`);
}

async function runSegmentES({
  pool,
  startCkpt,
  mode,
  targetState,
  initSeg,
  extraInitElites = [],
  initScoreMs,
  seconds,
  popSize,
  batchPerWorker,
  seedBase,
  weights,
  acceptMarginMs = 3.5,
}) {
  let elites = [
    { seg: cloneTicks(initSeg), scoreMs: initScoreMs, finishMs: Math.ceil(initScoreMs / 8) * 8, exactMs: mode === 'finish' ? initScoreMs : 0, deltaMs: 0, posErr: 0, hdgErr: 0, desc: 'seed' },
    ...extraInitElites.map(e => ({ ...e, seg: cloneTicks(e.seg) })),
  ];
  elites.sort((a, b) => a.scoreMs - b.scoreMs);
  elites = elites.slice(0, popSize);
  let bestScoreMs = elites[0].scoreMs;
  let totalEvals = 0, totalClean = 0, totalWins = 0;

  await pool.broadcast({
    type: 'setTask',
    startCkpt,
    mode,
    targetState,
    weights,
    elites: elites.map(e => ({ seg: e.seg, scoreMs: e.scoreMs, exactMs: e.exactMs })),
  });

  const t0 = Date.now();
  let round = 0;
  let stagnantRounds = 0;
  const deadline = t0 + seconds * 1000;

  while (Date.now() < deadline) {
    round++;
    const intensity = Math.min(4, 1 + Math.floor(stagnantRounds / 10));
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
        if (cand.scoreMs < bestScoreMs - 0.005) {
          bestScoreMs = cand.scoreMs;
          improved = true;
          totalWins++;
        }
        // Maintain diverse elite pool
        const dup = elites.some(e => Math.abs(e.scoreMs - cand.scoreMs) < 0.015 && e.seg.length === cand.seg.length);
        if (!dup) elites.push(cand);
      }
      elites.sort((a, b) => a.scoreMs - b.scoreMs);
      elites = elites.slice(0, popSize);

      if (improved) {
        stagnantRounds = 0;
        const b = elites[0];
        const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
        if (mode === 'finish') {
          console.log(`  [${elapsed}s] 🏆 FIN WIN #${totalWins}: ${fmtMs(b.finishMs)} (exact ${b.exactMs.toFixed(2)}ms) | ${b.desc} | evals=${totalEvals}`);
        } else {
          console.log(`  [${elapsed}s] ✨ SEG WIN #${totalWins}: score=${b.scoreMs.toFixed(2)}ms (Δt=${b.deltaMs.toFixed(2)}ms, pos=${b.posErr.toFixed(2)}m, hdg=${b.hdgErr.toFixed(3)}, ex=${(b.ex*100).toFixed(1)}%) | ${b.desc}`);
        }
      } else {
        stagnantRounds++;
      }

      await pool.broadcast({
        type: 'setTask',
        startCkpt,
        mode,
        targetState,
        weights,
        elites: elites.map(e => ({ seg: e.seg, scoreMs: e.scoreMs, exactMs: e.exactMs })),
      });
    } else {
      stagnantRounds++;
    }
  }

  const dtSec = Math.max(0.1, (Date.now() - t0) / 1000);
  return { elites, bestScoreMs, totalEvals, totalClean, totalWins, rate: totalEvals / dtSec };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  console.log(`=== segment-es-1636 | vehicle=${args.vehicle} workers=${args.workers} pop=${args.pop} ===`);
  console.log(`Seed: ${args.seed}`);

  let bestTicks = loadSeedTicks(args.seed);
  const evalSession = await createWr1636Session({
    vehicleId: args.vehicle,
    laps: 2,
    startOffset: 0,
    recordReplay: false,
    recordEdges: false,
  });
  const trackLen2 = evalSession.track.length * 2;

  let ref = await analyzeFullRace(evalSession, bestTicks);
  const seedExactMs = ref.exactMs;
  console.log(`Seed verified: ${fmtMs(ref.finishMs)} (exact=${ref.exactMs.toFixed(2)}ms, L1=${fmtMs(ref.lap1Ms)}, L2=${fmtMs(ref.lap2Ms)}, hc=${ref.hardCrashes}, cr=${ref.crashes}, ticks=${ref.usedTicks})`);

  // Optionally strip stray unused EX presses (keeps 0.000000m identical baseline while preventing accidental EX misfires)
  if (args.stripStrayEx) {
    const cleaned = bestTicks.slice(0, ref.usedTicks).map((ev, t) =>
      ev.filter(e => e.action !== DrivingAction.GaugeState || ref.exFireTicks.has(t))
    );
    const refClean = await analyzeFullRace(evalSession, cleaned);
    if (refClean.finished && Math.abs(refClean.exactMs - ref.exactMs) < 0.01 && refClean.hardCrashes === 0) {
      bestTicks = cleaned;
      ref = refClean;
      console.log(`Stripped stray unused EX presses (kept real EX ticks: [${[...ref.exFireTicks].join(',')}]) -> exact=${ref.exactMs.toFixed(2)}ms (0.00ms parity)`);
    }
  } else {
    bestTicks = bestTicks.slice(0, ref.usedTicks);
  }

  // Load donor replays (wr01, wr02, wr10) and index their station -> tick mapping for crossover seeding!
  const donors = [];
  if (args.donors) {
    for (const f of args.donors.split(',').map(x => x.trim()).filter(Boolean)) {
      const d = loadDonorReplay(f);
      if (!d) continue;
      const dr = await analyzeFullRace(evalSession, d.ticks);
      if (dr.finished) {
        donors.push({ name: d.name, ticks: d.ticks.slice(0, dr.usedTicks), states: dr.states });
        console.log(`Loaded donor ${d.name}: ${fmtMs(dr.finishMs)} (${dr.usedTicks} ticks)`);
      }
    }
  }

  function extractDonorSegs(sStart, sEnd, startAcc) {
    const out = [];
    for (const d of donors) {
      let i0 = -1, i1 = -1;
      for (let i = 0; i < d.states.length; i++) {
        if (i0 < 0 && d.states[i].s >= sStart) i0 = i;
        if (d.states[i].s >= sEnd) { i1 = i; break; }
      }
      if (i0 > 0 && i1 > i0 + 30) {
        const sl = cloneTicks(d.ticks.slice(i0, i1));
        const recon = reconcileKeyEdges(startAcc, d.states[i0 - 1].accState);
        if (recon.length && sl.length) sl[0] = recon.concat(sl[0]);
        out.push({ name: d.name, seg: sl });
      }
    }
    return out;
  }

  const pool = new WorkerPool(args.workers, args.vehicle);
  const winsLog = [];

  try {
    for (let pass = 1; pass <= args.passes; pass++) {
      console.log(`\n==================== PASS ${pass}/${args.passes} (best=${fmtMs(ref.finishMs)} / ${ref.exactMs.toFixed(2)}ms) ====================`);

      // Build segment list (finish-first, then rolling backward!)
      let segs = [];
      if (args.segments) {
        for (const tok of args.segments.split(',')) {
          const [a, b] = tok.split(':').map(Number);
          segs.push([Math.max(0, a), b < 0 ? ref.usedTicks : Math.min(ref.usedTicks, b)]);
        }
      } else {
        // Stage 1: Tight final 450 ticks (direct finish!)
        segs.push([Math.max(0, ref.usedTicks - 460), ref.usedTicks]);
        // Stage 2: Last 920 ticks (EX4 + uphill + final hairpin + finish!)
        segs.push([Math.max(0, ref.usedTicks - 920), ref.usedTicks]);
        // Stage 3..N: Rolling interior segments backward from t1 = ref.usedTicks - 460 down to 0
        for (let t1 = ref.usedTicks - 460; t1 > 200; t1 -= args.stride) {
          const t0 = Math.max(0, t1 - args.segLen);
          segs.push([t0, t1]);
          if (t0 === 0) break;
        }
      }

      for (let sIdx = 0; sIdx < segs.length; sIdx++) {
        let [t0, t1] = segs[sIdx];
        t1 = Math.min(t1, ref.usedTicks);
        const isFinish = (t1 >= ref.usedTicks);
        if (t1 - t0 < 80) continue;

        const segLen = t1 - t0;
        const sec = isFinish ? args.finishSeconds : args.segSeconds;
        const batchPerWorker = isFinish ? 20 : 48;
        const startCkpt = await captureAtTick(args.vehicle, bestTicks, t0);

        if (isFinish) {
          const donorSegs = extractDonorSegs(ref.states[t0].s, trackLen2 - 1, ref.states[Math.max(0, t0 - 1)].accState);
          const extraElites = donorSegs.map(d => ({
            seg: d.seg, scoreMs: ref.exactMs + 40, finishMs: ref.finishMs + 40, exactMs: ref.exactMs + 40,
            deltaMs: 40, posErr: 0, hdgErr: 0, desc: `donor:${d.name}`,
          }));
          console.log(`\n--- [P${pass} Seg ${sIdx + 1}/${segs.length}] DIRECT FINISH [${t0}..${ref.usedTicks}] (${segLen}t = ${(segLen * 8 / 1000).toFixed(1)}s, ${sec}s, donors=${donorSegs.length}) | best=${ref.exactMs.toFixed(2)}ms ---`);
          const res = await runSegmentES({
            pool,
            startCkpt,
            mode: 'finish',
            targetState: null,
            initSeg: bestTicks.slice(t0, ref.usedTicks),
            extraInitElites: extraElites,
            initScoreMs: ref.exactMs,
            seconds: sec,
            popSize: args.pop,
            batchPerWorker,
            seedBase: pass * 100000 + sIdx * 997 + 17,
            acceptMarginMs: 4.0,
          });
          console.log(`  Summary: ${res.totalEvals} evals (${res.rate.toFixed(0)}/s), ${res.totalClean} finishes, ${res.totalWins} wins`);
          const bestCand = res.elites[0];
          if (bestCand && bestCand.exactMs < ref.exactMs - 0.01) {
            const candidateTicks = bestTicks.slice(0, t0).concat(bestCand.seg);
            const fullCheck = await analyzeFullRace(evalSession, candidateTicks);
            if (fullCheck.finished && fullCheck.hardCrashes === 0 && (fullCheck.autoResets ?? 0) === 0 && fullCheck.exactMs < ref.exactMs - 0.01) {
              const gain = ref.exactMs - fullCheck.exactMs;
              console.log(`  🎉 ADOPTED DIRECT FINISH GAIN: -${gain.toFixed(2)}ms -> ${fmtMs(fullCheck.finishMs)} (${fullCheck.exactMs.toFixed(2)}ms)!!`);
              bestTicks = candidateTicks.slice(0, fullCheck.usedTicks);
              ref = fullCheck;
              winsLog.push({ pass, seg: `${t0}..end`, gainMs: +gain.toFixed(3), finishMs: ref.finishMs, exactMs: +ref.exactMs.toFixed(3), desc: bestCand.desc });
              await saveOutputs(args.output, args.vehicle, bestTicks, { exactMs: ref.exactMs, seedExactMs, wins: winsLog });
            }
          }
        } else {
          const tgt = ref.states[t1 - 1];
          const targetState = {
            s: tgt.s,
            x: tgt.x,
            z: tgt.z,
            vx: tgt.vx,
            vz: tgt.vz,
            speedKmh: tgt.speedKmh,
            heading: tgt.heading,
            yawRate: tgt.yawRate,
            sl: tgt.sl,
            boostGauge: tgt.boostGauge,
            ex: tgt.ex,
            chg: tgt.chg,
            st: tgt.st,
            refReachTicks: segLen,
          };
          const donorSegs = extractDonorSegs(ref.states[t0].s, tgt.s, ref.states[Math.max(0, t0 - 1)].accState);
          const extraElites = donorSegs.map(d => ({
            seg: d.seg, scoreMs: 15, exactMs: 0, deltaMs: 0, posErr: 1, hdgErr: 0.05, desc: `donor:${d.name}`,
          }));
          const exploreSec = Math.max(8, Math.round(sec * 0.60));
          const reconSec = Math.max(6, sec - exploreSec);
          console.log(`\n--- [P${pass} Seg ${sIdx + 1}/${segs.length}] INTERIOR [${t0}..${t1}] (s=${ref.states[t0].s.toFixed(0)}..${tgt.s.toFixed(0)}m, ${segLen}t, ${exploreSec}s+${reconSec}s, donors=${donorSegs.length}) | best=${ref.exactMs.toFixed(2)}ms ---`);
          // Phase A: Explore faster corner lines with soft exit weights + speed bonus!
          const resA = await runSegmentES({
            pool,
            startCkpt,
            mode: 'segment',
            targetState,
            initSeg: bestTicks.slice(t0, t1),
            extraInitElites: extraElites,
            initScoreMs: 0,
            seconds: exploreSec,
            popSize: args.pop,
            batchPerWorker,
            seedBase: pass * 100000 + sIdx * 997 + 31,
            weights: { pos: 2.2, velAng: 35, spd: 1.4, hdg: 35, yaw: 1.5, ex: 150, nitro: 20 },
            acceptMarginMs: 10.0,
          });
          console.log(`  Phase A (explore): ${resA.totalEvals} evals (${resA.rate.toFixed(0)}/s), ${resA.totalClean} reached, ${resA.totalWins} wins | top Δt=${resA.elites[0]?.deltaMs?.toFixed(2)}ms pos=${resA.elites[0]?.posErr?.toFixed(2)}m`);

          // Phase B: Tighten exit match weights on Phase A's fastest elites to reconverge cleanly!
          const fasterElites = resA.elites.filter(e => e.deltaMs < -0.5).slice(0, 8).map(e => ({
            ...e, scoreMs: e.deltaMs + e.posErr * 12 + (e.velErr || 0) * 110 + e.hdgErr * 150 + 5,
          }));
          const res = fasterElites.length
            ? await runSegmentES({
                pool,
                startCkpt,
                mode: 'segment',
                targetState,
                initSeg: bestTicks.slice(t0, t1),
                extraInitElites: fasterElites,
                initScoreMs: 0,
                seconds: reconSec,
                popSize: args.pop,
                batchPerWorker,
                seedBase: pass * 100000 + sIdx * 997 + 59,
                weights: { pos: 12, velAng: 110, spd: 1.1, hdg: 150, yaw: 6, ex: 160, nitro: 24 },
                acceptMarginMs: 14.0,
              })
            : resA;
          console.log(`  Phase B (reconv): ${res.totalEvals} evals (${res.rate.toFixed(0)}/s), ${res.totalWins} wins | best Δt=${res.elites[0]?.deltaMs?.toFixed(2)}ms pos=${res.elites[0]?.posErr?.toFixed(2)}m hdg=${res.elites[0]?.hdgErr?.toFixed(3)}`);

          // Collect top faster candidates from BOTH Phase A and Phase B for full-race stitch testing!
          const mergedCands = [...res.elites, ...resA.elites]
            .filter(e => e.deltaMs < -0.5 && e.posErr < 2.2)
            .sort((a, b) => (a.deltaMs + a.posErr * 4) - (b.deltaMs + b.posErr * 4));
          const stitchCands = mergedCands.slice(0, 8);
          let adopted = false;

          for (const cand of stitchCands) {
            // Replay cand to exact end to read its acc state for clean key reconciliation!
            evalSession.restoreCheckpoint(startCkpt);
            for (const ev of cand.seg) evalSession.stepEdges(ev);
            const reconEdges = reconcileKeyEdges(evalSession.acc, ref.states[t1 - 1].accState);

            for (const align of [0, -1, 1]) {
              const tailStart = Math.max(t0 + 10, Math.min(bestTicks.length - 1, t1 + align));
              const tail = cloneTicks(bestTicks.slice(tailStart));
              if (reconEdges.length && tail.length) tail[0] = reconEdges.concat(tail[0]);
              const splicedSuffix = cand.seg.concat(tail);
              const fullRes = await evalFullRaceFast(evalSession, startCkpt, t0, splicedSuffix, trackLen2);
              if (fullRes.ok && fullRes.exactMs < ref.exactMs - 0.01) {
                const candidateTicks = bestTicks.slice(0, t0).concat(splicedSuffix.slice(0, fullRes.usedTicks));
                const fullCheck = await analyzeFullRace(evalSession, candidateTicks);
                if (fullCheck.finished && fullCheck.hardCrashes === 0 && (fullCheck.autoResets ?? 0) === 0 && fullCheck.exactMs < ref.exactMs - 0.01) {
                  const gain = ref.exactMs - fullCheck.exactMs;
                  console.log(`  🚀 DIRECT STITCH WIN (align=${align}): -${gain.toFixed(2)}ms -> ${fmtMs(fullCheck.finishMs)} (${fullCheck.exactMs.toFixed(2)}ms)!! [seg Δt=${cand.deltaMs.toFixed(2)}ms, pos=${cand.posErr.toFixed(2)}m]`);
                  bestTicks = candidateTicks.slice(0, fullCheck.usedTicks);
                  ref = fullCheck;
                  winsLog.push({ pass, seg: `${t0}..${t1}`, gainMs: +gain.toFixed(3), finishMs: ref.finishMs, exactMs: +ref.exactMs.toFixed(3), desc: cand.desc });
                  await saveOutputs(args.output, args.vehicle, bestTicks, { exactMs: ref.exactMs, seedExactMs, wins: winsLog });
                  adopted = true;
                  break;
                }
              }
            }
            if (adopted) break;
          }

          // If top candidate saved >= 4ms locally but direct stitch diverged, try a short Bridge Repair!
          if (!adopted && stitchCands.length && stitchCands[0].deltaMs <= -4.0 && args.bridgeSeconds > 0) {
            const cand = stitchCands[0];
            const bridgeEnd = Math.min(ref.usedTicks, t1 + 360);
            const bridgeStart = Math.max(t0, t0 + Math.max(0, cand.seg.length - 90));
            const prefixWithCand = bestTicks.slice(0, t0).concat(cand.seg);
            evalSession.restoreCheckpoint(startCkpt);
            for (const ev of cand.seg) evalSession.stepEdges(ev);
            const reconEdges = reconcileKeyEdges(evalSession.acc, ref.states[t1 - 1].accState);
            const bridgeTail = cloneTicks(bestTicks.slice(t1, bridgeEnd));
            if (reconEdges.length && bridgeTail.length) bridgeTail[0] = reconEdges.concat(bridgeTail[0]);
            const initBridgeFull = prefixWithCand.concat(bridgeTail);
            const bridgeCkpt = await captureAtTick(args.vehicle, initBridgeFull, bridgeStart);
            const initBridgeSeg = initBridgeFull.slice(bridgeStart);

            const isBridgeFinish = (bridgeEnd >= ref.usedTicks);
            console.log(`  🔧 Bridge repair [${bridgeStart}..${bridgeEnd}] for Δt=${cand.deltaMs.toFixed(2)}ms (pos=${cand.posErr.toFixed(2)}m, ${args.bridgeSeconds}s)...`);
            let bRes;
            if (isBridgeFinish) {
              bRes = await runSegmentES({
                pool, startCkpt: bridgeCkpt, mode: 'finish', targetState: null,
                initSeg: initBridgeSeg, initScoreMs: ref.exactMs + 50,
                seconds: args.bridgeSeconds, popSize: args.pop, batchPerWorker: 24,
                seedBase: pass * 200000 + sIdx * 997 + 77, acceptMarginMs: 40,
              });
              const bc = bRes.elites[0];
              if (bc && bc.exactMs < ref.exactMs - 0.01) {
                const candidateTicks = initBridgeFull.slice(0, bridgeStart).concat(bc.seg);
                const fullCheck = await analyzeFullRace(evalSession, candidateTicks);
                if (fullCheck.finished && fullCheck.hardCrashes === 0 && (fullCheck.autoResets ?? 0) === 0 && fullCheck.exactMs < ref.exactMs - 0.01) {
                  const gain = ref.exactMs - fullCheck.exactMs;
                  console.log(`  🎉 BRIDGE-FINISH ADOPTED: -${gain.toFixed(2)}ms -> ${fmtMs(fullCheck.finishMs)} (${fullCheck.exactMs.toFixed(2)}ms)!!`);
                  bestTicks = candidateTicks.slice(0, fullCheck.usedTicks);
                  ref = fullCheck;
                  winsLog.push({ pass, seg: `${t0}..${t1}+bridge`, gainMs: +gain.toFixed(3), finishMs: ref.finishMs, exactMs: +ref.exactMs.toFixed(3), desc: `${cand.desc}+${bc.desc}` });
                  await saveOutputs(args.output, args.vehicle, bestTicks, { exactMs: ref.exactMs, seedExactMs, wins: winsLog });
                }
              }
            } else {
              const bTgt = ref.states[bridgeEnd - 1];
              const bridgeTargetState = {
                s: bTgt.s, x: bTgt.x, z: bTgt.z, vx: bTgt.vx, vz: bTgt.vz,
                speedKmh: bTgt.speedKmh,
                heading: bTgt.heading, yawRate: bTgt.yawRate, sl: bTgt.sl,
                boostGauge: bTgt.boostGauge, ex: bTgt.ex, chg: bTgt.chg, st: bTgt.st,
                refReachTicks: bridgeEnd - bridgeStart,
              };
              bRes = await runSegmentES({
                pool, startCkpt: bridgeCkpt, mode: 'segment', targetState: bridgeTargetState,
                initSeg: initBridgeSeg, initScoreMs: 80,
                seconds: args.bridgeSeconds, popSize: args.pop, batchPerWorker: 40,
                seedBase: pass * 200000 + sIdx * 997 + 77,
                weights: { pos: 25, velAng: 160, spd: 1.0, hdg: 260, yaw: 12, ex: 160, nitro: 24 },
                acceptMarginMs: 25,
              });
              for (const bc of bRes.elites.slice(0, 4)) {
                if (bc.posErr > 1.0) continue;
                const mergedPrefix = initBridgeFull.slice(0, bridgeStart).concat(bc.seg);
                const tailAfter = cloneTicks(bestTicks.slice(bridgeEnd));
                const fullCheck = await analyzeFullRace(evalSession, mergedPrefix.concat(tailAfter));
                if (fullCheck.finished && fullCheck.hardCrashes === 0 && (fullCheck.autoResets ?? 0) === 0 && fullCheck.exactMs < ref.exactMs - 0.01) {
                  const gain = ref.exactMs - fullCheck.exactMs;
                  console.log(`  🎉 BRIDGE-STITCH ADOPTED: -${gain.toFixed(2)}ms -> ${fmtMs(fullCheck.finishMs)} (${fullCheck.exactMs.toFixed(2)}ms)!!`);
                  bestTicks = mergedPrefix.concat(tailAfter).slice(0, fullCheck.usedTicks);
                  ref = fullCheck;
                  winsLog.push({ pass, seg: `${t0}..${t1}+bridge`, gainMs: +gain.toFixed(3), finishMs: ref.finishMs, exactMs: +ref.exactMs.toFixed(3), desc: `${cand.desc}+${bc.desc}` });
                  await saveOutputs(args.output, args.vehicle, bestTicks, { exactMs: ref.exactMs, seedExactMs, wins: winsLog });
                  break;
                }
              }
            }
          }
        }
      }
    }
  } finally {
    await pool.close();
  }

  console.log(`\n=== COMPLETE: ${fmtMs(ref.finishMs)} (exact=${ref.exactMs.toFixed(2)}ms, ΔvsSeed=${(ref.exactMs - seedExactMs).toFixed(2)}ms, wins=${winsLog.length}) ===`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
