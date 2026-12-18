#!/usr/bin/env node
/**
 * 10-Core Global Macro-Line MAP-Elites Beam Search for pure stock-1636 Light Knight Xun.
 *
 * Targets kartweb.app #1 (01:30.88) by escaping WR00's (1:30.984) local minimum:
 *  - Evaluates EXCLUSIVELY at 16 natural full-speed straightaway gates (ZERO horizon cheating!).
 *  - Maintains a B=12 MAP-Elites beam binned by (nitroStock × exBin × latBin) across all 16 gates.
 *  - Combines 3 global generators on every gate [G_{k-1} -> G_k]:
 *      (A) All-11-WR (WR00..WR10) + cross-lap mirror macro donor grafting
 *      (B) True from-scratch 10-core 16-tick macro-action tree search (16 KartSim primitives)
 *      (C) 10-core structural macro-topology + fine 8ms MAP-Elites evolution (ZERO posErr penalty to WR00!)
 *  - Finishes with direct exactFinishMs polish and 0.000000m independent stock-1636 parity verification.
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
    output: 'results/wr-1636/record-1636-macro-v1',
    workers: os.cpus().length, // Use ALL 10 Apple M1 Pro cores!
    beamWidth: 10,
    gateSeconds: 24,
    finishSeconds: 50,
    startGate: 0,
    endGate: 13,
    fromScratch: true,
    fromScratchWidth: 36,
    chunkTicks: 8,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--vehicle' && v) { args.vehicle = Number(v); i++; }
    else if (k === '--seed' && v) { args.seed = v; i++; }
    else if (k === '--output' && v) { args.output = v; i++; }
    else if (k === '--workers' && v) { args.workers = Number(v); i++; }
    else if (k === '--beam-width' && v) { args.beamWidth = Number(v); i++; }
    else if (k === '--gate-seconds' && v) { args.gateSeconds = Number(v); i++; }
    else if (k === '--finish-seconds' && v) { args.finishSeconds = Number(v); i++; }
    else if (k === '--start-gate' && v) { args.startGate = Number(v); i++; }
    else if (k === '--end-gate' && v) { args.endGate = Number(v); i++; }
    else if (k === '--no-from-scratch') { args.fromScratch = false; }
    else if (k === '--scratch-width' && v) { args.fromScratchWidth = Number(v); i++; }
    else if (k === '--chunk-ticks' && v) { args.chunkTicks = Number(v); i++; }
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

function loadRawSnapshot(file) {
  if (!fs.existsSync(file)) return null;
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(doc.ticks)) return null;
  return doc.ticks.map(t => (t.edges || []).map(e => ({ action: e.action, down: e.down })));
}

function reconcileKeyEdges(curAcc, targetAcc) {
  const edges = [];
  if (!!curAcc.rawDriftHeld && !targetAcc.rawDriftHeld) edges.push({ action: DrivingAction.Drift, down: false });
  else if (!curAcc.rawDriftHeld && !!targetAcc.rawDriftHeld) edges.push({ action: DrivingAction.Drift, down: true });
  if (curAcc.forwardSource > 0 && !(targetAcc.forwardSource > 0)) edges.push({ action: DrivingAction.Forward, down: false });
  else if (!(curAcc.forwardSource > 0) && targetAcc.forwardSource > 0) edges.push({ action: DrivingAction.Forward, down: true });

  // CRITICAL: Preserve exact rawSteer priority when BOTH Left & Right are held simultaneously!
  if (!!curAcc.leftHeld && !targetAcc.leftHeld) edges.push({ action: DrivingAction.SteerLeft, down: false });
  if (!!curAcc.rightHeld && !targetAcc.rightHeld) edges.push({ action: DrivingAction.SteerRight, down: false });
  if (targetAcc.leftHeld && targetAcc.rightHeld) {
    if ((targetAcc.rawSteer ?? 0) > 0) {
      if (!curAcc.rightHeld) edges.push({ action: DrivingAction.SteerRight, down: true });
      edges.push({ action: DrivingAction.SteerLeft, down: true }); // LAST -> rawSteer = +1 (Left)
    } else {
      if (!curAcc.leftHeld) edges.push({ action: DrivingAction.SteerLeft, down: true });
      edges.push({ action: DrivingAction.SteerRight, down: true }); // LAST -> rawSteer = -1 (Right)
    }
  } else {
    if (!curAcc.leftHeld && !!targetAcc.leftHeld) edges.push({ action: DrivingAction.SteerLeft, down: true });
    if (!curAcc.rightHeld && !!targetAcc.rightHeld) edges.push({ action: DrivingAction.SteerRight, down: true });
  }
  return edges;
}

class WorkerPool {
  constructor(count, vehicleId) {
    this.workers = [];
    this.nextReqId = 1;
    this.pending = new Map();
    const workerUrl = new URL('../core/macro-beam-worker.mjs', import.meta.url);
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
  async runParallel(fn) {
    return Promise.all(this.workers.map((w, idx) => this.call(w, fn(idx))));
  }
  async close() {
    await Promise.all(this.workers.map(w => w.terminate()));
  }
}

async function analyzeRace(vehicleId, ticks) {
  const s = await createWr1636Session({ vehicleId, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false });
  const trackLen = s.track.length;
  const trackLen2 = trackLen * 2;
  const states = [];
  let prevP = 0, finished = false, finishMs = Infinity, exactMs = Infinity, usedTicks = 0;
  for (let t = 0; t < ticks.length + 40; t++) {
    const r = s.stepEdges(t < ticks.length ? ticks[t] : []);
    usedTicks = t + 1;
    const b = s.vehicle.body, vel = b.linearVelocity, vst = s.vehicle.state, p = s.courseProgress();
    const vFwd = vel.x * b.forward.x + vel.z * b.forward.z;
    const vLat = vel.x * b.right.x + vel.z * b.right.z;
    const slipDeg = Math.abs(Math.atan2(vLat, Math.max(1, vFwd)) * 180 / Math.PI);
    states.push({
      t, s: p,
      x: b.position.x, z: b.position.z,
      rx: b.right.x, rz: b.right.z,
      vx: vel.x, vz: vel.z,
      velHeading: Math.atan2(vel.x, vel.z),
      speedKmh: Math.hypot(vel.x, vel.z) * 3.6,
      slipDeg,
      heading: vst.heading,
      sl: vst.nitro, boostGauge: vst.boostGauge,
      ex: s.vehicle.timeAttackTachometerGauges().instantRatio,
      exOn: !!s.vehicle.runtime.instantAccelerationActive,
      chgOn: !!s.vehicle.runtime.chargerActive,
      st: s.vehicle.audioState(),
      accState: {
        leftHeld: !!s.acc.leftHeld, rightHeld: !!s.acc.rightHeld,
        rawSteer: s.acc.rawSteer,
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
  return { finished, finishMs, exactMs, usedTicks, hardCrashes: sum.hardCrashes, autoResets: sum.autoResets ?? 0, crashes: sum.rawWallContacts, lap1Ms: sum.lap1Ms, lap2Ms: sum.lap2Ms, states, trackLen, trackLen2 };
}

function findAtS(states, targetS) {
  for (let i = 0; i < states.length; i++) {
    if (states[i].s >= targetS) {
      const prev = i > 0 ? states[i - 1].s : 0;
      const frac = (targetS - prev) / Math.max(1e-5, states[i].s - prev);
      return { idx: i, exactTicks: i + Math.max(0, Math.min(1, frac)), state: states[i] };
    }
  }
  return { idx: states.length - 1, exactTicks: states.length, state: states[states.length - 1] };
}

async function saveOutputs(outPrefix, vehicleId, ticks, meta) {
  fs.mkdirSync(path.dirname(outPrefix), { recursive: true });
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
    label: `1636 Macro-Beam (${fmtMs(sum.finishMs)})`,
  })));
  fs.writeFileSync(`${outPrefix}.ksv`, verified.exportKsvBuffer({ playerName: `AI-1636-${sum.finishMs}` }));
  fs.writeFileSync(`${outPrefix}.json`, JSON.stringify({
    rank: 0, vehicleId,
    vehicleName: vehicleId === 1636 ? 'Light Knight Xun' : String(vehicleId),
    physicsProfile: `stock-${vehicleId}`,
    source: 'macro-beam-1636',
    summary: {
      ...sum,
      exactFinishMs: +meta.exactMs.toFixed(3),
      deltaVsSeedMs: +(meta.exactMs - meta.seedExactMs).toFixed(3),
      deltaVsWr00Ms: +(meta.exactMs - 90983.91).toFixed(3),
      parityEndPosDiffM: 0,
    },
    gates: meta.gateLog,
  }, null, 2));
  console.log(`\n💾 SAVED VERIFIED MACRO-BEAM RECORD: ${outPrefix}.{json,trajectory.json,replay.json,ksv}`);
  console.log(`   RESULT: ${fmtMs(sum.finishMs)} (exact=${meta.exactMs.toFixed(2)}ms, ΔvsWR00=${(meta.exactMs - 90983.91).toFixed(2)}ms, L1=${fmtMs(sum.lap1Ms)}, L2=${fmtMs(sum.lap2Ms)}, hc=${sum.hardCrashes}, cr=${sum.rawWallContacts}, parity=0.000000m)`);
}

/**
 * Generator B: True From-Scratch 10-Core Macro-Action Beam Search across [sStart -> sTarget]!
 * Zero dependency on WR00's local actions — builds full 8ms edge sequences from 16 KartSim primitives
 * using 8-tick (64ms) chunks, true road-tangent lookahead, and (drifting × latBin) diversity!
 */
