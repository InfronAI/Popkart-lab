import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import { atomicJson, readJson } from '../../../apps/training-lab/src/storage.mjs';
import { exportSimulationKsv } from '../../../apps/training-lab/src/replays.mjs';
import {
  createFastSim,
  buildReferenceProfile,
  evaluateFidelity,
  verifyExactParity,
} from '../core/i5gs-teacher-solver.mjs';
import {
  buildGoldenTable,
  runClosedLoopTeacher,
} from '../core/i5gs-closed-loop-teacher.mjs';

function parseArgs(argv) {
  const opts = {
    input: null,
    output: null,
    rounds: 24,
    workers: Math.max(1, Math.min(8, os.cpus().length - 2)),
    trainOffsets: [-0.30, -0.15, 0.00, 0.15, 0.30],
    holdoutOffsets: [-0.38, -0.34, -0.26, -0.22, -0.18, -0.12, -0.08, -0.04, 0.04, 0.08, 0.12, 0.18, 0.22, 0.26, 0.34, 0.38],
    useClosedLoop: false,
    maxTimePenaltyMs: 180,
  };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const val = argv[++i];
    if (a === '--rounds') opts.rounds = Number(val);
    else if (a === '--workers') opts.workers = Number(val);
    else if (a === '--closed-loop') opts.useClosedLoop = val !== 'false';
    else if (a === '--train-offsets') opts.trainOffsets = val.split(',').map(Number);
    else if (a === '--holdout-offsets') opts.holdoutOffsets = val.split(',').map(Number);
    else if (a === '--max-time-penalty') opts.maxTimePenaltyMs = Number(val);
    else throw new Error(`Unknown option: ${a}`);
  }
  opts.input = pos[0];
  opts.output = pos[1];
  assert.ok(opts.input && opts.output, 'Usage: harden-i5gs-teacher <input.json> <output.json> [--rounds 24] [--closed-loop false] [--workers 8]');
  return opts;
}

class HardenPool {
  constructor(count, workerData) {
    this.count = count;
    this.workerData = workerData;
    this.workers = [];
    this.nextBatchId = 1;
  }

  async init() {
    const workerUrl = new URL('../core/i5gs-harden-worker.mjs', import.meta.url);
    const bootstrapUrl = new URL('../../../apps/training-lab/src/bootstrap.mjs', import.meta.url).href;
    await Promise.all(Array.from({ length: this.count }, () => new Promise((resolve, reject) => {
      const w = new Worker(workerUrl, { workerData: this.workerData, execArgv: ['--import', bootstrapUrl] });
      const onReady = msg => {
        if (msg?.ready) { w.off('message', onReady); this.workers.push(w); resolve(); }
      };
      w.on('message', onReady);
      w.once('error', reject);
    })));
  }

  async evaluateBatch(tasks, offsets, useClosedLoop) {
    if (!tasks.length) return [];
    const batchId = this.nextBatchId++;
    const chunks = Array.from({ length: this.workers.length }, () => []);
    for (let i = 0; i < tasks.length; i++) chunks[i % this.workers.length].push(tasks[i]);
    const parts = await Promise.all(chunks.map((chunk, wi) => {
      if (!chunk.length) return Promise.resolve([]);
      const w = this.workers[wi];
      return new Promise((resolve, reject) => {
        const onErr = err => { w.off('message', onMsg); reject(err); };
        const onMsg = msg => {
          if (msg?.batchId === batchId) { w.off('message', onMsg); w.off('error', onErr); resolve(msg.results); }
        };
        w.on('message', onMsg);
        w.once('error', onErr);
        w.postMessage({ batchId, tasks: chunk, offsets, useClosedLoop });
      });
    }));
    const byId = new Map();
    for (const part of parts) for (const r of part) byId.set(r.id, r);
    return tasks.map(t => byId.get(t.id));
  }

  async close() {
    await Promise.all(this.workers.map(w => w.terminate()));
  }
}

function toRuns(keys) {
  const runs = [];
  for (let i = 0; i < keys.length; i++) {
    const m = keys[i];
    if (runs.length && runs.at(-1).mask === m) runs.at(-1).len++;
    else runs.push({ mask: m, start: i, len: 1 });
  }
  return runs;
}

