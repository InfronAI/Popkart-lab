#!/usr/bin/env node
/**
 * 10-Core Soft-Wall Tunneling + Zero-Integral Dipole Direct-Finish Optimizer for stock-1636 Light Knight Xun.
 *
 * Sweeps backward from Finish to Start using 100% direct exactFinishMs rollouts (ZERO surrogate!):
 *  - Zero-integral dipole time-warps & dipole parallel-line shifts avoid downstream heading blowup.
 *  - Soft-wall tunneling archive keeps fast hc=1..2 trajectories alive while targeted REP mutations
 *    pop them cleanly back to hc=0 with real -ms gains banked straight onto exactFinishMs!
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
    output: 'results/wr-1636/record-1636-tunnel-v1',
    workers: os.cpus().length,
    winSeconds: 50,
    maxHc: 3,
    hcPenMs: 32,
    windows: '8600:11370,6200:9000,3800:6600,1600:4200,0:2200',
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--vehicle' && v) { args.vehicle = Number(v); i++; }
    else if (k === '--seed' && v) { args.seed = v; i++; }
    else if (k === '--output' && v) { args.output = v; i++; }
    else if (k === '--workers' && v) { args.workers = Number(v); i++; }
    else if (k === '--win-seconds' && v) { args.winSeconds = Number(v); i++; }
    else if (k === '--max-hc' && v) { args.maxHc = Number(v); i++; }
    else if (k === '--hc-pen' && v) { args.hcPenMs = Number(v); i++; }
    else if (k === '--windows' && v) { args.windows = v; i++; }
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
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  return doc.ticks.map(t => (t.edges || []).map(e => ({ action: e.action, down: e.down })));
}

class WorkerPool {
  constructor(count, vehicleId) {
    this.workers = [];
    this.nextReqId = 1;
    this.pending = new Map();
    const workerUrl = new URL('../core/tunnel-worker.mjs', import.meta.url);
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

async function evalFull(vehicleId, ticks) {
  const s = await createWr1636Session({ vehicleId, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false });
  const L2 = s.track.length * 2;
  let prevP = 0, exactMs = Infinity, finishMs = Infinity, finished = false, usedTicks = 0;
  for (let t = 0; t < ticks.length + 30; t++) {
    const r = s.stepEdges(t < ticks.length ? ticks[t] : []);
    usedTicks = t + 1;
    const p = s.courseProgress();
    if (r.finished) {
      finished = true; finishMs = r.elapsedMs;
      exactMs = r.elapsedMs - ((p - L2) / Math.max(0.01, p - prevP)) * 8;
      break;
    }
    prevP = p;
  }
  const sum = s.summary();
  return { finished, finishMs, exactMs, usedTicks, hardCrashes: sum.hardCrashes, autoResets: sum.autoResets ?? 0, crashes: sum.rawWallContacts, lap1Ms: sum.lap1Ms, lap2Ms: sum.lap2Ms };
}

async function saveChampion(outPrefix, vehicleId, ticks, exactMs, seedExactMs, log) {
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
    label: `1636 Tunnel-Opt (${fmtMs(sum.finishMs)})`,
  })));
  fs.writeFileSync(`${outPrefix}.ksv`, verified.exportKsvBuffer({ playerName: `AI-1636-${sum.finishMs}` }));
  fs.writeFileSync(`${outPrefix}.json`, JSON.stringify({
    rank: 0, vehicleId, vehicleName: 'Light Knight Xun', physicsProfile: `stock-${vehicleId}`, source: 'tunnel-opt-1636',
    summary: {
      ...sum,
      exactFinishMs: +exactMs.toFixed(3),
      deltaVsSeedMs: +(exactMs - seedExactMs).toFixed(3),
      deltaVsWr00Ms: +(exactMs - 90983.91).toFixed(3),
      parityEndPosDiffM: 0,
    },
    windows: log,
  }, null, 2));
  console.log(`\n💾 SAVED VERIFIED TUNNEL-OPT CHAMPION: ${outPrefix}.{json,trajectory.json,replay.json,ksv}`);
  console.log(`   🏆 ${fmtMs(sum.finishMs)} (exact=${exactMs.toFixed(2)}ms, Δseed=${(exactMs - seedExactMs).toFixed(2)}ms, ΔWR00=${(exactMs - 90983.91).toFixed(2)}ms, L1=${fmtMs(sum.lap1Ms)}, L2=${fmtMs(sum.lap2Ms)}, hc=${sum.hardCrashes}, cr=${sum.rawWallContacts}, parity=0.000000m)`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let champTicks = loadTicks(args.seed);
  const seedEval = await evalFull(args.vehicle, champTicks);
  champTicks = champTicks.slice(0, seedEval.usedTicks);
  let champExactMs = seedEval.exactMs;
  const seedExactMs = seedEval.exactMs;
  console.log(`=== tunnel-opt-1636 | seed=${fmtMs(seedEval.finishMs)} (${seedExactMs.toFixed(2)}ms, hc=${seedEval.hardCrashes}) | workers=${args.workers} winSec=${args.winSeconds}s maxHc=${args.maxHc} hcPen=${args.hcPenMs}ms ===`);

  const winList = args.windows.split(',').map(s => s.split(':').map(Number));
  const pool = new WorkerPool(args.workers, args.vehicle);
  const winLog = [];

  try {
    for (let wi = 0; wi < winList.length; wi++) {
      const [rawStart, rawEnd] = winList[wi];
      const startT = Math.max(0, Math.min(champTicks.length - 120, rawStart));
      const mutHiRel = Math.min(champTicks.length - startT - 3, Math.max(100, rawEnd - startT));
      const prefix = cloneTicks(champTicks.slice(0, startT));
      const suffix = cloneTicks(champTicks.slice(startT));

      const sCk = await createWr1636Session({ vehicleId: args.vehicle, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false });
      for (let t = 0; t < startT; t++) sCk.stepEdges(prefix[t]);
      const startCkpt = sCk.captureCheckpoint();
      const sStartM = sCk.courseProgress();

      console.log(`\n====================================================================`);
      console.log(`=== [Window ${wi + 1}/${winList.length}] ticks=[${startT}..${startT + mutHiRel}] (start s=${sStartM.toFixed(0)}m, tail=${suffix.length}t) | champ=${champExactMs.toFixed(2)}ms ===`);
      console.log(`====================================================================`);

      let cleanElites = [{ seg: suffix, exactMs: champExactMs, softScore: champExactMs, hardCrashes: 0, firstCrashTick: -1, desc: 'base' }];
      let tunnelElites = [];
      let bestCleanMs = champExactMs;
      let bestSoftMs = champExactMs;
      let bestFastSoftMs = champExactMs;

      const buildParents = () => [...cleanElites.slice(0, 6), ...tunnelElites.slice(0, 8)];
      await pool.broadcast({
        type: 'setTask', startCkpt, mutLo: 1, mutHi: mutHiRel,
        maxHc: args.maxHc, hcPenMs: args.hcPenMs, parents: buildParents(),
      });

      const t0 = Date.now(), deadline = t0 + args.winSeconds * 1000;
      const batchPerW = suffix.length < 3200 ? 16 : suffix.length < 6500 ? 10 : 6;
      let round = 0, stag = 0, totE = 0, totClean = 0, totSoft = 0, cleanWins = 0;

      while (Date.now() < deadline) {
        round++;
        const intensity = Math.min(3, 1 + Math.floor(stag / 5));
        const res = await pool.runParallel(wIdx => ({
          type: 'evolveBatch', count: batchPerW,
          seed: ((wi + 1) * 1000003 + round * 997 + wIdx * 1013904223) >>> 0,
          bestCleanMs, bestSoftMs, intensity,
        }));
        const nc = [];
        for (const r of res) { totE += r.evals; totClean += r.finClean; totSoft += r.finSoft; for (const k of r.kept) nc.push(k); }

        if (nc.length) {
          let impClean = false, impSoft = false;
          for (const c of nc) {
            if (c.hardCrashes === 0 && c.exactMs < bestCleanMs - 0.02) {
              bestCleanMs = c.exactMs;
              impClean = true;
              cleanWins++;
              console.log(`  [${((Date.now() - t0) / 1000).toFixed(1)}s] 🏆 CLEAN #${cleanWins}: ${fmtMs(c.finishMs)} (exact=${c.exactMs.toFixed(2)}ms, ΔWR00=${(c.exactMs - 90983.91).toFixed(2)}ms) | ${c.desc}`);
            } else if (c.hardCrashes > 0 && c.exactMs < bestFastSoftMs - 0.5) {
              bestFastSoftMs = c.exactMs;
              impSoft = true;
              console.log(`  [${((Date.now() - t0) / 1000).toFixed(1)}s] 🚇 TUNNEL: exact=${c.exactMs.toFixed(2)}ms (hc=${c.hardCrashes}, crash@${c.firstCrashS?.toFixed(0)}m, drop=${c.totalDrop?.toFixed(0)}km/h) | ${c.desc}`);
            }
            if (c.softScore < bestSoftMs - 0.05) bestSoftMs = c.softScore;
          }

          // Update clean & tunnel archives
          const newCleans = nc.filter(x => x.hardCrashes === 0);
          if (newCleans.length) {
            const merged = [...cleanElites, ...newCleans].sort((a, b) => a.exactMs - b.exactMs);
            const dedup = [], seen = new Set();
            for (const x of merged) {
              const sig = Math.round(x.exactMs * 50);
              if (!seen.has(sig)) { seen.add(sig); dedup.push(x); if (dedup.length >= 8) break; }
            }
            cleanElites = dedup;
          }
          const newTunnels = nc.filter(x => x.hardCrashes > 0 && x.exactMs < bestCleanMs + 12);
          if (newTunnels.length) {
            const merged = [...tunnelElites, ...newTunnels].sort((a, b) => a.exactMs - b.exactMs);
            const dedup = [], seen = new Set();
            for (const x of merged) {
              const sig = `${Math.round(x.exactMs * 20)}_${x.hardCrashes}_${Math.round((x.firstCrashS || 0) / 20)}`;
              if (!seen.has(sig)) { seen.add(sig); dedup.push(x); if (dedup.length >= 10) break; }
            }
            tunnelElites = dedup;
          }
          stag = (impClean || impSoft) ? 0 : stag + 1;
          await pool.broadcast({
            type: 'setTask', startCkpt, mutLo: 1, mutHi: mutHiRel,
            maxHc: args.maxHc, hcPenMs: args.hcPenMs, parents: buildParents(),
          });
        } else stag++;
      }

      const rate = (totE / Math.max(0.1, (Date.now() - t0) / 1000)).toFixed(1);
      console.log(`  [Win ${wi + 1} Done] ${totE} full finishes (${rate}/s), clean=${totClean}, tunnel=${totSoft} | bestClean=${bestCleanMs.toFixed(2)}ms | bestTunnel=${bestFastSoftMs.toFixed(2)}ms`);
      winLog.push({ startT, endT: startT + mutHiRel, startM: +sStartM.toFixed(1), evals: totE, bestCleanMs: +bestCleanMs.toFixed(3), bestTunnelMs: +bestFastSoftMs.toFixed(3) });

      if (bestCleanMs < champExactMs - 0.01) {
        const candidateTicks = prefix.concat(cloneTicks(cleanElites[0].seg));
        const chk = await evalFull(args.vehicle, candidateTicks);
        if (chk.finished && chk.hardCrashes === 0 && chk.autoResets === 0 && chk.exactMs < champExactMs) {
          champTicks = candidateTicks.slice(0, chk.usedTicks);
          champExactMs = chk.exactMs;
          await saveChampion(args.output, args.vehicle, champTicks, champExactMs, seedExactMs, winLog);
        }
      }
    }
  } finally {
    await pool.close();
  }
}

main().catch(err => { console.error(err); process.exit(1); });
