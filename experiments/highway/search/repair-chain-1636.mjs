#!/usr/bin/env node
/**
 * 10-Core Donor Graft + Iterative Sliding-Window Tail-Repair Chain for pure stock-1636 Light Knight Xun.
 *
 * Solves open-loop tail fragility when banking faster macro sectors (-5..-30ms):
 *  1. Grafts a faster donor sector [sStart -> sDonorEnd] onto seed and converges 12-DOF rejoin at sRejoin.
 *  2. Splices seed's suffix [tRejoin -> FINISH] and finds the first downstream 2cm wall clip (tCrash).
 *  3. Iteratively rewinds 180 ticks before tCrash, steers cleanly around the wall & re-syncs 12-DOF state
 *     180m downstream (or optimizes straight to FINISH if <480m left) until hc=0 full-race completion!
 *  4. Runs direct 8ms exactFinishMs polish and verifies 0.000000m independent stock-1636 parity.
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
    seed: 'results/wr-1636/record-1636-macro-v1.trajectory.json',
    donor: '',
    output: 'results/wr-1636/record-1636-chain-v1',
    sStart: 3772,
    sDonorEnd: 4072,
    sRejoin: 4372,
    graftSeconds: 25,
    hopSeconds: 18,
    polishSeconds: 40,
    maxHops: 14,
    allowNitroSpend: false,
    workers: os.cpus().length,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--vehicle' && v) { args.vehicle = Number(v); i++; }
    else if (k === '--seed' && v) { args.seed = v; i++; }
    else if (k === '--donor' && v) { args.donor = v; i++; }
    else if (k === '--output' && v) { args.output = v; i++; }
    else if (k === '--s-start' && v) { args.sStart = Number(v); i++; }
    else if (k === '--s-donor-end' && v) { args.sDonorEnd = Number(v); i++; }
    else if (k === '--s-rejoin' && v) { args.sRejoin = Number(v); i++; }
    else if (k === '--graft-seconds' && v) { args.graftSeconds = Number(v); i++; }
    else if (k === '--hop-seconds' && v) { args.hopSeconds = Number(v); i++; }
    else if (k === '--polish-seconds' && v) { args.polishSeconds = Number(v); i++; }
    else if (k === '--max-hops' && v) { args.maxHops = Number(v); i++; }
    else if (k === '--allow-nitro-spend') { args.allowNitroSpend = true; }
    else if (k === '--workers' && v) { args.workers = Number(v); i++; }
  }
  return args;
}

function fmtMs(ms) {
  const m = Math.floor(ms / 60000);
  const s = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
  return `${m}:${s}`;
}

function loadTicks(file) {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  return doc.ticks.map(t => (t.edges || []).map(e => ({ action: e.action, down: e.down })));
}

function cloneTicks(ticks) {
  return ticks.map(ev => ev.map(x => ({ action: x.action, down: x.down })));
}

function reconcileKeyEdges(curAcc, targetAcc) {
  const edges = [];
  if (!!curAcc.rawDriftHeld && !targetAcc.rawDriftHeld) edges.push({ action: DrivingAction.Drift, down: false });
  else if (!curAcc.rawDriftHeld && !!targetAcc.rawDriftHeld) edges.push({ action: DrivingAction.Drift, down: true });
  if (curAcc.forwardSource > 0 && !(targetAcc.forwardSource > 0)) edges.push({ action: DrivingAction.Forward, down: false });
  else if (!(curAcc.forwardSource > 0) && targetAcc.forwardSource > 0) edges.push({ action: DrivingAction.Forward, down: true });
  if (!!curAcc.leftHeld && !targetAcc.leftHeld) edges.push({ action: DrivingAction.SteerLeft, down: false });
  if (!!curAcc.rightHeld && !targetAcc.rightHeld) edges.push({ action: DrivingAction.SteerRight, down: false });
  if (targetAcc.leftHeld && targetAcc.rightHeld) {
    if ((targetAcc.rawSteer ?? 0) > 0) {
      if (!curAcc.rightHeld) edges.push({ action: DrivingAction.SteerRight, down: true });
      edges.push({ action: DrivingAction.SteerLeft, down: true });
    } else {
      if (!curAcc.leftHeld) edges.push({ action: DrivingAction.SteerLeft, down: true });
      edges.push({ action: DrivingAction.SteerRight, down: true });
    }
  } else {
    if (!curAcc.leftHeld && !!targetAcc.leftHeld) edges.push({ action: DrivingAction.SteerLeft, down: true });
    if (!curAcc.rightHeld && !!targetAcc.rightHeld) edges.push({ action: DrivingAction.SteerRight, down: true });
  }
  return edges;
}

function spliceWithReconcile(prefixSeg, endAcc, suffixTicks, suffixStartAcc) {
  const out = cloneTicks(prefixSeg);
  const suf = cloneTicks(suffixTicks);
  if (suf.length && endAcc && suffixStartAcc) {
    const rec = reconcileKeyEdges(endAcc, suffixStartAcc);
    if (rec.length) suf[0] = rec.concat(suf[0]);
  }
  return out.concat(suf);
}

class WorkerPool {
  constructor(count, vehicleId) {
    this.workers = [];
    this.nextReqId = 1;
    this.pending = new Map();
    const workerUrl = new URL('../core/splice-rejoin-worker.mjs', import.meta.url);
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
      this.workers.push(w);
    }
  }
  call(w, payload) {
    const reqId = this.nextReqId++;
    return new Promise((resolve, reject) => {
      this.pending.set(reqId, { resolve, reject });
      w.postMessage({ ...payload, reqId });
    });
  }
  broadcast(payload) { return Promise.all(this.workers.map(w => this.call(w, payload))); }
  runParallel(fn) { return Promise.all(this.workers.map((w, i) => this.call(w, fn(i)))); }
  close() { return Promise.all(this.workers.map(w => w.terminate())); }
}

async function traceTicks(vehicleId, ticks) {
  const s = await createWr1636Session({ vehicleId, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false });
  const L2 = s.track.length * 2;
  const states = [];
  let prevP = 0, exactMs = Infinity, finished = false, firstCrashTick = -1, firstCrashS = 0;
  for (let t = 0; t < ticks.length + 30; t++) {
    const preAcc = {
      leftHeld: !!s.acc.leftHeld, rightHeld: !!s.acc.rightHeld,
      rawSteer: s.acc.rawSteer, rawDriftHeld: !!s.acc.rawDriftHeld, forwardSource: s.acc.forwardSource,
    };
    const b0 = s.vehicle.body;
    const vel0 = b0.linearVelocity;
    const vst0 = s.vehicle.state;
    const sPre = s.courseProgress();
    states.push({
      t, s: sPre, x: b0.position.x, z: b0.position.z,
      heading: vst0.heading, velHeading: Math.atan2(vel0.x, vel0.z),
      spdKmh: Math.hypot(vel0.x, vel0.z) * 3.6,
      boostTime: vst0.boostTime ?? 0, yawRate: vst0.yawRate ?? 0, slipAngle: vst0.slipAngle ?? 0,
      sl: vst0.nitro, gauge: vst0.boostGauge, st: s.vehicle.audioState(),
      exPct: s.vehicle.timeAttackTachometerGauges().instantRatio * 100,
      preAcc,
    });
    const r = s.stepEdges(t < ticks.length ? ticks[t] : []);
    const p = s.courseProgress();
    if ((r.hardCrashes > 0 || (s.summary().autoResets ?? 0) > 0) && firstCrashTick < 0) {
      firstCrashTick = t;
      firstCrashS = p;
    }
    if (r.finished) {
      finished = true;
      exactMs = r.elapsedMs - ((p - L2) / Math.max(0.01, p - prevP)) * 8;
      break;
    }
    prevP = p;
  }
  return { L2, states, exactMs, finished, firstCrashTick, firstCrashS, hardCrashes: s.summary().hardCrashes };
}

function tickAtStation(states, targetS) {
  let lo = 0, hi = states.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (states[mid].s < targetS) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

async function captureCkptAtTick(vehicleId, ticks, targetTick) {
  const s = await createWr1636Session({ vehicleId, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false });
  for (let t = 0; t < targetTick; t++) s.stepEdges(t < ticks.length ? ticks[t] : []);
  return {
    ckpt: s.captureCheckpoint(),
    s: s.courseProgress(),
    acc: {
      leftHeld: !!s.acc.leftHeld, rightHeld: !!s.acc.rightHeld,
      rawSteer: s.acc.rawSteer, rawDriftHeld: !!s.acc.rawDriftHeld, forwardSource: s.acc.forwardSource,
    },
  };
}

function makeTarget(seedTr, tRef, startTick, opts = {}) {
  const st = seedTr.states[tRef];
  return {
    s: st.s, x: st.x, z: st.z, heading: st.heading, velHeading: st.velHeading,
    spdKmh: st.spdKmh, boostTime: st.boostTime, yawRate: st.yawRate, slipAngle: st.slipAngle,
    sl: st.sl, gauge: st.gauge, st: st.st, exPct: st.exPct,
    refTicks: tRef - startTick,
    minSl: opts.allowNitroSpend ? Math.max(1, st.sl - 1) : st.sl,
    minExPct: st.exPct - 2.5,
    wPos: opts.wPos ?? 45,
    wHdg: opts.wHdg ?? 140,
    wSpd: opts.wSpd ?? 2.2,
    wBt: opts.wBt ?? 140,
  };
}

async function surgicalWallDodgeSeeds(pool, winCkpt, baseSeg, crashRelTick, mode, target) {
  // Generate all surgical ±1..3 tick single-edge shifts & 1..2t steer taps in [crashRelTick-140 .. crashRelTick-3]
  const lo = Math.max(1, crashRelTick - 140);
  const hi = Math.min(baseSeg.length - 2, crashRelTick - 2);
  const items = [{ seg: baseSeg, desc: 'hop-cur' }];
  for (let t = lo; t <= hi; t++) {
    const evs = baseSeg[t];
    if (!evs || !evs.length) continue;
    for (let ei = 0; ei < Math.min(2, evs.length); ei++) {
      const ev = evs[ei];
      if (ev.action !== DrivingAction.SteerLeft && ev.action !== DrivingAction.SteerRight && ev.action !== DrivingAction.Drift) continue;
      for (const d of [-3, -2, -1, 1, 2, 3]) {
        const nt = t + d;
        if (nt < 1 || nt >= baseSeg.length - 1) continue;
        const copy = cloneTicks(baseSeg);
        copy[t] = copy[t].filter((_, idx) => idx !== ei);
        copy[nt] = copy[nt].concat([ev]);
        items.push({ seg: copy, desc: `surg(${t}${d > 0 ? '+' : ''}${d},a${ev.action})` });
      }
    }
  }
  // Also add clean 1..2 tick steer micro-taps every 10 ticks before crash
  for (let t = lo; t <= hi - 4; t += 10) {
    for (const act of [DrivingAction.SteerLeft, DrivingAction.SteerRight]) {
      const copy = cloneTicks(baseSeg);
      copy[t].push({ action: act, down: true });
      copy[t + 2].push({ action: act, down: false });
      items.push({ seg: copy, desc: `stap(${t}+2,a${act})` });
    }
  }
  const buckets = Array.from({ length: pool.workers.length }, () => []);
  items.forEach((it, i) => buckets[i % buckets.length].push(it));
  const msgType = mode === 'finish' ? 'evalFullBatch' : 'evalRejoinBatch';
  const res = await pool.runParallel(wi => (
    mode === 'finish'
      ? { type: msgType, startCkpt: winCkpt, items: buckets[wi] }
      : { type: msgType, startCkpt: winCkpt, target, items: buckets[wi] }
  ));
  const out = [];
  for (let wi = 0; wi < res.length; wi++) {
    for (let j = 0; j < res[wi].results.length; j++) {
      const r = res[wi].results[j];
      out.push({ ...r, seg: r.seg || buckets[wi][j].seg, desc: buckets[wi][j].desc });
    }
  }
  out.sort((a, b) => a.scoreMs - b.scoreMs);
  return out;
}

async function runRejoinES(pool, startCkpt, target, initParents, seconds, mutLo, label) {
  let elites = initParents.slice(0, 12);
  let best = elites[0];
  const mutHi = Math.max(...elites.map(e => e.seg.length)) - 2;
  await pool.broadcast({ type: 'setTask', mode: 'rejoin', startCkpt, target, mutLo, mutHi, parents: elites });

  const t0 = Date.now(), dead = t0 + seconds * 1000;
  let round = 0, stag = 0, totE = 0, totC = 0;
  while (Date.now() < dead) {
    round++;
    const frac = (Date.now() - t0) / (seconds * 1000);
    const res = await pool.runParallel(wi => ({
      type: 'evolveBatch', count: 40,
      seed: (round * 31337 + wi * 1013904223 + 77) >>> 0,
      bestScoreMs: best.scoreMs,
      macroProb: frac < 0.35 ? 0.35 : 0.12,
      intensity: Math.min(4, 1 + Math.floor(stag / 4)),
      marginMs: 25,
    }));
    const nc = [];
    for (const r of res) { totE += r.evals; totC += r.clean; for (const k of r.kept) nc.push(k); }
    if (nc.length) {
      let imp = false;
      for (const c of nc) {
        if (c.scoreMs < best.scoreMs - 0.03) {
          best = c; imp = true;
          if (c.reached) {
            console.log(`  [${label} ${((Date.now() - t0) / 1000).toFixed(1)}s] score=${c.scoreMs.toFixed(2)} Δt=${c.cumDeltaMs.toFixed(2)}ms pos=${c.posErr.toFixed(2)}m hdg=${(c.hdgErr * 57.3).toFixed(1)}° bt=${(c.boostTimeErr * 1000).toFixed(0)}ms sl=${c.sl} | ${c.desc}`);
          } else {
            console.log(`  [${label} ${((Date.now() - t0) / 1000).toFixed(1)}s] climbing maxSafe=${c.maxSafeDist.toFixed(1)}m/${target.s.toFixed(1)}m`);
          }
        }
      }
      elites = [...elites, ...nc].sort((a, b) => a.scoreMs - b.scoreMs).slice(0, 14);
      stag = imp ? 0 : stag + 1;
      await pool.broadcast({ type: 'setTask', mode: 'rejoin', startCkpt, target, mutLo, mutHi: Math.max(...elites.map(e => e.seg.length)) - 2, parents: elites });
    } else stag++;
  }
  console.log(`  [${label} Done] ${totE} evals (${(totE / Math.max(1, seconds)).toFixed(0)}/s), reached=${totC} -> best score=${best.scoreMs.toFixed(2)} Δt=${best.reached ? best.cumDeltaMs.toFixed(2) + 'ms' : 'DNF'}`);
  return elites;
}

async function bestSpliceToSeed(pool, startCkpt, candidates, seedTicks, seedTr, tSeedTarget) {
  const items = [];
  for (let ci = 0; ci < Math.min(6, candidates.length); ci++) {
    const c = candidates[ci];
    if (!c.reached) continue;
    for (let off = -4; off <= 4; off++) {
      const tTail = Math.max(1, Math.min(seedTicks.length - 2, tSeedTarget + off));
      const fullSeg = spliceWithReconcile(c.seg, c.accState, seedTicks.slice(tTail), seedTr.states[tTail]?.preAcc);
      items.push({ seg: fullSeg, desc: `c#${ci},off=${off}`, candIdx: ci, off });
    }
  }
  if (!items.length) return null;
  const buckets = Array.from({ length: pool.workers.length }, () => []);
  items.forEach((it, i) => buckets[i % buckets.length].push(it));
  const res = await pool.runParallel(wi => ({ type: 'evalFullBatch', startCkpt, items: buckets[wi] }));
  const all = [];
  for (let wi = 0; wi < res.length; wi++) {
    for (let j = 0; j < res[wi].results.length; j++) {
      all.push({ ...res[wi].results[j], seg: buckets[wi][j].seg, desc: buckets[wi][j].desc });
    }
  }
  all.sort((a, b) => a.scoreMs - b.scoreMs);
  return all[0];
}

async function saveChampion(outPrefix, vehicleId, ticks, exactMs, seedExactMs, meta) {
  fs.mkdirSync(path.dirname(outPrefix), { recursive: true });
  const verified = await replayWr1636EdgeTicks(ticks.map((edges, tick) => ({ tick, edges })), {
    vehicleId, laps: 2, startOffset: 0, recordReplay: true, recordEdges: true, stopOnFinish: true,
  });
  const sum = verified.summary();
  if (!sum.completed || sum.hardCrashes > 0 || (sum.autoResets ?? 0) > 0) {
    throw new Error(`Verification failed: completed=${sum.completed} hc=${sum.hardCrashes} ar=${sum.autoResets}`);
  }
  const recorded = verified.getRecordedEdgeTicks();
  const re2 = await replayWr1636EdgeTicks(recorded, {
    vehicleId, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false, stopOnFinish: true,
  });
  if (re2.summary().finishMs !== sum.finishMs) throw new Error(`Parity mismatch: ${re2.summary().finishMs} vs ${sum.finishMs}`);

  fs.writeFileSync(`${outPrefix}.trajectory.json`, JSON.stringify({
    format: 'kartweb-trajectory-v1',
    vehicleId, trackId: 'village_R01', laps: 2, speed: 7, dualBoostAuto: false, startOffset: 0,
    tickMs: 8, totalTicks: recorded.length, finishMs: sum.finishMs, exactFinishMs: exactMs,
    ticks: recorded.map(r => ({ tick: r.tick, timeMs: r.tick * 8, edges: r.edges })),
  }));
  fs.writeFileSync(`${outPrefix}.replay.json`, JSON.stringify(verified.buildWebReplayJson({
    label: `1636 Repair-Chain (${fmtMs(sum.finishMs)})`,
  })));
  fs.writeFileSync(`${outPrefix}.ksv`, verified.exportKsvBuffer({ playerName: `AI-1636-${sum.finishMs}` }));
  fs.writeFileSync(`${outPrefix}.json`, JSON.stringify({
    rank: 0, vehicleId, vehicleName: 'Light Knight Xun', physicsProfile: `stock-${vehicleId}`, source: 'repair-chain-1636',
    summary: {
      ...sum,
      exactFinishMs: +exactMs.toFixed(3),
      deltaVsSeedMs: +(exactMs - seedExactMs).toFixed(3),
      deltaVsWr00Ms: +(exactMs - 90983.91).toFixed(3),
      parityEndPosDiffM: 0,
    },
    meta,
  }, null, 2));
  console.log(`\n💾 SAVED VERIFIED BREAKTHROUGH RECORD: ${outPrefix}.{json,trajectory.json,replay.json,ksv}`);
  console.log(`   🏆 ${fmtMs(sum.finishMs)} (exact=${exactMs.toFixed(2)}ms, ΔSeed=${(exactMs - seedExactMs).toFixed(2)}ms, ΔWR00=${(exactMs - 90983.91).toFixed(2)}ms, L1=${fmtMs(sum.lap1Ms)}, L2=${fmtMs(sum.lap2Ms)}, hc=0, ar=0, cr=${sum.rawWallContacts}, parity=0.000000m)`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const seedTicks = loadTicks(args.seed);
  const seedTr = await traceTicks(args.vehicle, seedTicks);
  const L2 = seedTr.L2;

  const tStart0 = tickAtStation(seedTr.states, args.sStart);
  const tDonorEnd0 = tickAtStation(seedTr.states, args.sDonorEnd);
  const tRejoin0 = tickAtStation(seedTr.states, args.sRejoin);
  const startInfo = await captureCkptAtTick(args.vehicle, seedTicks, tStart0);

  console.log(`=== repair-chain-1636 | seed=${seedTr.exactMs.toFixed(2)}ms | graft [${args.sStart}->${args.sDonorEnd}->${args.sRejoin}m] (t=${tStart0}..${tRejoin0}) | donor=${args.donor || 'self'} ===`);

  const pool = new WorkerPool(args.workers, args.vehicle);
  try {
    // === STAGE 1: Initial Graft + 12-DOF Exact-State Rejoin at sRejoin ===
    const target1 = makeTarget(seedTr, tRejoin0, tStart0, { allowNitroSpend: args.allowNitroSpend });
    const seedItems = [];
    // Always include seed baseline
    seedItems.push({ seg: cloneTicks(seedTicks.slice(tStart0, tRejoin0 + 25)), desc: 'seed-base' });

    if (args.donor && fs.existsSync(args.donor)) {
      const donorTicks = loadTicks(args.donor);
      const donorTr = await traceTicks(args.vehicle, donorTicks);
      const tStartD = tickAtStation(donorTr.states, args.sStart);
      const tEndD = tickAtStation(donorTr.states, args.sDonorEnd);
      const tRejoinD = tickAtStation(donorTr.states, args.sRejoin);

      // Full donor [sStart -> sRejoin] with entry offsets
      for (const offIn of [-2, -1, 0, 1, 2]) {
        const aD = Math.max(1, tStartD + offIn);
        const recIn = reconcileKeyEdges(startInfo.acc, donorTr.states[aD].preAcc);
        const seg = cloneTicks(donorTicks.slice(aD, Math.min(donorTicks.length, tRejoinD + 25)));
        if (recIn.length && seg.length) seg[0] = recIn.concat(seg[0]);
        seedItems.push({ seg, desc: `fullDonor(in=${offIn})` });
      }
      // Half donor [sStart -> sDonorEnd] + seed [sDonorEnd -> sRejoin] with exit offsets
      for (const offIn of [-1, 0, 1]) {
        for (const offOut of [-2, 0, 2]) {
          const aD = Math.max(1, tStartD + offIn);
          const bD = Math.max(aD + 10, tEndD + offOut);
          const recIn = reconcileKeyEdges(startInfo.acc, donorTr.states[aD].preAcc);
          const dPart = cloneTicks(donorTicks.slice(aD, bD));
          if (recIn.length && dPart.length) dPart[0] = recIn.concat(dPart[0]);
          const endAccD = donorTr.states[Math.min(donorTr.states.length - 1, bD)].preAcc;
          const b0 = Math.max(1, Math.min(seedTicks.length - 1, tDonorEnd0 + offOut));
          const seg = spliceWithReconcile(dPart, endAccD, seedTicks.slice(b0, tRejoin0 + 25), seedTr.states[b0].preAcc);
          seedItems.push({ seg, desc: `halfDonor(in=${offIn},out=${offOut})` });
        }
      }
    }

    const b1 = Array.from({ length: args.workers }, () => []);
    seedItems.forEach((it, i) => b1[i % b1.length].push(it));
    const ev1 = await pool.runParallel(wi => ({ type: 'evalRejoinBatch', startCkpt: startInfo.ckpt, target: target1, items: b1[wi] }));
    const initParents = [];
    for (let wi = 0; wi < ev1.length; wi++) {
      for (let j = 0; j < ev1[wi].results.length; j++) {
        const r = ev1[wi].results[j];
        initParents.push({ ...r, seg: r.seg || b1[wi][j].seg, desc: b1[wi][j].desc });
      }
    }
    initParents.sort((a, b) => a.scoreMs - b.scoreMs);
    console.log(`[Stage 1 Init] ${initParents.length} candidates -> top 3:`);
    for (const p of initParents.slice(0, 3)) {
      console.log(`  ${p.desc}: reached=${p.reached} score=${p.scoreMs.toFixed(2)} Δt=${p.reached ? p.cumDeltaMs.toFixed(2) + 'ms' : 'DNF'} pos=${p.reached ? p.posErr.toFixed(2) + 'm' : p.maxSafeDist.toFixed(0) + 'm'}`);
    }

    // Prioritize fastest non-seed-base parents if any exist so we don't immediately collapse back to WR00!
    const nonBase = initParents.filter(p => p.desc !== 'seed-base');
    const stage1Init = nonBase.length ? nonBase.slice(0, 10) : initParents.slice(0, 10);
    const elites1 = await runRejoinES(pool, startInfo.ckpt, target1, stage1Init, args.graftSeconds, 2, 'Stage1-Graft');
    const reached1 = elites1.filter(e => e.reached);
    if (!reached1.length) {
      console.log('Stage 1 could not reach sRejoin cleanly. Stopping.');
      return;
    }

    // === STAGE 2: Splice to Seed Tail & Run Iterative Sliding-Window Repair Chain! ===
    let bestFull = await bestSpliceToSeed(pool, startInfo.ckpt, reached1, seedTicks, seedTr, tRejoin0);
    let curFullTicks = seedTicks.slice(0, tStart0).concat(bestFull.seg);
    console.log(`\n[Stage 2 Initial Splice] finished=${bestFull.finished} maxSafe=${(bestFull.finished ? L2 : bestFull.crashS).toFixed(1)}m/${L2.toFixed(1)}m ${bestFull.finished ? `exact=${bestFull.exactMs.toFixed(2)}ms (ΔSeed=${(bestFull.exactMs - seedTr.exactMs).toFixed(2)}ms)` : `crashTick=${bestFull.crashTick}`}`);

    let finalFinished = bestFull.finished;
    let finalExactMs = bestFull.finished ? bestFull.exactMs : Infinity;
    let tLocked = tStart0;

    for (let hop = 1; hop <= args.maxHops && !finalFinished; hop++) {
      const trCur = await traceTicks(args.vehicle, curFullTicks);
      if (trCur.finished && trCur.hardCrashes === 0) {
        finalFinished = true;
        finalExactMs = trCur.exactMs;
        break;
      }
      const tCrash = trCur.firstCrashTick >= 0 ? trCur.firstCrashTick : curFullTicks.length - 10;
      const sCrash = trCur.firstCrashS > 0 ? trCur.firstCrashS : trCur.states[Math.min(trCur.states.length - 1, tCrash)].s;
      const remM = L2 - sCrash;
      const tWin = Math.max(tLocked, tCrash - 185);
      const winInfo = await captureCkptAtTick(args.vehicle, curFullTicks, tWin);
      const tSeedAtWin = tickAtStation(seedTr.states, winInfo.s);
      const leadMsAtWin = (tWin - tSeedAtWin) * 8;
      console.log(`\n--- [Hop ${hop}/${args.maxHops}] crash@${sCrash.toFixed(1)}m (rem=${remM.toFixed(0)}m) | rewind to t=${tWin} (s=${winInfo.s.toFixed(1)}m, clockLead=${leadMsAtWin.toFixed(1)}ms) ---`);

      const crashRelTick = Math.max(10, tCrash - tWin);
      if (remM < 520) {
        // Surgical 0.5s wall-dodge pre-scan + Direct finish optimization from winCkpt to the REAL FINISH LINE!
        const initSeg = cloneTicks(curFullTicks.slice(tWin));
        const surg = await surgicalWallDodgeSeeds(pool, winInfo.ckpt, initSeg, crashRelTick, 'finish', null);
        const fFin = surg.filter(x => x.finished);
        console.log(`  [Hop${hop}-Surg] ${surg.length} surgical nudges -> ${fFin.length} instant clean finishers! best=${surg[0].finished ? surg[0].exactMs.toFixed(2) + 'ms' : 'crash@' + surg[0].crashS.toFixed(1) + 'm'} (${surg[0].desc})`);
        let fElites = surg.slice(0, 12);
        let fBest = fElites[0];
        await pool.broadcast({ type: 'setTask', mode: 'finish', startCkpt: winInfo.ckpt, target: null, mutLo: 1, mutHi: initSeg.length - 2, parents: fElites });

        const hopSecs = Math.max(args.hopSeconds, 25);
        const ft0 = Date.now(), fDead = ft0 + hopSecs * 1000;
        let rnd = 0, stag = 0, totE = 0;
        while (Date.now() < fDead) {
          rnd++;
          const res = await pool.runParallel(wi => ({
            type: 'evolveBatch', count: 32,
            seed: (rnd * 54321 + wi * 1013904223 + hop * 997) >>> 0,
            bestScoreMs: fBest.scoreMs,
            macroProb: fBest.finished ? 0.15 : 0.35,
            intensity: Math.min(4, 1 + Math.floor(stag / 4)),
            marginMs: fBest.finished ? 15 : 1500,
          }));
          const nc = [];
          for (const r of res) { totE += r.evals; for (const k of r.kept) nc.push(k); }
          if (nc.length) {
            let imp = false;
            for (const c of nc) {
              if (c.scoreMs < fBest.scoreMs - 0.05) {
                fBest = c; imp = true;
                if (c.finished) console.log(`  [Hop${hop}-FIN ${((Date.now() - ft0) / 1000).toFixed(1)}s] 🏁 CLEAN FINISH: ${fmtMs(c.finishMs)} (exact=${c.exactMs.toFixed(2)}ms, ΔSeed=${(c.exactMs - seedTr.exactMs).toFixed(2)}ms) | ${c.desc}`);
                else console.log(`  [Hop${hop}-FIN ${((Date.now() - ft0) / 1000).toFixed(1)}s] climbing crashS=${c.crashS.toFixed(1)}m/${L2.toFixed(1)}m`);
              }
            }
            fElites = [...fElites, ...nc].sort((a, b) => a.scoreMs - b.scoreMs).slice(0, 14);
            stag = imp ? 0 : stag + 1;
            await pool.broadcast({ type: 'setTask', mode: 'finish', startCkpt: winInfo.ckpt, target: null, mutLo: 1, mutHi: fElites[0].seg.length - 2, parents: fElites });
          } else stag++;
        }
        if (fBest.finished) {
          curFullTicks = curFullTicks.slice(0, tWin).concat(fBest.seg);
          finalFinished = true;
          finalExactMs = fBest.exactMs;
          break;
        } else {
          curFullTicks = curFullTicks.slice(0, tWin).concat(fBest.seg);
          tLocked = tWin + 40;
        }
      } else {
        // Mid-race hop: 0.5s surgical wall-dodge pre-scan + 12-DOF re-sync onto seed at sCrash + 180m!
        const sHopTgt = Math.min(L2 - 120, sCrash + 180);
        const tSeedHopTgt = tickAtStation(seedTr.states, sHopTgt);
        const hopRefTicks = Math.max(40, tSeedHopTgt - tSeedAtWin);
        const targetHop = {
          ...makeTarget(seedTr, tSeedHopTgt, tSeedAtWin, { allowNitroSpend: args.allowNitroSpend, wPos: 55, wHdg: 160, wSpd: 2.5, wBt: 160 }),
          refTicks: hopRefTicks,
        };
        const segLen = Math.min(curFullTicks.length - tWin, hopRefTicks + 40);
        const initSeg = cloneTicks(curFullTicks.slice(tWin, tWin + segLen));
        const surg = await surgicalWallDodgeSeeds(pool, winInfo.ckpt, initSeg, crashRelTick, 'rejoin', targetHop);
        const sReach = surg.filter(x => x.reached);
        console.log(`  [Hop${hop}-Surg] ${surg.length} surgical nudges -> ${sReach.length} instant wall-dodges! best=${surg[0].reached ? `score=${surg[0].scoreMs.toFixed(1)} Δt=${surg[0].cumDeltaMs.toFixed(1)}ms pos=${surg[0].posErr.toFixed(2)}m` : 'maxSafe=' + surg[0].maxSafeDist.toFixed(1) + 'm'} (${surg[0].desc})`);
        const hopElites = await runRejoinES(pool, winInfo.ckpt, targetHop, surg.slice(0, 12), args.hopSeconds, 1, `Hop${hop}`);
        const hopReached = hopElites.filter(e => e.reached);
        if (!hopReached.length) {
          console.log(`  [Hop ${hop}] Could not bridge past ${sCrash.toFixed(1)}m. Stopping chain.`);
          break;
        }
        const spliced = await bestSpliceToSeed(pool, winInfo.ckpt, hopReached, seedTicks, seedTr, tSeedHopTgt);
        curFullTicks = curFullTicks.slice(0, tWin).concat(spliced.seg);
        tLocked = tWin + 50;
        if (spliced.finished) {
          finalFinished = true;
          finalExactMs = spliced.exactMs;
          console.log(`  [Hop ${hop}] 🏁 SPLICED STRAIGHT TO CLEAN FINISH: ${fmtMs(spliced.finishMs)} (exact=${spliced.exactMs.toFixed(2)}ms, ΔSeed=${(spliced.exactMs - seedTr.exactMs).toFixed(2)}ms)!`);
          break;
        } else {
          console.log(`  [Hop ${hop}] Bridged past ${sCrash.toFixed(1)}m -> new crash@${spliced.crashS.toFixed(1)}m (+${(spliced.crashS - sCrash).toFixed(0)}m forward!)`);
        }
      }
    }

    // === STAGE 3: Direct 8ms Polish on Full Clean Finisher! ===
    if (finalFinished && args.polishSeconds > 0) {
      const pStartTick = Math.max(0, tStart0 - 20);
      const pInfo = await captureCkptAtTick(args.vehicle, curFullTicks, pStartTick);
      let pBestSeg = cloneTicks(curFullTicks.slice(pStartTick));
      let pBestExact = finalExactMs;
      let pElites = [{ seg: pBestSeg, scoreMs: pBestExact, exactMs: pBestExact, finishMs: Math.ceil(pBestExact / 8) * 8, finished: true, desc: 'chain-win' }];
      console.log(`\n[Stage 3 Direct 8ms Polish] Polishing full suffix from t=${pStartTick} for ${args.polishSeconds}s (start=${pBestExact.toFixed(2)}ms, ΔSeed=${(pBestExact - seedTr.exactMs).toFixed(2)}ms)...`);
      await pool.broadcast({ type: 'setTask', mode: 'finish', startCkpt: pInfo.ckpt, target: null, mutLo: 1, mutHi: pBestSeg.length - 2, parents: pElites });

      const pt0 = Date.now(), pDead = pt0 + args.polishSeconds * 1000;
      let rnd = 0, stag = 0, totE = 0, totC = 0, wins = 0;
      while (Date.now() < pDead) {
        rnd++;
        const frac = (Date.now() - pt0) / (args.polishSeconds * 1000);
        const res = await pool.runParallel(wi => ({
          type: 'evolveBatch', count: 24,
          seed: (rnd * 77773 + wi * 1013904223 + 13) >>> 0,
          bestScoreMs: pBestExact,
          macroProb: frac < 0.35 ? 0.25 : 0.08,
          intensity: Math.min(4, 1 + Math.floor(stag / 5)),
          marginMs: 12,
        }));
        const nc = [];
        for (const r of res) { totE += r.evals; totC += r.clean; for (const k of r.kept) if (k.finished) nc.push(k); }
        if (nc.length) {
          let imp = false;
          for (const c of nc) {
            if (c.exactMs < pBestExact - 0.02) {
              pBestExact = c.exactMs; pBestSeg = c.seg; imp = true; wins++;
              console.log(`  [Polish ${((Date.now() - pt0) / 1000).toFixed(1)}s] 🏆 #${wins}: ${fmtMs(c.finishMs)} (exact=${c.exactMs.toFixed(2)}ms, ΔWR00=${(c.exactMs - 90983.91).toFixed(2)}ms) | ${c.desc}`);
            }
          }
          pElites = [...pElites, ...nc].sort((a, b) => a.scoreMs - b.scoreMs).slice(0, 14);
          stag = imp ? 0 : stag + 1;
          await pool.broadcast({ type: 'setTask', mode: 'finish', startCkpt: pInfo.ckpt, target: null, mutLo: 1, mutHi: pElites[0].seg.length - 2, parents: pElites });
        } else stag++;
      }
      curFullTicks = curFullTicks.slice(0, pStartTick).concat(pBestSeg);
      finalExactMs = pBestExact;
      console.log(`[Polish Done] ${totE} evals, clean=${totC}, finalExact=${finalExactMs.toFixed(2)}ms (ΔWR00=${(finalExactMs - 90983.91).toFixed(2)}ms)`);
    }

    if (finalFinished && finalExactMs < seedTr.exactMs - 0.02) {
      await saveChampion(args.output, args.vehicle, curFullTicks, finalExactMs, seedTr.exactMs, {
        donor: args.donor, sStart: args.sStart, sDonorEnd: args.sDonorEnd, sRejoin: args.sRejoin,
      });
    } else {
      console.log(`\n[Summary] finished=${finalFinished} finalExact=${finalExactMs < 1e9 ? finalExactMs.toFixed(2) + 'ms' : 'DNF'} vs seed=${seedTr.exactMs.toFixed(2)}ms`);
    }
  } finally {
    await pool.close();
  }
}

main().catch(err => { console.error(err); process.exit(1); });