function rankResult(a, b) {
  // Primary: maximize zero-crash completions across all training offsets
  if (a.cleanCount !== b.cleanCount) return b.cleanCount - a.cleanCount;
  // Secondary: minimize total crashes across all training offsets
  if (a.totalCrashes !== b.totalCrashes) return a.totalCrashes - b.totalCrashes;
  // Tertiary: push first crash later if any crashes remain
  if (a.totalCrashes > 0 && a.firstCrashTickMin !== b.firstCrashTickMin) {
    return (b.firstCrashTickMin ?? 99999) - (a.firstCrashTickMin ?? 99999);
  }
  // Finally: optimize mean fidelity score
  return a.meanScore - b.meanScore;
}

async function main() {
  const t0 = performance.now();
  const opts = parseArgs(process.argv.slice(2));
  const seed = readJson(opts.input);
  console.log('=== Multi-Offset Teacher Hardening ===');
  console.log({
    input: opts.input,
    output: opts.output,
    profile: seed.profile,
    endStation: seed.endStation,
    trainOffsets: opts.trainOffsets,
    holdoutCount: opts.holdoutOffsets.length,
    useClosedLoop: opts.useClosedLoop,
    rounds: opts.rounds,
  });

  const sim = await createFastSim({ profile: seed.profile, dualAuto: seed.dualAuto });
  const ref = buildReferenceProfile(sim.road, seed.endStation);
  const evalOpts = {
    targetEndArc: ref.gateArc,
    requireStockAtEnd: opts.endStation <= 410 ? 1 : 0,
    maxAllowedSlipDeg: opts.endStation <= 410 ? 76 : 82,
  };
  const controllerParams = {
    launchStartTick: 2,
    launchEndTick: 22, // Pure straight launch zone only (before S-curve!)
    launchVelGain: 0.20,
    launchDeadband: 0.012,
    midDeadband: 0.45,
    midVelGain: 0.18,
    useArcSync: false,
    nitroLeadArc: 0.5,
  };

  const pool = new HardenPool(opts.workers, {
    profile: seed.profile,
    dualAuto: seed.dualAuto,
    endStation: seed.endStation,
    evalOpts,
    controllerParams,
  });
  await pool.init();

  try {
    let curKeys = [...seed.keys, ...Array(16).fill(1)];
    const [initEval] = await pool.evaluateBatch([{ id: 0, keys: curKeys }], opts.trainOffsets, opts.useClosedLoop);
    assert.ok(initEval.valid, 'Seed trajectory invalid at offset=0');
    let curBest = initEval;
    const baseSeedTimeMs = curBest.baseTimeMs;

    console.log(`[Init] clean=${curBest.cleanCount}/${curBest.totalOffsets} crashes=${curBest.totalCrashes} firstCrashTick=${curBest.firstCrashTickMin} baseTime=${curBest.baseTimeMs.toFixed(1)}ms meanScore=${curBest.meanScore.toFixed(1)}`);

    const steerMasks = [1, 1 | 4, 1 | 8, 1 | 4 | 16, 1 | 8 | 16, 1 | 4 | 8 | 16, 1 | 16, 4, 8, 2 | 4, 2 | 8];

    let stuckCount = 0;
    for (let round = 1; round <= opts.rounds; round++) {
      const activeLen = curBest.baseGateTick;
      const runs = toRuns(curKeys.slice(0, activeLen + 8));
      const proposals = [];
      let nextId = 1;
      const seen = new Set([curKeys.join(',')]);
      const propose = arr => {
        const key = arr.join(',');
        if (!seen.has(key)) {
          seen.add(key);
          proposals.push({ id: nextId++, keys: arr });
        }
      };

      // Focus window expands upstream when stuck!
      const focusEnd = curBest.firstCrashTickMin ? Math.min(activeLen, curBest.firstCrashTickMin) : activeLen;
      const backSpan = stuckCount === 0 ? 95 : stuckCount === 1 ? 180 : focusEnd;
      const focusStart = curBest.firstCrashTickMin ? Math.max(2, focusEnd - backSpan) : 2;
      const deltas = stuckCount === 0 ? [-4, -3, -2, -1, 1, 2, 3, 4] : [-8, -6, -5, -4, -3, -2, -1, 1, 2, 3, 4, 5, 6, 8];

      // 1. Boundary shifts inside focus window
      for (let r = 0; r < runs.length - 1; r++) {
        const a = runs[r], b = runs[r + 1];
        const boundary = b.start;
        if (boundary < focusStart || boundary > focusEnd) continue;
        for (const delta of deltas) {
          const nb = boundary + delta;
          if (nb <= a.start || nb >= b.start + b.len) continue;
          const copy = curKeys.slice();
          if (delta > 0) for (let k = boundary; k < nb; k++) copy[k] = a.mask;
          else for (let k = nb; k < boundary; k++) copy[k] = b.mask;
          propose(copy);
        }
      }

      // 2. Targeted 2-, 4-, 6-tick steering/drift/brake insertions inside focus window
      const widths = stuckCount === 0 ? [2, 4] : [3, 6];
      const step = curBest.firstCrashTickMin ? (stuckCount === 0 ? 4 : 6) : 8;
      for (let t = focusStart; t < focusEnd - 2; t += step) {
        const orig = curKeys[t];
        for (const m of steerMasks) {
          if (m === orig) continue;
          for (const w of widths) {
            if (t + w >= focusEnd) continue;
            const copy = curKeys.slice();
            for (let k = t; k < t + w; k++) copy[k] = (copy[k] & 32) | m;
            propose(copy);
          }
        }
      }

      const batch = proposals.slice(0, 720);
      if (!batch.length) break;
      const results = await pool.evaluateBatch(batch, opts.trainOffsets, opts.useClosedLoop);

      // Filter valid candidates respecting max time budget at offset=0
      let bestCand = null;
      for (let i = 0; i < results.length; i++) {
        const r = results[i];
        if (!r.valid) continue;
        if (r.baseTimeMs > baseSeedTimeMs + opts.maxTimePenaltyMs) continue;
        if (rankResult(r, curBest) < 0) {
          if (!bestCand || rankResult(r, bestCand.res) < 0) {
            bestCand = { res: r, keys: batch[i].keys };
          }
        }
      }

      if (!bestCand) {
        stuckCount++;
        console.log(`[Round ${round}] no improvement (tested ${batch.length}, clean=${curBest.cleanCount}/${curBest.totalOffsets}, stuck=${stuckCount})`);
        if (curBest.cleanCount === curBest.totalOffsets || stuckCount >= 3) break;
        continue;
      }

      stuckCount = 0;
      curKeys = bestCand.keys;
      curBest = bestCand.res;
      console.log(`[Round ${round}] tested=${batch.length} clean=${curBest.cleanCount}/${curBest.totalOffsets} crashes=${curBest.totalCrashes} firstCrash=${curBest.firstCrashTickMin} baseTime=${curBest.baseTimeMs.toFixed(1)}ms meanTime=${curBest.meanTimeMs?.toFixed(1)}ms meanScore=${curBest.meanScore.toFixed(1)} meanPosRmse=${curBest.meanPosRmse.toFixed(2)}m`);
    }

    // Final trim & exact parity verification at offset=0
    const finalKeys = curKeys.slice(0, curBest.baseGateTick + 2);
    const { fast: baseFast, snapshot: baseSnap, keys: trimmedKeys } = await verifyExactParity(finalKeys, {
      profile: seed.profile,
      dualAuto: seed.dualAuto,
      startOffset: 0,
      endStation: seed.endStation,
    });
    const baseFidelity = evaluateFidelity(baseFast, ref);

    // Full independent evaluation on BOTH trainOffsets and holdoutOffsets!
    const golden = buildGoldenTable({ keys: trimmedKeys, startOffset: 0 }, sim, ref);
    function evalSet(offsets) {
      const rows = [];
      for (const off of offsets) {
        let res, fid;
        if (opts.useClosedLoop) {
          const out = runClosedLoopTeacher(sim, ref, golden, {
            startOffset: off,
            maxTicks: trimmedKeys.length + 40,
            params: controllerParams,
          });
          res = out.result;
          fid = out.fidelity;
        } else {
          res = sim.runSequence([...trimmedKeys, ...Array(24).fill(1)], {
            startOffset: off,
            captureTrace: true,
            stopAtGate: (x0, z0, x1, z1, t0, t1) => ref.gate.detect(x0, z0, x1, z1, t0, t1),
          });
          fid = evaluateFidelity(res, ref);
        }
        rows.push({
          offset: off,
          finished: fid.finished,
          crashes: fid.crashes,
          timeMs: fid.timeMs,
          timeRatioPct: fid.timeRatioPct,
          exitKph: fid.exitKph,
          exitStock: fid.exitStock,
          exitGauge: fid.exitGauge,
          posRmse: fid.posRmse,
          speedMae: fid.speedMae,
          slipCorr: fid.slipCorr,
          nitroAlign: fid.nitroAlign,
        });
      }
      const clean = rows.filter(r => r.finished && r.crashes === 0);
      const times = clean.map(r => r.timeMs).sort((a, b) => a - b);
      return {
        total: rows.length,
        clean: clean.length,
        cleanRatePct: +(100 * clean.length / rows.length).toFixed(1),
        totalCrashes: rows.reduce((s, r) => s + r.crashes, 0),
        medianTimeMs: times.length ? +times[Math.floor(times.length / 2)].toFixed(2) : null,
        maxTimeMs: times.length ? +times.at(-1).toFixed(2) : null,
        meanTimeRatioPct: clean.length ? +(clean.reduce((s, r) => s + r.timeRatioPct, 0) / clean.length).toFixed(2) : null,
        meanSlipCorr: clean.length ? +(clean.reduce((s, r) => s + r.slipCorr, 0) / clean.length).toFixed(4) : null,
        meanNitroAlignPct: clean.length ? +(100 * clean.reduce((s, r) => s + r.nitroAlign, 0) / clean.length).toFixed(1) : null,
        meanPosRmseM: clean.length ? +(clean.reduce((s, r) => s + r.posRmse, 0) / clean.length).toFixed(3) : null,
        rows,
      };
    }

    const trainEval = evalSet(opts.trainOffsets);
    const holdoutEval = evalSet(opts.holdoutOffsets);

    console.log('\n=== HARDENED TEACHER SUMMARY ===');
    console.log('Offset=0:', {
      timeMs: +baseFidelity.timeMs.toFixed(2),
      timeRatioPct: +baseFidelity.timeRatioPct.toFixed(2),
      exitKph: +baseFidelity.exitKph.toFixed(2),
      crashes: baseFidelity.crashes,
      posRmseM: +baseFidelity.posRmse.toFixed(3),
      slipCorr: +baseFidelity.slipCorr.toFixed(4),
      nitroAlignPct: +(baseFidelity.nitroAlign * 100).toFixed(1),
    });
    console.log('Train offsets:', { ...trainEval, rows: undefined });
    console.log('Independent Holdout offsets:', { ...holdoutEval, rows: undefined });

    mkdirSync(path.dirname(path.resolve(opts.output)), { recursive: true });
    const baseNoExt = opts.output.replace(/\.json$/i, '');
    writeFileSync(baseNoExt + '.ksv', exportSimulationKsv(baseSnap));
    atomicJson(baseNoExt + '.replay.json', { ...baseSnap, keys: trimmedKeys, physicsProfile: seed.profile, physicsPatch: sim.patch });

    atomicJson(opts.output, {
      version: 1,
      referenceHash: ref.hash,
      source: opts.input,
      profile: seed.profile,
      physicsPatch: sim.patch,
      dualAuto: seed.dualAuto,
      endStation: seed.endStation,
      useClosedLoop: opts.useClosedLoop,
      controllerParams,
      gateTick: trimmedKeys.length,
      keys: trimmedKeys,
      runs: toRuns(trimmedKeys),
      fidelity: baseFidelity,
      trainEval,
      holdoutEval,
      elapsedSec: +((performance.now() - t0) / 1000).toFixed(2),
    });
    console.log(`Saved hardened teacher -> ${opts.output}`);
  } finally {
    await pool.close();
  }
}

await main();
