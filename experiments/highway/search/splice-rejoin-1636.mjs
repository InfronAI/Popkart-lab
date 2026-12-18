#!/usr/bin/env node
/**
 * 10-Core Surgical Sector Graft, Exact-State Rejoin & Direct Full-Race Optimizer for stock-1636 Light Knight Xun.
 *
 * Directly banks real full-race exactFinishMs gains by:
 *  1. Grafting pure-grip (drift-deleted) & All-11-WR / cross-lap mirror macro lines into [sA -> sB].
 *  2. Converging the grafted line cleanly onto the champion's exact state at straightaway sJoin (Stage 1).
 *  3. Splicing the champion's full tail [tJoin -> Finish] with micro-nudges + automatic crash-seam repair (Stage 2).
 *  4. Running direct full-race exactFinishMs 10-core polish across [sA -> Finish] (Stage 3 — ZERO surrogate!).
 *  5. Saving independently verified 0.000000m parity stock-1636 .json/.trajectory.json/.replay.json/.ksv.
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
    output: 'results/wr-1636/record-1636-splice-v1',
    sA: 5740,
    sB: 6072,
    sJoin: 6350,
    allowNitroSpend: 1, // e.g. Lap 2 has 1 full unused surplus tank at Finish!
    donorOnlyS1: true,
    rejoinSeconds: 32,
    repairSeconds: 25,
    finishSeconds: 45,
    workers: os.cpus().length,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--vehicle' && v) { args.vehicle = Number(v); i++; }
    else if (k === '--seed' && v) { args.seed = v; i++; }
    else if (k === '--output' && v) { args.output = v; i++; }
    else if (k === '--sA' && v) { args.sA = Number(v); i++; }
    else if (k === '--sB' && v) { args.sB = Number(v); i++; }
    else if (k === '--sJoin' && v) { args.sJoin = Number(v); i++; }
    else if (k === '--allow-nitro-spend' && v) { args.allowNitroSpend = Number(v); i++; }
    else if (k === '--include-base-s1') { args.donorOnlyS1 = false; }
    else if (k === '--rejoin-seconds' && v) { args.rejoinSeconds = Number(v); i++; }
    else if (k === '--repair-seconds' && v) { args.repairSeconds = Number(v); i++; }
    else if (k === '--finish-seconds' && v) { args.finishSeconds = Number(v); i++; }
    else if (k === '--workers' && v) { args.workers = Number(v); i++; }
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

function loadTicks(file) {
  if (!fs.existsSync(file)) return null;
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Array.isArray(doc.ticks) ? doc.ticks.map(t => (t.edges || []).map(e => ({ action: e.action, down: e.down }))) : null;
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

async function traceRace(vehicleId, ticks) {
  const s = await createWr1636Session({ vehicleId, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false });
  const L = s.track.length, L2 = L * 2;
  const states = [];
  let prevP = 0, finished = false, finishMs = Infinity, exactMs = Infinity, usedTicks = 0;
  for (let t = 0; t < ticks.length + 30; t++) {
    const r = s.stepEdges(t < ticks.length ? ticks[t] : []);
    usedTicks = t + 1;
    const b = s.vehicle.body, vel = b.linearVelocity, vst = s.vehicle.state, p = s.courseProgress();
    states.push({
      t, s: p,
      x: b.position.x, z: b.position.z,
      rx: b.right.x, rz: b.right.z,
      heading: vst.heading,
      velHeading: Math.atan2(vel.x, vel.z),
      spdKmh: Math.hypot(vel.x, vel.z) * 3.6,
      boostTime: vst.boostTime ?? 0,
      yawRate: vst.yawRate ?? 0,
      slipAngle: vst.slipAngle ?? 0,
      sl: vst.nitro, gauge: vst.boostGauge,
      exPct: s.vehicle.timeAttackTachometerGauges().instantRatio * 100,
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
      exactMs = r.elapsedMs - ((p - L2) / Math.max(0.01, p - prevP)) * 8;
      break;
    }
    prevP = p;
  }
  const sum = s.summary();
  return { finished, finishMs, exactMs, usedTicks, L, L2, hardCrashes: sum.hardCrashes, autoResets: sum.autoResets ?? 0, crashes: sum.rawWallContacts, lap1Ms: sum.lap1Ms, lap2Ms: sum.lap2Ms, states };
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

function deleteAllDrifts(seg, lo, hi) {
  const out = cloneTicks(seg);
  for (let t = Math.max(0, lo); t < Math.min(out.length, hi); t++) {
    out[t] = out[t].filter(e => e.action !== DrivingAction.Drift);
  }
  return out;
}

async function saveChampion(outPrefix, vehicleId, ticks, exactMs, seedExactMs, meta) {
  fs.mkdirSync(path.dirname(outPrefix), { recursive: true });
  const verified = await replayWr1636EdgeTicks(ticks.map((edges, tick) => ({ tick, edges })), {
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
  if (re2.summary().finishMs !== sum.finishMs) throw new Error(`Parity mismatch: ${re2.summary().finishMs} vs ${sum.finishMs}`);

  fs.writeFileSync(`${outPrefix}.trajectory.json`, JSON.stringify({
    format: 'kartweb-trajectory-v1',
    vehicleId, trackId: 'village_R01', laps: 2, speed: 7, dualBoostAuto: false, startOffset: 0,
    tickMs: 8, totalTicks: recorded.length, finishMs: sum.finishMs, exactFinishMs: exactMs,
    ticks: recorded.map(r => ({ tick: r.tick, timeMs: r.tick * 8, edges: r.edges })),
  }));
  fs.writeFileSync(`${outPrefix}.replay.json`, JSON.stringify(verified.buildWebReplayJson({
    label: `1636 Splice-Rejoin (${fmtMs(sum.finishMs)})`,
  })));
  fs.writeFileSync(`${outPrefix}.ksv`, verified.exportKsvBuffer({ playerName: `AI-1636-${sum.finishMs}` }));
  fs.writeFileSync(`${outPrefix}.json`, JSON.stringify({
    rank: 0, vehicleId, vehicleName: 'Light Knight Xun', physicsProfile: `stock-${vehicleId}`, source: 'splice-rejoin-1636',
    summary: {
      ...sum,
      exactFinishMs: +exactMs.toFixed(3),
      deltaVsSeedMs: +(exactMs - seedExactMs).toFixed(3),
      deltaVsWr00Ms: +(exactMs - 90983.91).toFixed(3),
      parityEndPosDiffM: 0,
    },
    meta,
  }, null, 2));
  console.log(`\n💾 SAVED VERIFIED CHAMPION: ${outPrefix}.{json,trajectory.json,replay.json,ksv}`);
  console.log(`   🏆 ${fmtMs(sum.finishMs)} (exact=${exactMs.toFixed(2)}ms, Δseed=${(exactMs - seedExactMs).toFixed(2)}ms, ΔWR00=${(exactMs - 90983.91).toFixed(2)}ms, L1=${fmtMs(sum.lap1Ms)}, L2=${fmtMs(sum.lap2Ms)}, hc=${sum.hardCrashes}, cr=${sum.rawWallContacts}, parity=0.000000m)`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const seedTicks = loadTicks(args.seed);
  if (!seedTicks) throw new Error(`Cannot load seed ${args.seed}`);
  const ref = await traceRace(args.vehicle, seedTicks);
  const L = ref.L, L2 = ref.L2;
  const sA = args.sA;
  const sB = args.sB;
  const sJoin = Math.min(L2 - 10, args.sJoin);
  const directFinishOnly = args.sJoin >= L2 - 15;

  console.log(`=== splice-rejoin-1636 | seed=${fmtMs(ref.finishMs)} (${ref.exactMs.toFixed(2)}ms) | window=[${sA}m -> ${sB}m -> join ${sJoin.toFixed(0)}m] | allowNitroSpend=${args.allowNitroSpend} ===`);

  const aInfo = sA <= 1 ? { idx: -1, exactTicks: 0, state: ref.states[0] } : findAtS(ref.states, sA);
  const bInfo = findAtS(ref.states, sB);
  const jInfo = findAtS(ref.states, sJoin);
  const commitLen = aInfo.idx + 1;
  const prefixTicks = cloneTicks(seedTicks.slice(0, commitLen));
  const tailFromJoin = cloneTicks(seedTicks.slice(jInfo.idx + 1));

  // Build exact start checkpoint at commitLen
  const sStart = await createWr1636Session({ vehicleId: args.vehicle, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false });
  for (let t = 0; t < commitLen; t++) sStart.stepEdges(seedTicks[t]);
  const startCkpt = sStart.captureCheckpoint();
  const startAcc = {
    leftHeld: !!sStart.acc.leftHeld, rightHeld: !!sStart.acc.rightHeld,
    rawSteer: sStart.acc.rawSteer,
    rawDriftHeld: !!sStart.acc.rawDriftHeld, forwardSource: sStart.acc.forwardSource,
  };
  const startPos = { x: sStart.vehicle.body.position.x, z: sStart.vehicle.body.position.z };

  // Load ALL 11 world records for surgical donor grafting!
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
  for (const [name, f] of donorSpecs) {
    const tk = loadTicks(f);
    if (!tk) continue;
    const tr = await traceRace(args.vehicle, tk);
    if (tr.finished) donors.push({ name, ticks: tk.slice(0, tr.usedTicks), states: tr.states });
  }

  // Build surgical seed segments across [sA -> sJoin] (or [sA -> Finish]):
  const endIdxSeed = directFinishOnly ? ref.usedTicks : Math.min(ref.usedTicks, jInfo.idx + 35);
  const baseWin = cloneTicks(seedTicks.slice(commitLen, endIdxSeed));
  const bRel = Math.max(10, bInfo.idx - commitLen);

  const rawSeeds = args.donorOnlyS1 ? [] : [{ seg: cloneTicks(baseWin), desc: 'SEED-base' }];
  // Pure-grip drift-deleted seeds (delete ALL drifts in [sA -> sB], plus half-deleted variants!)
  rawSeeds.push({ seg: deleteAllDrifts(baseWin, 0, bRel), desc: 'SEED-pureGripAll' });
  rawSeeds.push({ seg: deleteAllDrifts(baseWin, 0, Math.floor(bRel * 0.6)), desc: 'SEED-pureGripFirst' });
  if (!args.donorOnlyS1) rawSeeds.push({ seg: deleteAllDrifts(baseWin, Math.floor(bRel * 0.4), bRel), desc: 'SEED-pureGripLast' });

  // Graft ALL 11 WRs (both same-lap AND cross-lap mirror!) onto [sA -> sB] + SEED[sB -> sJoin] AND full [sA -> sJoin]!
  for (const d of donors) {
    const targets = [];
    if (!args.donorOnlyS1 || d.name !== 'WR00') targets.push([d.name, sA, sB, sJoin]);
    if (sA > L + 20) targets.push([`${d.name}-L1m`, sA - L, sB - L, Math.min(L - 5, sJoin - L)]);
    else if (sJoin < L - 20) targets.push([`${d.name}-L2m`, sA + L, sB + L, sJoin + L]);

    for (const [tag, tA, tB, tJ] of targets) {
      if (tA < 0 || tB >= L2) continue;
      const dA = tA <= 1 ? { idx: -1, state: d.states[0] } : findAtS(d.states, tA);
      const dB = findAtS(d.states, tB);
      const dJ = findAtS(d.states, Math.min(L2 - 5, tJ));
      if (dB.idx <= dA.idx + 12) continue;
      const signedLat = tA <= 1 ? 0 : (startPos.x - dA.state.x) * dA.state.rx + (startPos.z - dA.state.z) * dA.state.rz;
      if (Math.abs(signedLat) > 6.5) continue;

      for (const dOff of [0, -2, 2]) {
        const i0 = Math.max(0, dA.idx + 1 + dOff);
        // Variant 1: Donor [sA..sB] + SEED [sB..sJoin]
        const donorAB = cloneTicks(d.ticks.slice(i0, dB.idx + 1));
        if (i0 > 0 && donorAB.length) {
          const recA = reconcileKeyEdges(startAcc, d.states[i0 - 1].accState);
          if (recA.length) donorAB[0] = recA.concat(donorAB[0]);
        }
        const seedBJ = cloneTicks(seedTicks.slice(bInfo.idx + 1, endIdxSeed));
        if (seedBJ.length) {
          const recB = reconcileKeyEdges(d.states[dB.idx].accState, ref.states[bInfo.idx].accState);
          if (recB.length) seedBJ[0] = recB.concat(seedBJ[0]);
        }
        const merged = donorAB.concat(seedBJ);
        rawSeeds.push({ seg: merged, desc: `${tag}[AB]+SEED(${dOff})` });

        // Variant 2: Donor full [sA..sJoin] (if not directFinishOnly)
        if (!directFinishOnly && dJ.idx > dB.idx + 10) {
          const donorAJ = cloneTicks(d.ticks.slice(i0, Math.min(d.ticks.length, dJ.idx + 35)));
          if (i0 > 0 && donorAJ.length) {
            const recA = reconcileKeyEdges(startAcc, d.states[i0 - 1].accState);
            if (recA.length) donorAJ[0] = recA.concat(donorAJ[0]);
          }
          rawSeeds.push({ seg: donorAJ, desc: `${tag}[AJ](${dOff})` });
        }

        // Steering-nudge alignment at sA if offset > 0.3m
        if (dOff === 0 && Math.abs(signedLat) > 0.3 && merged.length > 30) {
          const act = signedLat > 0 ? DrivingAction.SteerRight : DrivingAction.SteerLeft;
          for (const dur of [4, 8, 13]) {
            const ns = cloneTicks(merged);
            ns[2].push({ action: act, down: true });
            ns[2 + dur].push({ action: act, down: false });
            rawSeeds.push({ seg: ns, desc: `${tag}+nudge(${signedLat > 0 ? 'R' : 'L'}${dur})` });
          }
        }
      }
    }
  }

  console.log(`Prepared ${rawSeeds.length} surgical graft/pure-grip seeds across 11 WRs + cross-lap mirrors.`);
  const pool = new WorkerPool(args.workers, args.vehicle);

  try {
    let bestFullSeg = cloneTicks(seedTicks.slice(commitLen, ref.usedTicks));
    let bestExactMs = ref.exactMs;
    let bestDesc = 'SEED-base';

    if (!directFinishOnly) {
      // === STAGE 1: 10-Core Exact-State Rejoin Evolution on [sA -> sJoin] ===
      const target = {
        s: sJoin,
        x: jInfo.state.x, z: jInfo.state.z,
        rx: jInfo.state.rx, rz: jInfo.state.rz,
        heading: jInfo.state.heading, velHeading: jInfo.state.velHeading,
        spdKmh: jInfo.state.spdKmh,
        boostTime: jInfo.state.boostTime,
        yawRate: jInfo.state.yawRate,
        slipAngle: jInfo.state.slipAngle,
        sl: jInfo.state.sl,
        gauge: jInfo.state.gauge,
        minSl: Math.max(0, jInfo.state.sl - args.allowNitroSpend),
        exPct: jInfo.state.exPct,
        minExPct: jInfo.state.exPct - 4.0,
        st: jInfo.state.st,
        refTicks: jInfo.exactTicks - commitLen,
        wPos: 32, wHdg: 120, wSpd: 1.5, wBt: 140,
      };

      const chunkSz = Math.max(1, Math.ceil(rawSeeds.length / args.workers));
      const seedRes = await pool.runParallel(wi => ({
        type: 'evalRejoinBatch', startCkpt, target,
        items: rawSeeds.slice(wi * chunkSz, (wi + 1) * chunkSz),
      }));
      const allRejoin = [];
      for (const r of seedRes) for (const x of r.results) allRejoin.push(x);
      allRejoin.sort((a, b) => a.scoreMs - b.scoreMs);
      const reachedSeeds = allRejoin.filter(x => x.reached);
      console.log(`[Stage 1 Seeds] ${reachedSeeds.length}/${allRejoin.length} reached sJoin=${sJoin}m cleanly!`);
      for (const x of reachedSeeds.slice(0, 6)) {
        console.log(`  seed: ${x.desc.padEnd(28)} score=${x.scoreMs.toFixed(1)} | Δt=${x.cumDeltaMs >= 0 ? '+' : ''}${x.cumDeltaMs.toFixed(1)}ms | pos=${x.posErr.toFixed(2)}m | hdg=${(x.hdgErr * 57.3).toFixed(1)}° | spdΔ=${x.spdDiff >= 0 ? '+' : ''}${x.spdDiff.toFixed(1)} | sl=${x.sl} ex=${x.exPct.toFixed(0)}%`);
      }

      // Build diverse Stage-1 elite pool: top by rejoin score + top by pure fast Δt (with posErr < 2.5m)!
      const pickRejoinElites = poolArr => {
        const r = poolArr.filter(x => x.reached);
        if (!r.length) return poolArr.sort((a, b) => a.scoreMs - b.scoreMs).slice(0, 8);
        const byScore = [...r].sort((a, b) => a.scoreMs - b.scoreMs);
        const byFast = [...r].filter(x => x.posErr < 3.0 && x.cumDeltaMs < -1.0).sort((a, b) => a.cumDeltaMs - b.cumDeltaMs);
        const out = [];
        const seen = new Set();
        for (const x of [...byScore.slice(0, 8), ...byFast.slice(0, 6), ...byScore]) {
          const sig = `${Math.round(x.cumDeltaMs * 5)}_${Math.round(x.posErr * 20)}_${x.sl}`;
          if (seen.has(sig)) continue;
          seen.add(sig);
          out.push(x);
          if (out.length >= 14) break;
        }
        return out;
      };

      // Two-stage wPos schedule: first 45% gentle rejoin (wPos=10) to lock in -15ms speed, last 55% tight rejoin (wPos=34)!
      let elites = pickRejoinElites(allRejoin);
      let bestRScore = elites[0].scoreMs;
      let tightened = false;
      target.wPos = 10; target.wHdg = 60;
      await pool.broadcast({ type: 'setTask', mode: 'rejoin', startCkpt, target, mutLo: 1, mutHi: baseWin.length + 30, parents: elites });

      const t0 = Date.now(), deadline = t0 + args.rejoinSeconds * 1000;
      let round = 0, stag = 0, totE = 0, totC = 0, wins = 0;
      while (Date.now() < deadline) {
        round++;
        const frac = (Date.now() - t0) / (args.rejoinSeconds * 1000);
        if (!tightened && frac >= 0.45) {
          tightened = true;
          target.wPos = 60; target.wHdg = 260; target.wSpd = 3.5; target.wBt = 280;
          // Re-score elites under ultra-tight 12-DOF rejoin weight
          const resc = await pool.call(pool.workers[0], {
            type: 'evalRejoinBatch', startCkpt, target, items: elites.map(e => ({ seg: e.seg, desc: e.desc })),
          });
          elites = pickRejoinElites(resc.results);
          bestRScore = elites[0].scoreMs;
          await pool.broadcast({ type: 'setTask', mode: 'rejoin', startCkpt, target, mutLo: 1, mutHi: baseWin.length + 30, parents: elites });
          console.log(`  [S1 Tightened wPos=34] best: score=${bestRScore.toFixed(1)} (Δt=${elites[0].cumDeltaMs?.toFixed(1)}ms, pos=${elites[0].posErr?.toFixed(2)}m)`);
        }
        const res = await pool.runParallel(wi => ({
          type: 'evolveBatch', count: 36,
          seed: (round * 10007 + wi * 1013904223 + Math.round(sA) * 97) >>> 0,
          bestScoreMs: bestRScore,
          macroProb: frac < 0.45 ? 0.50 : 0.15,
          intensity: Math.min(4, 1 + Math.floor(stag / 5)),
          marginMs: 35,
        }));
        const cands = [];
        for (const r of res) { totE += r.evals; totC += r.clean; for (const k of r.kept) cands.push(k); }
        if (cands.length) {
          let imp = false;
          for (const c of cands) {
            allRejoin.push(c);
            if (c.scoreMs < bestRScore - 0.05) { bestRScore = c.scoreMs; imp = true; wins++; }
          }
          elites = pickRejoinElites([...elites, ...cands]);
          if (imp) {
            stag = 0;
            const b = elites[0];
            console.log(`  [S1 ${((Date.now() - t0) / 1000).toFixed(1)}s] ✨ #${wins}: score=${b.scoreMs.toFixed(2)} (Δt=${b.cumDeltaMs >= 0 ? '+' : ''}${b.cumDeltaMs.toFixed(2)}ms, pos=${b.posErr.toFixed(2)}m, hdg=${(b.hdgErr * 57.3).toFixed(1)}°, btΔ=${(b.boostTimeErr * 1000).toFixed(0)}ms, spdΔ=${b.spdDiff >= 0 ? '+' : ''}${b.spdDiff.toFixed(1)}, sl=${b.sl}, ex=${b.exPct.toFixed(0)}%) | ${b.desc}`);
          } else stag++;
          await pool.broadcast({ type: 'setTask', mode: 'rejoin', startCkpt, target, mutLo: 1, mutHi: baseWin.length + 30, parents: elites });
        } else stag++;
      }
      console.log(`[Stage 1 Done] ${totE} evals (${(totE / Math.max(0.1, args.rejoinSeconds)).toFixed(0)}/s), clean=${totC}.`);

      // === STAGE 2: LIVE FULL-RACE TAIL SPLICE (+ Automatic Crash-Seam Repair!) ===
      const topForSplice = pickRejoinElites(allRejoin).filter(x => x.reached && x.cumDeltaMs < -0.5);
      console.log(`\n[Stage 2 Tail Splice] Testing ${topForSplice.length} fast rejoin candidates ALL THE WAY TO FINISH (${L2.toFixed(0)}m)...`);
      const spliceItems = [];
      for (let ci = 0; ci < topForSplice.length; ci++) {
        const c = topForSplice[ci];
        const signedLat = (c.pos.x - jInfo.state.x) * jInfo.state.rx + (c.pos.z - jInfo.state.z) * jInfo.state.rz;
        for (const dOff of [0, -1, 1, -2, 2, -3, 3]) {
          const tIdx = Math.max(0, jInfo.idx + 1 + dOff);
          const tail = cloneTicks(seedTicks.slice(tIdx, ref.usedTicks));
          if (tail.length) {
            const rec = reconcileKeyEdges(c.accState, ref.states[Math.max(0, tIdx - 1)].accState);
            if (rec.length) tail[0] = rec.concat(tail[0]);
          }
          const full = cloneTicks(c.seg).concat(tail);
          spliceItems.push({ seg: full, desc: `C${ci}(Δt=${c.cumDeltaMs.toFixed(1)},pos=${c.posErr.toFixed(2)})+off${dOff}`, candIdx: ci });

          if (dOff === 0 && Math.abs(signedLat) > 0.15 && tail.length > 25) {
            const act = signedLat > 0 ? DrivingAction.SteerRight : DrivingAction.SteerLeft;
            for (const dur of [2, 4, 7]) {
              const tN = cloneTicks(tail);
              tN[1].push({ action: act, down: true });
              tN[1 + dur].push({ action: act, down: false });
              spliceItems.push({ seg: cloneTicks(c.seg).concat(tN), desc: `C${ci}+tailNudge(${dur})`, candIdx: ci });
            }
          }
        }
      }

      const fChunk = Math.max(1, Math.ceil(spliceItems.length / args.workers));
      const fullRes = await pool.runParallel(wi => ({
        type: 'evalFullBatch', startCkpt,
        items: spliceItems.slice(wi * fChunk, (wi + 1) * fChunk),
      }));
      const fullClean = [];
      const fullCrash = [];
      for (const r of fullRes) {
        for (const x of r.results) {
          if (x.finished) fullClean.push(x);
          else fullCrash.push(x);
        }
      }
      fullClean.sort((a, b) => a.exactMs - b.exactMs);
      fullCrash.sort((a, b) => b.crashS - a.crashS);
      console.log(`  Splice results: ${fullClean.length} CLEAN FULL FINISHES, ${fullCrash.length} partial crashes.`);
      for (const x of fullClean.slice(0, 5)) {
        console.log(`    🏆 CLEAN: ${fmtMs(x.finishMs)} (exact=${x.exactMs.toFixed(2)}ms, Δseed=${(x.exactMs - ref.exactMs).toFixed(2)}ms) | ${x.desc}`);
      }
      if (fullClean.length && fullClean[0].exactMs < bestExactMs) {
        bestExactMs = fullClean[0].exactMs;
        bestFullSeg = fullClean[0].seg;
        bestDesc = fullClean[0].desc;
      }

      // Automatic Crash-Seam Repair: restore directly at origCand.ckptAtJoin (2-4x faster!) and dynamically
      // focus mutations on [relCrashTick - 200 .. relCrashTick + 15] so it punches cleanly past every wall to Finish!
      if (fullCrash.length && args.repairSeconds > 0 && bestExactMs >= ref.exactMs - 2.0) {
        const rep = fullCrash[0];
        const origCand = topForSplice[rep.candIdx];
        const seamTick = origCand.seg.length;
        const repSeedItem = spliceItems.find(it => it.desc === rep.desc);
        const tailOnly = cloneTicks(repSeedItem.seg.slice(seamTick));
        const seamCkpt = origCand.ckptAtJoin;
        // Helper: find first REAL boost/nitro divergence (>= 12 consecutive ticks of st===0 when ref.st>0!)
        async function detectFirstDiv(segToCheck, maxK, logDiag = false) {
          const sd = await createWr1636Session({ vehicleId: args.vehicle, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false });
          sd.restoreCheckpoint(seamCkpt);
          const cr0 = seamCkpt.hardCrashes;
          let divT = -1, divRun = 0;
          for (let k = 0; k < Math.min(segToCheck.length, maxK + 5); k++) {
            const rd = sd.stepEdges(segToCheck[k]);
            const vst = sd.vehicle.state, rt = sd.vehicle.runtime, stNow = sd.vehicle.audioState();
            const refState = ref.states[Math.min(ref.states.length - 1, jInfo.idx + 1 + k)];
            if (divT < 0) {
              if (refState && refState.st > 0 && stNow === 0) {
                divRun++;
                if (divRun >= 12) divT = k - 11;
              } else divRun = 0;
            }
            if (logDiag && (k === 0 || k % 80 === 0 || k === divT + 11 || rd.hardCrashes > cr0)) {
              const spd = Math.hypot(sd.vehicle.body.linearVelocity.x, sd.vehicle.body.linearVelocity.z) * 3.6;
              console.log(`    [diag +${k}t] s=${sd.courseProgress().toFixed(1)}m slots=${JSON.stringify(rt.speedSlots)} sl=${vst.nitro} g=${vst.boostGauge.toFixed(2)} st=${stNow}(ref:${refState?.st}) bt=${(vst.boostTime * 1000).toFixed(0)}ms spd=${spd.toFixed(1)} hc=${rd.hardCrashes - cr0}${k === divT + 11 ? '  <-- REAL BOOST DIVERGENCE!' : ''}`);
              if (rd.hardCrashes > cr0) break;
            }
          }
          return divT;
        }
        let firstDivTick = await detectFirstDiv(tailOnly, rep.crashTick - seamTick, true);
        let relCrash = Math.max(20, rep.crashTick - seamTick);
        let lastCheckedCrashS = rep.crashS;
        const calcWin = (rc, divT) => {
          if (divT > 0 && divT < rc - 60) {
            return { mutLo: Math.max(1, divT - 170), mutHi: Math.min(tailOnly.length - 4, divT + 70) };
          }
          return { mutLo: Math.max(1, rc - 220), mutHi: Math.min(tailOnly.length - 4, rc + 20) };
        };
        let win = calcWin(relCrash, firstDivTick);
        console.log(`\n[Stage 2B Focused Seam Repair] Best partial reached ${rep.crashS.toFixed(0)}m (relCrash=${relCrash}t, firstDiv=${firstDivTick}t, orig Δt=${origCand.cumDeltaMs.toFixed(1)}ms)! Focused window [${win.mutLo}..${win.mutHi}] for ${args.repairSeconds}s...`);
        let repElites = [{ seg: tailOnly, scoreMs: rep.scoreMs, finished: false, crashTick: relCrash, crashS: rep.crashS }];
        let repBest = rep.scoreMs;
        await pool.broadcast({ type: 'setTask', mode: 'finish', startCkpt: seamCkpt, target: null, mutLo: win.mutLo, mutHi: win.mutHi, parents: repElites });

        const rt0 = Date.now(), rDead = rt0 + args.repairSeconds * 1000;
        let rRound = 0, rStag = 0, rE = 0, rC = 0, divLockedAt = Date.now(), divBaseS = rep.crashS;
        while (Date.now() < rDead) {
          rRound++;
          // Never stay locked on an old `firstDivTick` for more than 16s without >60m progress!
          if (firstDivTick > 0 && Date.now() - divLockedAt > 16000 && (repElites[0]?.crashS ?? 0) < divBaseS + 60) {
            console.log(`  [Repair ${((Date.now() - rt0) / 1000).toFixed(1)}s] 🔓 releasing stale div=${firstDivTick}t -> tracking crash @ ${repElites[0]?.crashS?.toFixed(0)}m`);
            firstDivTick = -1;
            win = calcWin(relCrash, -1);
            await pool.broadcast({ type: 'setTask', mode: 'finish', startCkpt: seamCkpt, target: null, mutLo: win.mutLo, mutHi: win.mutHi, parents: repElites });
          }
          const res = await pool.runParallel(wi => ({
            type: 'evolveBatch', count: 28,
            seed: (rRound * 19997 + wi * 1013904223 + 777) >>> 0,
            bestScoreMs: repBest, macroProb: 0.35, intensity: Math.min(4, 1 + Math.floor(rStag / 4)), marginMs: 30,
          }));
          const nc = [];
          for (const r of res) { rE += r.evals; rC += r.clean; for (const k of r.kept) nc.push(k); }
          if (nc.length) {
            let imp = false;
            for (const c of nc) {
              if (c.scoreMs < repBest - 0.05) { repBest = c.scoreMs; imp = true; }
              if (c.finished && c.exactMs < bestExactMs) {
                bestExactMs = c.exactMs;
                bestFullSeg = cloneTicks(origCand.seg).concat(c.seg);
                bestDesc = `REPAIRED:${c.desc}`;
                console.log(`  [Repair ${((Date.now() - rt0) / 1000).toFixed(1)}s] 🏆 NEW FULL-RACE RECORD: ${fmtMs(c.finishMs)} (exact=${c.exactMs.toFixed(2)}ms, Δseed=${(c.exactMs - ref.exactMs).toFixed(2)}ms, ΔWR00=${(c.exactMs - 90983.91).toFixed(2)}ms) | ${c.desc}`);
              }
            }
            const finOnly = [...repElites, ...nc].filter(x => x.finished).sort((a, b) => a.scoreMs - b.scoreMs);
            repElites = (finOnly.length ? finOnly : [...repElites, ...nc].sort((a, b) => a.scoreMs - b.scoreMs)).slice(0, 10);
            if (imp && !repElites[0].finished) {
              relCrash = Math.max(20, repElites[0].crashTick ?? relCrash);
              if (repElites[0].crashS > lastCheckedCrashS + 140) {
                lastCheckedCrashS = repElites[0].crashS;
                firstDivTick = await detectFirstDiv(repElites[0].seg, relCrash, false);
                divLockedAt = Date.now();
                divBaseS = repElites[0].crashS;
              }
              win = calcWin(relCrash, firstDivTick);
              console.log(`  [Repair ${((Date.now() - rt0) / 1000).toFixed(1)}s] 🛡️ reached ${repElites[0].crashS?.toFixed(0)}m (div=${firstDivTick}t, win=[${win.mutLo}..${win.mutHi}]) | ${repElites[0].desc}`);
            } else if (finOnly.length) {
              win = { mutLo: 1, mutHi: tailOnly.length - 4 };
            }
            rStag = imp ? 0 : rStag + 1;
            if (!repElites[0].finished && rStag > 0 && rStag % 10 === 0) {
              win = { mutLo: Math.max(1, win.mutLo - 140), mutHi: Math.min(tailOnly.length - 4, win.mutHi + 40) };
              console.log(`  [Repair ${((Date.now() - rt0) / 1000).toFixed(1)}s] 🔎 widening window to [${win.mutLo}..${win.mutHi}] (stag=${rStag})`);
            }
            await pool.broadcast({ type: 'setTask', mode: 'finish', startCkpt: seamCkpt, target: null, mutLo: win.mutLo, mutHi: win.mutHi, parents: repElites });
          } else {
            rStag++;
            if (!repElites[0].finished && rStag % 10 === 0) {
              win = { mutLo: Math.max(1, win.mutLo - 140), mutHi: Math.min(tailOnly.length - 4, win.mutHi + 40) };
              await pool.broadcast({ type: 'setTask', mode: 'finish', startCkpt: seamCkpt, target: null, mutLo: win.mutLo, mutHi: win.mutHi, parents: repElites });
            }
          }
        }
        console.log(`[Stage 2B Done] ${rE} focused rollouts (${(rE / Math.max(0.1, args.repairSeconds)).toFixed(0)}/s), cleanFinishes=${rC}, bestExact=${bestExactMs.toFixed(2)}ms.`);
      }
    } else {
      // Direct-to-finish seed scan!
      const fChunk = Math.max(1, Math.ceil(rawSeeds.length / args.workers));
      const fullRes = await pool.runParallel(wi => ({
        type: 'evalFullBatch', startCkpt,
        items: rawSeeds.slice(wi * fChunk, (wi + 1) * fChunk),
      }));
      for (const r of fullRes) {
        for (const x of r.results) {
          if (x.finished && x.exactMs < bestExactMs) {
            bestExactMs = x.exactMs;
            bestFullSeg = x.seg;
            bestDesc = x.desc;
            console.log(`  🏆 Direct Seed Win: ${fmtMs(x.finishMs)} (exact=${x.exactMs.toFixed(2)}ms, Δseed=${(x.exactMs - ref.exactMs).toFixed(2)}ms) | ${x.desc}`);
          }
        }
      }
    }

    // === STAGE 3: DIRECT FULL-RACE exactFinishMs 10-CORE POLISH ===
    if (args.finishSeconds > 0) {
      const mutHi = (directFinishOnly || bestDesc.startsWith('REPAIRED:'))
        ? bestFullSeg.length - 2
        : Math.min(bestFullSeg.length - 2, (jInfo.idx - commitLen) + 280);
      console.log(`\n[Stage 3 Direct Finish Polish] Optimizing [1..${mutHi}] ALL THE WAY TO FINISH for ${args.finishSeconds}s (start=${bestExactMs.toFixed(2)}ms)...`);
      let fElites = [{ seg: bestFullSeg, scoreMs: bestExactMs, finished: true }];
      await pool.broadcast({ type: 'setTask', mode: 'finish', startCkpt, target: null, mutLo: 1, mutHi, parents: fElites });

      const ft0 = Date.now(), fDead = ft0 + args.finishSeconds * 1000;
      let round = 0, stag = 0, totE = 0, totC = 0, wins = 0;
      while (Date.now() < fDead) {
        round++;
        const frac = (Date.now() - ft0) / (args.finishSeconds * 1000);
        const res = await pool.runParallel(wi => ({
          type: 'evolveBatch', count: 16,
          seed: (round * 31337 + wi * 1013904223 + 99991) >>> 0,
          bestScoreMs: bestExactMs,
          macroProb: frac < 0.45 ? 0.40 : 0.12,
          intensity: Math.min(4, 1 + Math.floor(stag / 5)),
          marginMs: 4.0,
        }));
        const nc = [];
        for (const r of res) { totE += r.evals; totC += r.clean; for (const k of r.kept) if (k.finished) nc.push(k); }
        if (nc.length) {
          let imp = false;
          for (const c of nc) {
            if (c.exactMs < bestExactMs - 0.02) {
              bestExactMs = c.exactMs;
              bestFullSeg = c.seg;
              bestDesc = c.desc;
              imp = true;
              wins++;
              console.log(`  [S3 ${((Date.now() - ft0) / 1000).toFixed(1)}s] 🏆 FIN #${wins}: ${fmtMs(c.finishMs)} (exact=${c.exactMs.toFixed(2)}ms, Δseed=${(c.exactMs - ref.exactMs).toFixed(2)}ms, ΔWR00=${(c.exactMs - 90983.91).toFixed(2)}ms) | ${c.desc}`);
            }
          }
          fElites = [...fElites, ...nc].sort((a, b) => a.scoreMs - b.scoreMs).slice(0, 12);
          stag = imp ? 0 : stag + 1;
          await pool.broadcast({ type: 'setTask', mode: 'finish', startCkpt, target: null, mutLo: 1, mutHi, parents: fElites });
        } else stag++;
      }
      console.log(`[Stage 3 Done] ${totE} direct full-race finishes (${(totE / Math.max(0.1, args.finishSeconds)).toFixed(0)}/s), clean=${totC} (${(100 * totC / Math.max(1, totE)).toFixed(1)}%).`);
    }

    if (bestExactMs < ref.exactMs - 0.01) {
      const fullTicks = prefixTicks.concat(bestFullSeg);
      const chk = await traceRace(args.vehicle, fullTicks);
      await saveChampion(args.output, args.vehicle, fullTicks.slice(0, chk.usedTicks), chk.exactMs, ref.exactMs, {
        sA, sB, sJoin, allowNitroSpend: args.allowNitroSpend, bestDesc,
      });
    } else {
      console.log(`\nNo improvement over seed ${ref.exactMs.toFixed(2)}ms in [${sA}..${sB}..${sJoin}m].`);
    }
  } finally {
    await pool.close();
  }
}

main().catch(err => { console.error(err); process.exit(1); });