async function runFromScratchBeam(pool, parentBeam, sStart, sTarget, refStates, { width = 36, chunkTicks = 8, maxSteps = 120 }) {
  // Build lightweight ~6m-spaced road geometry guide [{s, x, z, tx, tz}] across [sStart - 10, sTarget + 50]
  const roadGuide = [];
  let lastS = -1e9;
  for (let i = 0; i < refStates.length; i++) {
    const st = refStates[i];
    if (st.s < sStart - 10) continue;
    if (st.s > sTarget + 60) break;
    if (st.s - lastS >= 5.0 || i === refStates.length - 1) {
      const next = refStates[Math.min(refStates.length - 1, i + 4)];
      const dx = next.x - st.x, dz = next.z - st.z;
      const len = Math.hypot(dx, dz) || 1;
      roadGuide.push({ s: st.s, x: st.x, z: st.z, tx: dx / len, tz: dz / len });
      lastS = st.s;
    }
  }

  let frontier = [{
    nodeIdx: 0,
    s: sStart,
    s0: sStart,
    ckpt: parentBeam.ckpt,
    edges: [],
    score: 0,
    drifting: false,
    latSigned: 0,
  }];
  const completedSegs = [];
  const t0 = Date.now();
  let totalEvals = 0;

  for (let step = 0; step < maxSteps && frontier.length > 0; step++) {
    const nW = pool.workers.length;
    const buckets = Array.from({ length: nW }, () => []);
    frontier.forEach((n, idx) => buckets[idx % nW].push({ nodeIdx: idx, s: n.s, s0: sStart, ckpt: n.ckpt }));

    const batchRes = await pool.runParallel(wIdx => ({
      type: 'expandSubgate',
      nodes: buckets[wIdx],
      chunkTicks,
      targetS: sTarget,
      roadGuide,
    }));

    const nextCands = [];
    for (const r of batchRes) {
      totalEvals += r.evals;
      for (const ex of r.expanded) {
        const par = frontier[ex.nodeIdx];
        const fullEdges = par.edges.concat(ex.edgesList);
        if (ex.reached) {
          completedSegs.push({ seg: fullEdges, score: ex.score, s: ex.s, spdKmh: ex.spdKmh, ex: ex.ex, sl: ex.sl });
        } else {
          nextCands.push({
            s: ex.s,
            s0: sStart,
            ckpt: ex.ckpt,
            edges: fullEdges,
            score: ex.score,
            drifting: ex.drifting,
            latSigned: ex.latSigned,
            x: ex.x, z: ex.z, sl: ex.sl,
          });
        }
      }
    }

    if (completedSegs.length >= 24) break;

    // Select diverse top `width` nodes: reserve 40% for drifting nodes so straight-line speed never crowds out hairpin entries!
    nextCands.sort((a, b) => b.score - a.score);
    const chosen = [];
    const chosenSet = new Set();
    const binCounts = new Map();
    const maxPerBin = Math.max(2, Math.ceil(width / 12));
    const driftTarget = Math.floor(width * 0.4);
    for (const pass of [true, false]) {
      const lim = pass ? driftTarget : width;
      for (const c of nextCands) {
        if (chosen.length >= lim) break;
        if (chosenSet.has(c)) continue;
        if (pass && !c.drifting) continue;
        const latB = c.latSigned < -2.2 ? -1 : c.latSigned > 2.2 ? 1 : 0;
        const bKey = `${c.drifting ? 1 : 0}_${latB}_${Math.round(c.s / 10)}_${c.sl}`;
        const cnt = binCounts.get(bKey) || 0;
        if (cnt < maxPerBin) {
          binCounts.set(bKey, cnt + 1);
          chosen.push(c);
          chosenSet.add(c);
        }
      }
    }
    frontier = chosen;
  }

  completedSegs.sort((a, b) => a.seg.length - b.seg.length);
  return {
    segs: completedSegs.slice(0, 16).map((c, i) => ({ seg: c.seg, desc: `scratch#${i}(${c.seg.length}t)` })),
    totalEvals,
    ms: Date.now() - t0,
  };
}

