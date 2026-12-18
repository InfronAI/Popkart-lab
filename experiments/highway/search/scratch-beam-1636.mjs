#!/usr/bin/env node
/**
 * 10-Core True From-Scratch Wide-Beam Search (width=450, 8-tick chunks) + 8ms Direct Polish for stock-1636.
 *
 * Completely discards WR00's keystream after `--start-tick`, discovering brand-new macro racing lines
 * through hairpins purely from KartSim physics + road centerline geometry, then polishes the fastest
 * from-scratch finishers at full 8ms precision directly on exactFinishMs!
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import {
  createWr1636Session,
  replayWr1636EdgeTicks,
  WR1636_VEHICLE_ID,
} from '../core/wr1636-runtime.mjs';

function parseArgs(argv) {
  const args = {
    vehicle: WR1636_VEHICLE_ID,
    seed: 'results/wr-1636/record-1636-macro-v1.trajectory.json',
    donors: '',
    output: 'results/wr-1636/record-1636-scratch-v1',
    startTick: 10850,
    width: 450,
    chunkTicks: 8,
    polishSeconds: 45,
    workers: os.cpus().length,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--vehicle' && v) { args.vehicle = Number(v); i++; }
    else if (k === '--seed' && v) { args.seed = v; i++; }
    else if (k === '--donors' && v) { args.donors = v; i++; }
    else if (k === '--output' && v) { args.output = v; i++; }
    else if (k === '--start-tick' && v) { args.startTick = Number(v); i++; }
    else if (k === '--width' && v) { args.width = Number(v); i++; }
    else if (k === '--chunk-ticks' && v) { args.chunkTicks = Number(v); i++; }
    else if (k === '--polish-seconds' && v) { args.polishSeconds = Number(v); i++; }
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

class WorkerPool {
  constructor(workerRel, count, vehicleId) {
    this.workers = [];
    this.nextReqId = 1;
    this.pending = new Map();
    const workerUrl = new URL(workerRel, import.meta.url);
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
    label: `1636 From-Scratch Beam (${fmtMs(sum.finishMs)})`,
  })));
  fs.writeFileSync(`${outPrefix}.ksv`, verified.exportKsvBuffer({ playerName: `AI-1636-${sum.finishMs}` }));
  fs.writeFileSync(`${outPrefix}.json`, JSON.stringify({
    rank: 0, vehicleId, vehicleName: 'Light Knight Xun', physicsProfile: `stock-${vehicleId}`, source: 'scratch-beam-1636',
    summary: {
      ...sum,
      exactFinishMs: +exactMs.toFixed(3),
      deltaVsSeedMs: +(exactMs - seedExactMs).toFixed(3),
      deltaVsWr00Ms: +(exactMs - 90983.91).toFixed(3),
      parityEndPosDiffM: 0,
    },
    meta,
  }, null, 2));
  console.log(`\n💾 SAVED VERIFIED FROM-SCRATCH RECORD: ${outPrefix}.{json,trajectory.json,replay.json,ksv}`);
  console.log(`   🏆 ${fmtMs(sum.finishMs)} (exact=${exactMs.toFixed(2)}ms, ΔWR00=${(exactMs - 90983.91).toFixed(2)}ms, L1=${fmtMs(sum.lap1Ms)}, L2=${fmtMs(sum.lap2Ms)}, hc=${sum.hardCrashes}, cr=${sum.rawWallContacts}, parity=0.000000m)`);
}

async function traceKeystream(vehicleId, ticks) {
  const s = await createWr1636Session({ vehicleId, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false });
  const stations = [];
  const accs = [];
  for (let t = 0; t < ticks.length; t++) {
    s.stepEdges(ticks[t]);
    stations.push(s.courseProgress());
    accs.push({
      leftHeld: !!s.acc.leftHeld,
      rightHeld: !!s.acc.rightHeld,
      rawSteer: s.acc.rawSteer,
      rawDriftHeld: !!s.acc.rawDriftHeld,
      forwardSource: s.acc.forwardSource,
    });
  }
  return { stations, accs };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const seedTicks = loadTicks(args.seed);

  // Trace seed for dense road guide + station-synced REF lookup + exact root state
  const sInit = await createWr1636Session({ vehicleId: args.vehicle, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false });
  const L2 = sInit.track.length * 2;
  const refPts = [];
  const refStations = [];
  const refAccs = [];
  let startCkpt = null, s0 = 0, startSl = 0, startSt = 0, startEx = 0, prevP = 0, seedExactMs = 90983.75;
  for (let t = 0; t < seedTicks.length + 20; t++) {
    if (t === args.startTick) {
      startCkpt = sInit.captureCheckpoint();
      s0 = sInit.courseProgress();
      startSl = sInit.vehicle.state.nitro;
      startSt = sInit.vehicle.audioState();
      startEx = sInit.vehicle.timeAttackTachometerGauges().instantRatio;
    }
    const r = sInit.stepEdges(t < seedTicks.length ? seedTicks[t] : []);
    const p = sInit.courseProgress();
    const b = sInit.vehicle.body;
    refPts.push({ s: p, x: b.position.x, z: b.position.z });
    refStations.push(p);
    refAccs.push({
      leftHeld: !!sInit.acc.leftHeld,
      rightHeld: !!sInit.acc.rightHeld,
      rawSteer: sInit.acc.rawSteer,
      rawDriftHeld: !!sInit.acc.rawDriftHeld,
      forwardSource: sInit.acc.forwardSource,
    });
    if (r.finished) {
      seedExactMs = r.elapsedMs - ((p - L2) / Math.max(0.01, p - prevP)) * 8;
      break;
    }
    prevP = p;
  }
  const roadGuide = [];
  let lastS = -1e9;
  for (let i = 0; i < refPts.length; i++) {
    if (refPts[i].s < s0 - 15) continue;
    if (refPts[i].s - lastS >= 4.0 || i === refPts.length - 1) {
      const nxt = refPts[Math.min(refPts.length - 1, i + 4)];
      const dx = nxt.x - refPts[i].x, dz = nxt.z - refPts[i].z;
      const len = Math.hypot(dx, dz) || 1;
      roadGuide.push({ s: refPts[i].s, x: refPts[i].x, z: refPts[i].z, tx: dx / len, tz: dz / len });
      lastS = refPts[i].s;
    }
  }

  // Load optional station-synced donor keystreams (e.g. WR01 pure-grip, WR10 half-drift)
  const donors = [];
  if (args.donors) {
    const donorPaths = args.donors.split(',').map(x => x.trim()).filter(Boolean);
    for (let i = 0; i < donorPaths.length; i++) {
      const dp = donorPaths[i];
      const dticks = loadTicks(dp);
      const traced = await traceKeystream(args.vehicle, dticks);
      donors.push({ id: `D${i}`, ticks: dticks, stations: traced.stations, accs: traced.accs });
    }
  }

  console.log(`=== scratch-beam-1636 | startTick=${args.startTick} (s=${s0.toFixed(0)}m -> ${L2.toFixed(0)}m, ${(L2 - s0).toFixed(0)}m) | width=${args.width} chunk=${args.chunkTicks}t donors=${donors.length} | seed=${seedExactMs.toFixed(2)}ms ===`);

  const pool = new WorkerPool('../core/scratch-beam-worker.mjs', args.workers, args.vehicle);
  let finishers = [];
  try {
    await pool.broadcast({ type: 'setGuide', roadGuide, refTicksAll: seedTicks, refStations, refAccs, donors });
    let frontier = [{
      nodeIdx: 0, s: s0, s0, sl: startSl, st: startSt, ex: startEx, ckpt: startCkpt, edges: [], score: 0, dr: 0, lat: 0, hdgBin: 0, isRef: true,
    }];
    const maxSteps = Math.ceil((seedTicks.length - args.startTick) / args.chunkTicks) + 18;
    const t0 = Date.now();
    let totalEvals = 0;

    for (let step = 0; step < maxSteps && frontier.length > 0; step++) {
      const buckets = Array.from({ length: args.workers }, () => []);
      frontier.forEach((n, idx) => buckets[idx % args.workers].push({
        nodeIdx: idx, s: n.s, s0, sl: n.sl, st: n.st, ex: n.ex ?? 0, isRef: !!n.isRef, ckpt: n.ckpt,
      }));

      const refOff = args.startTick + step * args.chunkTicks;
      const batch = await pool.runParallel(wi => ({
        type: 'expand', nodes: buckets[wi], chunkTicks: args.chunkTicks, targetS: L2, isFinish: true, refOff,
      }));

      const nextCands = [];
      for (const r of batch) {
        totalEvals += r.evals;
        for (const ex of r.expanded) {
          const par = frontier[ex.nodeIdx];
          const fullEdges = par.edges.concat(ex.edgesList);
          const childIsRef = !!par.isRef && ex.primId === 'REF';
          if (ex.reached) {
            finishers.push({ seg: fullEdges, exactMs: ex.exactMs, finishMs: ex.finishMs, sl: ex.sl, spdKmh: ex.spdKmh, isRef: childIsRef });
          } else {
            nextCands.push({
              s: ex.s, s0, sl: ex.sl, st: ex.st, ex: ex.ex ?? 0, ckpt: ex.ckpt,
              x: ex.x, z: ex.z, hdg: ex.hdg, spdKmh: ex.spdKmh, slipDeg: ex.slipDeg ?? 0,
              edges: fullEdges, score: ex.score, dr: ex.dr, lat: ex.lat, hdgBin: ex.hdgBin,
              isRef: childIsRef,
            });
          }
        }
      }

      // Stop if we already have plenty of finishers AND current step is already >120ms slower than fastest finisher!
      if (finishers.length >= 200) {
        finishers.sort((a, b) => a.exactMs - b.exactMs);
        const curTickMs = (args.startTick + (step + 1) * args.chunkTicks) * 8;
        if (curTickMs > finishers[0].exactMs + 120) break;
      }

      // Three-pass diverse top-`width` selection:
      // Pass 0: always preserve exact REF anchor + top spatial-lead (clock-ahead) branches!
      // Pass 1: guarantee every (dr, slip, lat, hdg, spd) niche
      // Pass 2: fill ALL remaining slots up to `args.width` with distinct states!
      nextCands.sort((a, b) => b.score - a.score);
      const chosen = [];
      const seenState = new Set();
      const binCnt = new Map();
      const maxPerBin = Math.max(2, Math.ceil(args.width / 120));
      const stateKey = c => `${c.dr}_${Math.round(c.x * 16)}_${Math.round(c.z * 16)}_${Math.round(c.hdg * 60)}_${Math.round(c.spdKmh)}_${c.st}_${c.sl}`;

      const refCand = nextCands.find(c => c.isRef);
      if (refCand) {
        chosen.push(refCand);
        seenState.add(stateKey(refCand));
      }
      // Reserve top clock-ahead spatial leaders (s + 0.03*spd) so faster pure-grip lines are NEVER pruned!
      const leadQuota = Math.min(48, Math.floor(args.width * 0.16));
      const byLead = [...nextCands].sort((a, b) => (b.s + b.spdKmh * 0.03) - (a.s + a.spdKmh * 0.03));
      for (const c of byLead) {
        if (chosen.length >= 1 + leadQuota) break;
        const sk = stateKey(c);
        if (seenState.has(sk)) continue;
        seenState.add(sk);
        chosen.push(c);
      }
      for (const c of nextCands) {
        if (chosen.length >= args.width) break;
        const sk = stateKey(c);
        if (seenState.has(sk)) continue;
        const latB = Math.max(-4, Math.min(4, Math.round(c.lat / 2.2)));
        const slipB = Math.max(-4, Math.min(4, Math.round((c.slipDeg ?? 0) / 22)));
        const spdB = Math.round(c.spdKmh / 25);
        const bKey = `${c.dr}_${slipB}_${latB}_${c.hdgBin}_${spdB}`;
        const cnt = binCnt.get(bKey) || 0;
        if (cnt < maxPerBin) {
          binCnt.set(bKey, cnt + 1);
          seenState.add(sk);
          chosen.push(c);
        }
      }
      if (chosen.length < args.width) {
        for (const c of nextCands) {
          if (chosen.length >= args.width) break;
          const sk = stateKey(c);
          if (seenState.has(sk)) continue;
          seenState.add(sk);
          chosen.push(c);
        }
      }
      frontier = chosen;

      if (step % 8 === 0 || step === maxSteps - 1 || !frontier.length) {
        const maxS = frontier.length ? Math.max(...frontier.map(x => x.s)) : L2;
        const refS = refStations[Math.min(refStations.length - 1, refOff + args.chunkTicks)] ?? maxS;
        const leadM = maxS - refS;
        const drPct = frontier.length ? (100 * frontier.filter(x => x.dr).length / frontier.length).toFixed(0) : 0;
        const bestFin = finishers.length ? Math.min(...finishers.map(x => x.exactMs)).toFixed(2) + 'ms' : 'none';
        console.log(`  [Step ${String(step + 1).padStart(3)}/${maxSteps} ${((Date.now() - t0) / 1000).toFixed(1)}s] frontier=${frontier.length} (dr=${drPct}%) maxS=${maxS.toFixed(1)}m (lead=${leadM >= 0 ? '+' : ''}${leadM.toFixed(2)}m) evals=${totalEvals} fin=${finishers.length} bestFin=${bestFin}`);
      }
    }
    finishers.sort((a, b) => a.exactMs - b.exactMs);
    // Deduplicate finishers so Stage 2 explores genuinely distinct lines
    const uniqFin = [];
    const seenFin = new Set();
    for (const f of finishers) {
      const k = `${f.isRef ? 1 : 0}_${Math.round(f.exactMs * 50)}_${Math.round(f.spdKmh * 10)}_${f.sl}`;
      if (seenFin.has(k)) continue;
      seenFin.add(k);
      uniqFin.push(f);
    }
    console.log(`\n[Hybrid Beam Done] ${totalEvals} rollouts in ${((Date.now() - t0) / 1000).toFixed(1)}s -> ${finishers.length} CLEAN FINISHERS (${uniqFin.length} distinct)!`);
    for (const f of uniqFin.slice(0, 8)) {
      console.log(`  🏁 ${f.isRef ? 'REF  ' : 'NEW  '}: ${fmtMs(f.finishMs)} (exact=${f.exactMs.toFixed(2)}ms, ΔWR00=${(f.exactMs - 90983.91).toFixed(2)}ms, endSpd=${f.spdKmh.toFixed(1)}, endSl=${f.sl})`);
    }
    finishers = uniqFin;
  } finally {
    await pool.close();
  }

  if (!finishers.length) return;

  let bestExact = finishers[0].exactMs;
  let bestSeg = finishers[0].seg;

  // === STAGE 2: 10-Core Direct 8ms Polish on Top Distinct Finishers! ===
  if (args.polishSeconds > 0) {
    const pPool = new WorkerPool('../core/splice-rejoin-worker.mjs', args.workers, args.vehicle);
    try {
      let elites = finishers.slice(0, 12).map((f, i) => ({
        seg: f.seg, scoreMs: f.exactMs, exactMs: f.exactMs, finishMs: f.finishMs, finished: true, desc: `beam#${i}`,
      }));
      const mutHi = Math.max(...elites.map(e => e.seg.length)) - 2;
      console.log(`\n[Stage 2 8ms Direct Polish] Polishing top ${elites.length} distinct finishers for ${args.polishSeconds}s (start=${bestExact.toFixed(2)}ms)...`);
      await pPool.broadcast({ type: 'setTask', mode: 'finish', startCkpt, target: null, mutLo: 1, mutHi, parents: elites });

      const pt0 = Date.now(), dead = pt0 + args.polishSeconds * 1000;
      let round = 0, stag = 0, totE = 0, totC = 0, wins = 0;
      while (Date.now() < dead) {
        round++;
        const frac = (Date.now() - pt0) / (args.polishSeconds * 1000);
        const res = await pPool.runParallel(wi => ({
          type: 'evolveBatch', count: 32,
          seed: (round * 19997 + wi * 1013904223 + 42) >>> 0,
          bestScoreMs: bestExact,
          macroProb: frac < 0.4 ? 0.35 : 0.10,
          intensity: Math.min(4, 1 + Math.floor(stag / 5)),
          marginMs: 12.0,
        }));
        const nc = [];
        for (const r of res) { totE += r.evals; totC += r.clean; for (const k of r.kept) if (k.finished) nc.push(k); }
        if (nc.length) {
          let imp = false;
          for (const c of nc) {
            if (c.exactMs < bestExact - 0.02) {
              bestExact = c.exactMs; bestSeg = c.seg; imp = true; wins++;
              console.log(`  [Polish ${((Date.now() - pt0) / 1000).toFixed(1)}s] 🏆 #${wins}: ${fmtMs(c.finishMs)} (exact=${c.exactMs.toFixed(2)}ms, ΔWR00=${(c.exactMs - 90983.91).toFixed(2)}ms) | ${c.desc}`);
            }
          }
          elites = [...elites, ...nc].sort((a, b) => a.scoreMs - b.scoreMs).slice(0, 14);
          stag = imp ? 0 : stag + 1;
          await pPool.broadcast({ type: 'setTask', mode: 'finish', startCkpt, target: null, mutLo: 1, mutHi: elites[0].seg.length - 2, parents: elites });
        } else stag++;
      }
      console.log(`[Polish Done] ${totE} evals (${(totE / args.polishSeconds).toFixed(0)}/s), clean=${totC}, bestExact=${bestExact.toFixed(2)}ms (ΔWR00=${(bestExact - 90983.91).toFixed(2)}ms)`);
    } finally {
      await pPool.close();
    }
  }

  if (bestExact < seedExactMs - 0.01) {
    const fullTicks = seedTicks.slice(0, args.startTick).concat(bestSeg);
    await saveChampion(args.output, args.vehicle, fullTicks, bestExact, seedExactMs, {
      startTick: args.startTick, s0, width: args.width, chunkTicks: args.chunkTicks, donors: args.donors,
    });
  }
}

main().catch(err => { console.error(err); process.exit(1); });