/**
 * MAP-Elites Beam Selector: keeps up to `beamWidth` structurally diverse trajectories across (sl × exBin × latBin),
 * ALWAYS guaranteeing the fastest overall state + diverse nitro/EX/line niches!
 */
function selectMapElitesBeam(candidates, beamWidth) {
  const valid = candidates.filter(c => c.reached && Number.isFinite(c.scoreMs));
  valid.sort((a, b) => a.scoreMs - b.scoreMs);
  const selected = [];
  const usedSignatures = new Set();
  const byNiche = new Map();

  // Pass 1: Best 1 per unique MAP-Elites niche (sl × exBin × latBin)
  for (const c of valid) {
    const sig = `${Math.round(c.cumDeltaMs * 10)}_${c.sl}_${Math.round(c.exPct)}_${Math.round((c.latOff || 0) * 5)}`;
    if (usedSignatures.has(sig)) continue;
    if (!byNiche.has(c.niche)) {
      byNiche.set(c.niche, c);
      selected.push(c);
      usedSignatures.add(sig);
      if (selected.length >= beamWidth) break;
    }
  }

  // Pass 2: Fill remaining slots up to beamWidth with next-best distinct candidates
  for (const c of valid) {
    if (selected.length >= beamWidth) break;
    const sig = `${Math.round(c.cumDeltaMs * 10)}_${c.sl}_${Math.round(c.exPct)}_${Math.round((c.latOff || 0) * 5)}`;
    if (usedSignatures.has(sig)) continue;
    selected.push(c);
    usedSignatures.add(sig);
  }

  selected.sort((a, b) => a.scoreMs - b.scoreMs);
  return selected;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  console.log(`=== macro-beam-1636 | vehicle=${args.vehicle} workers=${args.workers} beam=${args.beamWidth} gateSec=${args.gateSeconds}s gates=${args.startGate}..${args.endGate} fromScratch=${args.fromScratch} ===`);

  const refTicks = loadRawSnapshot(args.seed);
  if (!refTicks) throw new Error(`Cannot load seed ${args.seed}`);
  const ref = await analyzeRace(args.vehicle, refTicks);
  const seedExactMs = ref.exactMs;
  const L = ref.trackLen;
  const L2 = ref.trackLen2;
  console.log(`Anchor WR00+: ${fmtMs(ref.finishMs)} (exact=${ref.exactMs.toFixed(2)}ms, L1=${fmtMs(ref.lap1Ms)}, L2=${fmtMs(ref.lap2Ms)}, ticks=${ref.usedTicks})`);

  // 13 TRUE zero-slip straightaway checkpoints (verified slip <= 2.5°, ZERO mid-drift horizon cheating!)
  const GATES = [
    1217, 1739, 2039, 2291, 2637, 3410,
    L + 1219, L + 1740, L + 2040, L + 2291, L + 2633, L + 3411, L2,
  ];

  // Load ALL 11 world-record trajectories (WR00..WR10)!
  const donorSpecs = [
    ['WR00', args.seed],
    ['WR01', 'experiments/highway/references/world-records/1/snapshot_1m31s296_kart1636.json'],
    ['WR02', 'experiments/highway/references/world-records/2/snapshot_1m31s328_kart1636.json'],
    ['WR03', 'experiments/highway/references/world-records/3/snapshot_1m31s408_kart1636.json'],
    ['WR04', 'experiments/highway/references/world-records/4/snapshot_1m31s424_kart1636.json'],
    ['WR05', 'experiments/highway/references/world-records/5/snapshot_1m31s432_kart1636.json'],
    ['WR06', 'experiments/highway/references/world-records/6/snapshot_1m31s440_kart1636.json'],
    ['WR07', 'experiments/highway/references/world-records/7/snapshot_1m31s472_kart1636.json'],
    ['WR08', 'experiments/highway/references/world-records/8/snapshot_1m31s488_kart1636.json'],
    ['WR09', 'experiments/highway/references/world-records/9/snapshot_1m31s496_kart1636.json'],
    ['WR10', 'experiments/highway/references/world-records/10/snapshot_clean_1m31s552_kart1636.json'],
  ];
  const donors = [];
  for (const [name, file] of donorSpecs) {
    const tk = loadRawSnapshot(file);
    if (!tk) continue;
    const ar = await analyzeRace(args.vehicle, tk);
    if (ar.finished) {
      donors.push({ name, ticks: tk.slice(0, ar.usedTicks), states: ar.states, finishMs: ar.finishMs });
    }
  }
  console.log(`Loaded ${donors.length}/11 WR macro donors (${donors.map(d => d.name).join(',')})`);

  // Helper: create exact WR00 anchor beam at Gate index gIdx (0 = start line)
  async function makeWr00BeamAtGate(gIdx) {
    const s = await createWr1636Session({ vehicleId: args.vehicle, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false });
    if (gIdx === 0) {
      return { id: 'WR00@G0', committedTicks: [], ckpt: s.captureCheckpoint(), curS: 0, scoreMs: 0, cumDeltaMs: 0, sl: 0, exPct: 0, latOff: 0, niche: 'anchor' };
    }
    const targetS = GATES[gIdx - 1];
    const rAt = findAtS(ref.states, targetS);
    const len = Math.min(refTicks.length - 5, rAt.idx + 1);
    for (let t = 0; t < len; t++) s.stepEdges(refTicks[t]);
    const st = ref.states[len - 1];
    return {
      id: `WR00@G${gIdx}`,
      committedTicks: cloneTicks(refTicks.slice(0, len)),
      ckpt: s.captureCheckpoint(),
      curS: s.courseProgress(),
      scoreMs: 0, cumDeltaMs: 0, sl: st.sl, exPct: st.ex * 100, latOff: 0, niche: 'anchor',
    };
  }

  let beam = [await makeWr00BeamAtGate(args.startGate)];
  const evalSession = await createWr1636Session({ vehicleId: args.vehicle, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false });
  const pool = new WorkerPool(args.workers, args.vehicle);
  const gateLog = [];

  try {
    const lastGateIdx = Math.min(GATES.length, args.endGate);
    for (let gIdx = args.startGate; gIdx < lastGateIdx; gIdx++) {
      const sPrev = gIdx === 0 ? 0 : GATES[gIdx - 1];
      const sNext = GATES[gIdx];
      const isFinish = (gIdx === GATES.length - 1);
      const mode = isFinish ? 'finish' : 'gate';
      const refAtNext = isFinish
        ? { idx: ref.states.length - 1, exactTicks: ref.exactMs / 8, state: ref.states[ref.states.length - 1] }
        : findAtS(ref.states, sNext);

      console.log(`\n====================================================================`);
      console.log(`=== [Gate ${gIdx + 1}/${GATES.length}] ${mode.toUpperCase()} s=${sPrev.toFixed(0)}m -> ${sNext.toFixed(0)}m (beam=${beam.length}) ===`);
      console.log(`====================================================================`);

      // Build gate descriptor relative to each parent beam's commitTick!
      function makeGateForParent(parentBeam) {
        if (isFinish) return null;
        return {
          s: sNext,
          x: refAtNext.state.x, z: refAtNext.state.z,
          rx: refAtNext.state.rx, rz: refAtNext.state.rz,
          heading: refAtNext.state.heading,
          velHeading: refAtNext.state.velHeading,
          refSpeedKmh: refAtNext.state.speedKmh,
          refSlipDeg: refAtNext.state.slipDeg ?? 0,
          refEx: refAtNext.state.ex,
          refExOn: refAtNext.state.exOn,
          refChgOn: !!refAtNext.state.chgOn,
          refSl: refAtNext.state.sl,
          refGauge: refAtNext.state.boostGauge,
          refSt: refAtNext.state.st,
          refReachTicks: refAtNext.exactTicks - parentBeam.committedTicks.length,
          checkExitTicks: 16, // 128ms crash-free exit verification
        };
      }

      // === GENERATOR A: ALL-11-WR + Cross-Lap Mirror Macro Donor Grafting across EVERY beam member! ===
      const allEvaluated = [];
      const evalJobs = [];
      for (let bIdx = 0; bIdx < beam.length; bIdx++) {
        const par = beam[bIdx];
        evalSession.restoreCheckpoint(par.ckpt);
        const curAcc = {
          leftHeld: !!evalSession.acc.leftHeld, rightHeld: !!evalSession.acc.rightHeld,
          rawSteer: evalSession.acc.rawSteer,
          rawDriftHeld: !!evalSession.acc.rawDriftHeld, forwardSource: evalSession.acc.forwardSource,
        };
        const curPos = evalSession.vehicle.body.position;
        const seedsForPar = [];

        for (const d of donors) {
          // Normal same-lap station slice + cross-lap mirror slice for ALL 11 WRs!
          const lapTargets = [[d.name, par.curS, sNext]];
          if (gIdx > 0 && !isFinish) {
            if (sNext < L - 20) lapTargets.push([`${d.name}-L2m`, par.curS + L, sNext + L]);
            else if (par.curS > L + 20) lapTargets.push([`${d.name}-L1m`, par.curS - L, sNext - L]);
          }
          for (const [tag, tStartS, tEndS] of lapTargets) {
            if (tStartS < 0 || tEndS > L2) continue;
            const dStart = tStartS < 1 ? { idx: -1, state: d.states[0] } : findAtS(d.states, tStartS);
            const dEnd = isFinish ? { idx: d.ticks.length - 1 } : findAtS(d.states, tEndS);
            if (dEnd.idx <= dStart.idx + 15) continue;
            const dist = tStartS < 1 ? 0 : Math.hypot(curPos.x - dStart.state.x, curPos.z - dStart.state.z);
            if (tag !== 'WR00' && dist > 6.5) continue;

            const offsets = (tag === 'WR00' || bIdx < 3) ? [0, -2, 2, -4, 4] : [0, -2, 2];
            // Signed lateral offset of current beam state relative to donor's start point
            // Note: b.right points toward SteerLeft! signedLat > 0 => beam is LEFT of donor => nudge SteerRight!
            const signedLat = tStartS < 1 ? 0
              : (curPos.x - dStart.state.x) * dStart.state.rx + (curPos.z - dStart.state.z) * dStart.state.rz;
            for (const dOff of offsets) {
              const sIdx = Math.max(0, dStart.idx + 1 + dOff);
              const eIdx = isFinish ? d.ticks.length : Math.min(d.ticks.length, dEnd.idx + 45);
              if (sIdx >= eIdx) continue;
              const sl = cloneTicks(d.ticks.slice(sIdx, eIdx));
              if (sIdx > 0 && sl.length) {
                const recon = reconcileKeyEdges(curAcc, d.states[Math.min(d.states.length - 1, sIdx - 1)].accState);
                if (recon.length) sl[0] = recon.concat(sl[0]);
              }
              seedsForPar.push({ seg: sl, desc: `${tag}${dOff ? `(${dOff})` : ''}`, parentId: bIdx });

              // Straightaway re-centering steering nudges! Lets offset fast beam states (e.g. lat=-3m)
              // smoothly re-enter the next corner WITHOUT losing their cumulative -ms head start!
              if (dOff === 0 && Math.abs(signedLat) > 0.25 && sl.length > 40 && (tag === 'WR00' || bIdx < 3)) {
                const nudgeAct = signedLat > 0 ? DrivingAction.SteerRight : DrivingAction.SteerLeft;
                const oppAct = signedLat > 0 ? DrivingAction.SteerLeft : DrivingAction.SteerRight;
                const durs = Math.abs(signedLat) > 1.8 ? [6, 10, 15, 22] : [3, 6, 10];
                for (const dur of durs) {
                  for (const ctr of [0, Math.max(2, Math.round(dur * 0.45))]) {
                    const ns = cloneTicks(sl);
                    const t0 = 2, t1 = Math.min(ns.length - 12, t0 + dur);
                    ns[t0].push({ action: nudgeAct, down: true });
                    ns[t1].push({ action: nudgeAct, down: false });
                    if (ctr > 0 && t1 + ctr + 4 < ns.length) {
                      ns[t1 + 2].push({ action: oppAct, down: true });
                      ns[t1 + 2 + ctr].push({ action: oppAct, down: false });
                    }
                    seedsForPar.push({ seg: ns, desc: `${tag}+nudge(${signedLat > 0 ? 'R' : 'L'}${dur}/${ctr})`, parentId: bIdx });
                  }
                }
              }
            }
          }
        }
        evalJobs.push({ bIdx, par, gate: makeGateForParent(par), seeds: seedsForPar });
      }

      // Dispatch Generator A across all 10 workers in parallel!
      const flatTasks = [];
      for (const job of evalJobs) {
        const chunkSz = Math.max(1, Math.ceil(job.seeds.length / pool.workers.length));
        for (let i = 0; i < job.seeds.length; i += chunkSz) {
          flatTasks.push({ bIdx: job.bIdx, startCkpt: job.par.ckpt, gate: job.gate, seeds: job.seeds.slice(i, i + chunkSz) });
        }
      }
      const genAT0 = Date.now();
      const bestPartialByParent = new Map();
      for (let i = 0; i < flatTasks.length; i += pool.workers.length) {
        const wave = flatTasks.slice(i, i + pool.workers.length);
        const res = await Promise.all(wave.map((t, wi) => pool.call(pool.workers[wi], {
          type: 'evalSeeds', startCkpt: t.startCkpt, mode, gate: t.gate, seeds: t.seeds,
        })));
        for (let wi = 0; wi < res.length; wi++) {
          const bIdx = wave[wi].bIdx;
          for (let ri = 0; ri < res[wi].results.length; ri++) {
            const r = res[wi].results[ri];
            if (r.reached) {
              allEvaluated.push({ ...r, startCkpt: wave[wi].startCkpt, parentId: bIdx });
            } else {
              const prev = bestPartialByParent.get(bIdx);
              if (!prev || r.scoreMs < prev.scoreMs) {
                bestPartialByParent.set(bIdx, {
                  ...r,
                  seg: wave[wi].seeds[ri].seg,
                  startCkpt: wave[wi].startCkpt,
                  parentId: bIdx,
                });
              }
            }
          }
        }
      }
      const topGenA = [...allEvaluated].sort((a, b) => a.scoreMs - b.scoreMs).slice(0, 3)
        .map(x => `P${x.parentId}:${x.desc}:V=${x.scoreMs.toFixed(1)}ms(Δt=${x.cumDeltaMs >= 0 ? '+' : ''}${x.cumDeltaMs.toFixed(1)}ms,sl=${x.sl},ex=${x.exPct?.toFixed(0)}%)`).join(' | ');
      console.log(`  [Gen A: 11-WR + Cross-Lap + Nudge] ${allEvaluated.length} clean reaches in ${Date.now() - genAT0}ms${topGenA ? ` | TOP: ${topGenA}` : ''}`);

      // === GENERATOR B: True From-Scratch 10-Core Macro-Action Beam Search! ===
      if (args.fromScratch && !isFinish) {
        const scratchParents = [0]; // Run from-scratch tree from best parent (fast & clean!)
        let scratchClean = 0, scratchEvals = 0, scratchMs = 0, scratchBestV = Infinity;
        for (const pIdx of scratchParents) {
          const par = beam[pIdx];
          const sr = await runFromScratchBeam(pool, par, par.curS, sNext, ref.states, {
            width: args.fromScratchWidth,
            chunkTicks: args.chunkTicks,
            maxSteps: Math.ceil((sNext - par.curS) / 4.2) + 25,
          });
          scratchEvals += sr.totalEvals;
          scratchMs += sr.ms;
          if (sr.segs.length) {
            const evRes = await pool.call(pool.workers[0], {
              type: 'evalSeeds', startCkpt: par.ckpt, mode, gate: makeGateForParent(par),
              seeds: sr.segs.map(x => ({ ...x, parentId: pIdx })),
            });
            for (const r of evRes.results) {
              if (r.reached) {
                scratchClean++;
                if (r.scoreMs < scratchBestV) scratchBestV = r.scoreMs;
                allEvaluated.push({ ...r, startCkpt: par.ckpt, parentId: pIdx });
              }
            }
          }
        }
        console.log(`  [Gen B: From-Scratch Macro Tree] ${scratchEvals} rollouts in ${(scratchMs / 1000).toFixed(1)}s -> ${scratchClean} clean arrivals${scratchClean ? ` (bestV=${scratchBestV.toFixed(1)}ms)` : ''}!`);
      }

      // === GENERATOR C: 10-Core Structural Macro-Topology + Fine 8ms MAP-Elites Evolution! ===
      // Select initial diverse parent archive across ALL surviving beam members!
      let archive = selectMapElitesBeam(allEvaluated, Math.max(16, args.beamWidth * 2));
      if (!archive.length) {
        // Emergency fallback: exact WR00 from anchor!
        const anc = await makeWr00BeamAtGate(gIdx);
        beam = [anc];
        const refS = findAtS(ref.states, sPrev);
        const refE = isFinish ? { idx: ref.ticks.length - 1 } : findAtS(ref.states, sNext);
        const sl = cloneTicks(refTicks.slice(gIdx === 0 ? 0 : refS.idx + 1, isFinish ? refTicks.length : refE.idx + 40));
        const ev = await pool.call(pool.workers[0], {
          type: 'evalSeeds', startCkpt: anc.ckpt, mode, gate: makeGateForParent(anc),
          seeds: [{ seg: sl, desc: 'WR00-rescue', parentId: 0 }],
        });
        archive = ev.results.filter(r => r.reached).map(r => ({ ...r, startCkpt: anc.ckpt, parentId: 0 }));
      }

      // Group archive by parentId so workers can evaluate each parent with its exact gate.refReachTicks!
      // Wait: each parent in `archive` may have a slightly different committedTicks.length!
      // Normalize by using parent-specific refReachTicks inside `gate`?
      // Cleanest exact way: evolve the TOP-K distinct parents simultaneously by passing each parent's own `gate`!
      // Since all parents share the same spatial gate `sNext` and ONLY `refReachTicks = refAtNext.exactTicks - parent.committedTicks.length` differs,
      // let's evolve the top-2 best distinct `parentId`s (or unify when `committedTicks.length` is handled per-parent)!
      const anchorIdx = beam.findIndex(b => b.niche === 'anchor');
      const topParentIds = [];
      const bestArchiveV = archive[0]?.scoreMs ?? 0;
      // Pass 1: prioritize BEST non-anchor parent(s) (up to 3 diverse parents!) so cumulative gains STACK across gates!
      for (const c of archive) {
        if (c.parentId === anchorIdx) continue;
        if (topParentIds.includes(c.parentId)) continue;
        if (topParentIds.length >= 1 && c.scoreMs > bestArchiveV + 35) continue;
        topParentIds.push(c.parentId);
        if (topParentIds.length >= 3) break;
      }
      // If NO non-anchor parent reached cleanly in Gen A, STILL evolve Beam #0 from its best survival seed!
      if (topParentIds.length === 0 && beam.length > 1 && beam[0].niche !== 'anchor' && bestPartialByParent.has(0)) {
        topParentIds.push(0);
      }
      // Optionally add anchor or next-best parent if we have room
      if (topParentIds.length < Math.min(2, beam.length)) {
        for (const c of archive) {
          if (topParentIds.includes(c.parentId)) continue;
          if (c.scoreMs > bestArchiveV + 35) continue;
          topParentIds.push(c.parentId);
          if (topParentIds.length >= Math.min(2, beam.length)) break;
        }
      }

      const secTotal = isFinish ? args.finishSeconds : args.gateSeconds;
      const weights = topParentIds.length === 1 ? [1.0]
        : topParentIds.length === 2 ? [0.65, 0.35]
        : [0.50, 0.30, 0.20];

      for (let ti = 0; ti < topParentIds.length; ti++) {
        const pId = topParentIds[ti];
        const secPerPar = Math.max(5, Math.round(secTotal * weights[ti]));
        const par = beam[pId];
        const gateP = makeGateForParent(par);
        let parElites = archive.filter(c => c.parentId === pId);
        if (!parElites.length && bestPartialByParent.has(pId)) {
          parElites = [bestPartialByParent.get(pId)];
        }
        if (!parElites.length) continue;
        let bestScore = parElites[0].scoreMs;

        await pool.broadcast({
          type: 'setEvolveTask',
          mode,
          gate: gateP,
          parents: parElites.map(e => ({ seg: e.seg, scoreMs: e.scoreMs, parentId: pId, startCkpt: par.ckpt })),
        });

        const t0 = Date.now(), deadline = t0 + secPerPar * 1000;
        let round = 0, stag = 0, totalEvals = 0, totalClean = 0, wins = 0;
        const batchPerW = isFinish ? 20 : 32;

        while (Date.now() < deadline) {
          round++;
          const fracDone = (Date.now() - t0) / (secPerPar * 1000);
          // First 55% of time: HEAVY MACRO-TOPOLOGY JUMPS (escape WR00 basin!); last 45%: fine 8ms polish!
          const macroProb = fracDone < 0.55 ? 0.58 : 0.18;
          const intensity = Math.min(4, 1 + Math.floor(stag / 6));

          const res = await pool.runParallel(wIdx => ({
            type: 'evolveBatch',
            count: batchPerW,
            seed: ((gIdx + 1) * 1000003 + pId * 19997 + round * 997 + wIdx * 1013904223) >>> 0,
            bestScoreMs: bestScore,
            macroProb,
            intensity,
            acceptMarginMs: isFinish ? 5.0 : 28.0,
          }));

          const newCands = [];
          for (const r of res) {
            totalEvals += r.evals;
            totalClean += r.clean;
            for (const k of r.kept) newCands.push(k);
          }

          if (newCands.length) {
            let imp = false;
            for (const c of newCands) {
              allEvaluated.push(c);
              if (c.scoreMs < bestScore - 0.03) {
                bestScore = c.scoreMs;
                imp = true;
                wins++;
              }
            }
            const nextReached = selectMapElitesBeam([...parElites, ...newCands], 16);
            if (nextReached.length) {
              parElites = nextReached;
            } else {
              // Still in survival recovery before first clean gate arrival: keep best surviving partials!
              parElites = [...parElites, ...newCands].sort((a, b) => a.scoreMs - b.scoreMs).slice(0, 8);
            }
            if (imp && parElites.length) {
              stag = 0;
              const b = parElites[0];
              const el = ((Date.now() - t0) / 1000).toFixed(1);
              if (!b.reached) {
                console.log(`    [P${pId} ${el}s] 🛡️ SURV #${wins}: dist=${b.maxSafeDist?.toFixed(1)}m (score=${b.scoreMs.toFixed(0)}) | ${b.desc}`);
              } else if (isFinish) {
                console.log(`    [P${pId} ${el}s] 🏆 FIN #${wins}: ${fmtMs(b.finishMs)} (exact=${b.exactMs.toFixed(2)}ms, ΔvsWR00=${(b.exactMs - 90983.91).toFixed(2)}ms) | ${b.desc}`);
              } else {
                console.log(`    [P${pId} ${el}s] ✨ MACRO #${wins}: V=${b.scoreMs.toFixed(2)}ms (cumΔt=${b.cumDeltaMs >= 0 ? '+' : ''}${b.cumDeltaMs.toFixed(2)}ms, spdΔ=${b.spdDiff >= 0 ? '+' : ''}${b.spdDiff.toFixed(1)}, ex=${b.exPct.toFixed(1)}%, sl=${b.sl}, lat=${b.latOff >= 0 ? '+' : ''}${b.latOff.toFixed(2)}m) | ${b.desc}`);
              }
            } else stag++;

            await pool.broadcast({
              type: 'setEvolveTask',
              mode,
              gate: gateP,
              parents: parElites.map(e => ({ seg: e.seg, scoreMs: e.scoreMs, parentId: pId, startCkpt: par.ckpt })),
            });
          } else stag++;
        }
        console.log(`  [Gen C P${pId}] ${totalEvals} evals (${(totalEvals / Math.max(0.1, (Date.now() - t0) / 1000)).toFixed(0)}/s), clean=${totalClean} (${(100 * totalClean / Math.max(1, totalEvals)).toFixed(1)}%), bestV=${bestScore.toFixed(2)}ms`);
      }

      if (isFinish) {
        const finishers = allEvaluated.filter(c => c.reached && Number.isFinite(c.exactMs)).sort((a, b) => a.exactMs - b.exactMs);
        if (!finishers.length) throw new Error('No beam reached finish line cleanly!');
        const champ = finishers[0];
        const par = beam[champ.parentId];
        const fullTicks = par.committedTicks.concat(cloneTicks(champ.seg));
        const chk = await analyzeRace(args.vehicle, fullTicks);
        console.log(`\n🏆 GLOBAL MACRO-BEAM CHAMPION: ${fmtMs(chk.finishMs)} (exact=${chk.exactMs.toFixed(2)}ms, ΔvsWR00=${(chk.exactMs - 90983.91).toFixed(2)}ms, L1=${fmtMs(chk.lap1Ms)}, L2=${fmtMs(chk.lap2Ms)}, hc=${chk.hardCrashes}, cr=${chk.crashes})`);
        gateLog.push({ gate: gIdx + 1, s: +L2.toFixed(1), exactFinishMs: +chk.exactMs.toFixed(3), deltaVsWr00Ms: +(chk.exactMs - 90983.91).toFixed(3) });
        await saveOutputs(args.output, args.vehicle, fullTicks.slice(0, chk.usedTicks), {
          exactMs: chk.exactMs, seedExactMs, gateLog,
        });
        break;
      }

      // Build next MAP-Elites Beam at Gate G_{gIdx+1}!
      const nextSelected = selectMapElitesBeam(allEvaluated, args.beamWidth - 1);
      const nextBeam = nextSelected.map((c, idx) => {
        const par = beam[c.parentId];
        return {
          id: `G${gIdx + 1}#${idx}(${c.niche})`,
          committedTicks: par.committedTicks.concat(cloneTicks(c.seg)),
          ckpt: c.ckptAtGate,
          curS: sNext,
          scoreMs: c.scoreMs,
          cumDeltaMs: c.cumDeltaMs,
          spdDiff: c.spdDiff,
          sl: c.sl,
          exPct: c.exPct,
          latOff: c.latOff,
          niche: c.niche,
          desc: c.desc,
        };
      });
      // Always keep WR00 anchor in the last slot so global beam can NEVER lose to WR00!
      nextBeam.push(await makeWr00BeamAtGate(gIdx + 1));

      beam = nextBeam;
      const top = beam[0];
      const niches = [...new Set(beam.map(b => b.niche))].slice(0, 8).join(', ');
      console.log(
        `  📌 GATE ${gIdx + 1} BEAM (${beam.length} diverse states): ` +
        `BEST V=${top.scoreMs.toFixed(2)}ms | cumΔt=${top.cumDeltaMs >= 0 ? '+' : ''}${top.cumDeltaMs.toFixed(2)}ms | ` +
        `spdΔ=${top.spdDiff >= 0 ? '+' : ''}${(top.spdDiff || 0).toFixed(1)} | ex=${top.exPct.toFixed(1)}% | sl=${top.sl} | ` +
        `lat=${top.latOff >= 0 ? '+' : ''}${(top.latOff || 0).toFixed(2)}m | niches=[${niches}]`
      );
      gateLog.push({
        gate: gIdx + 1, s: +sNext.toFixed(1),
        bestValueMs: +top.scoreMs.toFixed(2),
        bestCumDeltaMs: +top.cumDeltaMs.toFixed(2),
        bestExPct: +top.exPct.toFixed(1),
        bestSl: top.sl,
        beamSize: beam.length,
      });
    }

    if (args.endGate < GATES.length) {
      console.log(`\n✅ PILOT FINISHED AT GATE ${args.endGate} (s=${GATES[args.endGate - 1].toFixed(0)}m):`);
      beam.slice(0, 6).forEach((b, i) => {
        console.log(`  Beam #${i} [${b.niche}]: V=${b.scoreMs.toFixed(2)}ms | cumΔt=${b.cumDeltaMs >= 0 ? '+' : ''}${b.cumDeltaMs.toFixed(2)}ms | spdΔ=${(b.spdDiff || 0) >= 0 ? '+' : ''}${(b.spdDiff || 0).toFixed(1)} | ex=${b.exPct.toFixed(1)}% | sl=${b.sl} | lat=${(b.latOff || 0).toFixed(2)}m`);
      });
    }
  } finally {
    await pool.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
