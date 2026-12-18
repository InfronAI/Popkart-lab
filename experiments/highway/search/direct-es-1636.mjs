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
  WR1636_VEHICLE_ID,
  WR1636_TICK_MS,
} from '../core/wr1636-runtime.mjs';
import { buildKartwebTrajectory } from '../../../apps/training-lab/src/kartweb-export.mjs';

const WORKER_URL = new URL('../core/direct-es-worker.mjs', import.meta.url);
const BOOTSTRAP_PATH = fileURLToPath(new URL('../../../apps/training-lab/src/bootstrap.mjs', import.meta.url));

function parseArgs(argv) {
  const opts = {
    vehicleId: WR1636_VEHICLE_ID,
    seed: 'results/wr-1636/wr00-1m30s984-stock1636.trajectory.json',
    output: 'results/wr-1636/record-1636-direct-es',
    workers: 8,
    stages: [10000, 8200, 6200, 4000, 1800, 0],
    stageSeconds: 75,
    batchPerWorker: 20,
    popSize: 10,
    intensity: 1,
    focusWidth: 0,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const v = argv[++i];
    if (a === '--vehicle') opts.vehicleId = Number(v);
    else if (a === '--seed') opts.seed = v;
    else if (a === '--output') opts.output = v;
    else if (a === '--workers') opts.workers = Number(v);
    else if (a === '--stages') opts.stages = v.split(',').map(Number).filter(Number.isFinite);
    else if (a === '--stage-seconds') opts.stageSeconds = Number(v);
    else if (a === '--batch') opts.batchPerWorker = Number(v);
    else if (a === '--pop') opts.popSize = Number(v);
    else if (a === '--intensity') opts.intensity = Number(v);
    else if (a === '--focus-width') opts.focusWidth = Number(v);
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function fmt(ms) {
  if (!Number.isFinite(ms)) return 'DNF';
  const m = Math.floor(ms / 60000);
  const s = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
  return `${m}:${s}`;
}

function loadSeedEdgeTicks(filePath) {
  const data = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), filePath), 'utf8'));
  const vehicleId = data.race?.kart?.itemId ?? data.conversion?.sourceConfiguration?.kart ?? data.signature?.vehicleId ?? data.vehicleId ?? WR1636_VEHICLE_ID;
  if (Array.isArray(data.ticks)) {
    return { vehicleId, ticks: data.ticks.map(t => (t.edges || []).map(e => ({ action: e.action, down: !!e.down }))) };
  }
  if (Array.isArray(data.controls?.edgeTicks)) {
    const total = data.controls.totalTicks || Math.ceil((data.result?.timeMs || 95000) / 8);
    const arr = Array.from({ length: total }, () => []);
    for (const row of data.controls.edgeTicks) {
      if (row.tick >= 0 && row.tick < arr.length) arr[row.tick] = row.edges.map(e => ({ action: e.action, down: !!e.down }));
    }
    return { vehicleId, ticks: arr };
  }
  throw new Error('Seed file must contain ticks[] or controls.edgeTicks[]');
}

class DirectEsPool {
  constructor(n, vehicleId) {
    this.workers = [];
    this.pending = new Map();
    this.nextId = 1;
    for (let i = 0; i < n; i++) {
      const w = new Worker(WORKER_URL, { execArgv: ['--import', BOOTSTRAP_PATH], workerData: { vehicleId } });
      w.on('message', m => {
        const p = this.pending.get(m.reqId);
        if (!p) return;
        this.pending.delete(m.reqId);
        if (m.error) p.reject(new Error(m.error));
        else p.resolve(m);
      });
      w.on('error', err => {
        for (const [, p] of this.pending) p.reject(err);
        this.pending.clear();
      });
      this.workers.push(w);
    }
  }

  _send(w, payload) {
    const reqId = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(reqId, { resolve, reject });
      w.postMessage({ ...payload, reqId });
    });
  }

  async setPopulation(startCkpt, elites, sl2Spots, refProgs, refExs) {
    await Promise.all(this.workers.map(w => this._send(w, { type: 'setPopulation', startCkpt, elites, sl2Spots, refProgs, refExs })));
  }

  async runBatch(countPerWorker, baseSeed, bestFinishMs, bestExactMs, intensity, focusRange = null, acceptMarginMs = 1.2) {
    const parts = await Promise.all(this.workers.map((w, i) =>
      this._send(w, {
        type: 'runBatch',
        count: countPerWorker,
        seed: (baseSeed + i * 2654435761) >>> 0,
        bestFinishMs,
        bestExactMs,
        intensity,
        focusRange,
        acceptMarginMs,
      }),
    ));
    const allTop = [];
    let crashes = 0;
    let pruned = 0;
    let finishedCount = 0;
    for (const p of parts) {
      crashes += p.crashes;
      pruned += p.pruned;
      finishedCount += p.finishedCount;
      for (const c of p.top) allTop.push(c);
    }
    allTop.sort((a, b) => a.exactFinishMs - b.exactFinishMs);
    return { allTop, crashes, pruned, finishedCount };
  }

  async close() {
    await Promise.all(this.workers.map(w => w.terminate()));
  }
}

async function analyzeChampion(ticks, vehicleId, captureAtTick = 0) {
  const s = await createWr1636Session({ vehicleId, recordReplay: false, recordEdges: false });
  const trackLen2 = s.track.length * 2;
  let captured = null;
  let prevP = 0;
  const sl2Spots = [];
  const refProgs = [];
  const refExs = [];

  for (let i = 0; i < ticks.length; i++) {
    if (i === captureAtTick) captured = s.captureCheckpoint();
    const v = s.vehicle, rt = v.runtime;
    const sl = v.timeAttackSpeedSlots().filter(x => x >= 0).length;
    if (i >= captureAtTick && sl >= 2 && !rt.chargerActive) {
      if (rt.physicsState === 0) sl2Spots.push({ t: i - captureAtTick, delay: 0 });
      else if (rt.physicsState === 2 && rt.driftLifecycleB44 <= 0.024) {
        sl2Spots.push({ t: i - captureAtTick, delay: Math.ceil(rt.driftLifecycleB44 / 0.008) });
      }
    }
    const r = s.stepEdges(ticks[i]);
    const p = s.courseProgress();
    if (i >= captureAtTick) {
      refProgs.push(p);
      refExs.push(v.timeAttackTachometerGauges().instantRatio);
    }
    if (r.finished) {
      const exactFinishMs = r.elapsedMs - ((p - trackLen2) / Math.max(0.01, p - prevP)) * 8;
      return {
        summary: s.summary(),
        exactFinishMs,
        captured,
        sl2Spots,
        refProgs,
        refExs,
        trimmedTicks: ticks.slice(0, i + 1),
      };
    }
    prevP = p;
  }
  return { summary: s.summary(), exactFinishMs: Infinity, captured, sl2Spots, refProgs, refExs, trimmedTicks: ticks };
}

async function saveVerifiedEdgeRecord(outPrefix, edgeTicks, meta, vehicleId) {
  const asset = loadKartAsset(vehicleId);
  const formatted = edgeTicks.map((edges, tick) => ({ tick, edges }));
  const sRec = await replayWr1636EdgeTicks(formatted, { vehicleId, recordReplay: true, recordEdges: true, stopOnFinish: true });
  const sum = sRec.summary();
  assert.equal(sum.completed, true, 'Record must finish 2 laps');
  assert.equal(sum.hardCrashes, 0, 'Record must have 0 hard crashes');
  assert.equal(sum.autoResets, 0, 'Record must have 0 auto resets');
  assert.equal(sRec.vehicle.dualBoostAuto, false, 'dualBoostAuto must be false');

  const recEdges = sRec.getRecordedEdgeTicks();
  const sVer = await replayWr1636EdgeTicks(recEdges, { vehicleId, recordReplay: false, stopOnFinish: true });
  const parityDiffM = Math.hypot(
    sRec.vehicle.body.position.x - sVer.vehicle.body.position.x,
    sRec.vehicle.body.position.y - sVer.vehicle.body.position.y,
    sRec.vehicle.body.position.z - sVer.vehicle.body.position.z,
  );
  assert.ok(parityDiffM < 1e-6, `Parity mismatch: ${parityDiffM}m`);
  assert.equal(sum.finishMs, sVer.summary().finishMs, 'Edge replay finishMs mismatch');

  const id = path.basename(outPrefix);
  const replayJson = sRec.buildWebReplayJson({
    id,
    label: `${asset.vehicleName} (${asset.vehicleId}) 8ms Population Evolution Record (${fmt(sum.finishMs)})`,
    kind: 'wr1636-record',
    vehicleName: asset.vehicleName,
    parityEndPosDiffM: +parityDiffM.toFixed(6),
    deltaVsWr0Ms: sum.finishMs - 90984,
    deltaVsWr1Ms: sum.finishMs - 91296,
  });
  const trajJson = buildKartwebTrajectory(replayJson, { generator: 'popkart-lab-direct-es-1636' });

  const record = {
    id,
    rank: 0,
    vehicleId: asset.vehicleId,
    vehicleName: asset.vehicleName,
    trackId: 'village_R01',
    physicsProfile: `stock-${asset.vehicleId}`,
    engineGrade: asset.grade,
    tickMs: WR1636_TICK_MS,
    dualBoostAuto: false,
    summary: {
      ...sum,
      finishTime: fmt(sum.finishMs),
      parityEndPosDiffM: +parityDiffM.toFixed(6),
      deltaVsWr0Ms: sum.finishMs - 90984,
      deltaVsWr1Ms: sum.finishMs - 91296,
    },
    meta,
    totalTicks: edgeTicks.length,
  };

  fs.mkdirSync(path.dirname(outPrefix), { recursive: true });
  fs.writeFileSync(`${outPrefix}.json`, JSON.stringify(record));
  fs.writeFileSync(`${outPrefix}.replay.json`, JSON.stringify(replayJson));
  fs.writeFileSync(`${outPrefix}.trajectory.json`, JSON.stringify(trajJson));
  fs.writeFileSync(`${outPrefix}.ksv`, sRec.exportKsvBuffer());

  return { sum, parityDiffM };
}

async function main() {
  const t0 = performance.now();
  const opts = parseArgs(process.argv.slice(2));
  const loaded = loadSeedEdgeTicks(opts.seed);
  const vehicleId = opts.vehicleId || loaded.vehicleId;
  let champTicks = loaded.ticks;

  const initA = await analyzeChampion(champTicks, vehicleId, 0);
  champTicks = initA.trimmedTicks;
  assert.equal(initA.summary.completed, true, 'Seed must finish 2 laps');
  assert.equal(initA.summary.hardCrashes, 0, 'Seed must have 0 hard crashes');

  let bestFinishMs = initA.summary.finishMs;
  let bestExactMs = initA.exactFinishMs;
  const initialMs = bestFinishMs;
  const initialExactMs = bestExactMs;
  let lastSavedMs = bestFinishMs;

  console.log(`Direct-ES v2 (μ+λ Population) 8ms Optimizer | kart=${vehicleId} (${loadKartAsset(vehicleId).vehicleName}, PURE STOCK)`);
  console.log(`Seed: ${opts.seed} -> ${fmt(bestFinishMs)} (exact=${bestExactMs.toFixed(2)}ms, L1=${fmt(initA.summary.lap1Ms)}, L2=${fmt(initA.summary.lap2Ms)}, grz=${initA.summary.chargerGrazes})`);
  console.log(`Stages: [${opts.stages.join(', ')}] | ${opts.stageSeconds}s/stage | Pop μ=${opts.popSize} | Workers: ${opts.workers}`);

  const pool = new DirectEsPool(opts.workers, vehicleId);
  const outPrefix = path.resolve(process.cwd(), opts.output);
  let totalWins = 0;
  let totalEvals = 0;
  let rngSeed = (Date.now() & 0xffffffff) >>> 0;

  try {
    for (let si = 0; si < opts.stages.length; si++) {
      const startTick = Math.max(0, Math.min(champTicks.length - 120, opts.stages[si]));
      let curA = await analyzeChampion(champTicks, vehicleId, startTick);
      let elites = [{ suffix: champTicks.slice(startTick), exactFinishMs: bestExactMs, finishMs: bestFinishMs, tag: 'champ' }];
      await pool.setPopulation(curA.captured, elites, curA.sl2Spots, curA.refProgs, curA.refExs);

      const tStage = performance.now();
      let stageEvals = 0;
      let stageWins = 0;
      let stageFinished = 0;
      let stagePruned = 0;
      let stallBatches = 0;

      const suffixLen = elites[0].suffix.length;
      const batchPerWorker = Math.max(6, Math.min(opts.batchPerWorker * 3, Math.round((2400 / Math.max(400, suffixLen)) * opts.batchPerWorker)));
      console.log(`\n=== Stage ${si + 1}/${opts.stages.length}: startTick=${startTick} (suffix=${suffixLen} ticks = ${(suffixLen * 8 / 1000).toFixed(1)}s, batch=${batchPerWorker * opts.workers}) | best=${fmt(bestFinishMs)} (${bestExactMs.toFixed(2)}ms) ===`);

      while ((performance.now() - tStage) / 1000 < opts.stageSeconds) {
        rngSeed = (rngSeed + 1013904223) >>> 0;
        const dynIntensity = stallBatches > 8 ? Math.min(3, opts.intensity + 1) : opts.intensity;
        const focusRange = (opts.focusWidth > 0 && suffixLen > opts.focusWidth) ? [0, opts.focusWidth] : null;

        const { allTop, pruned, finishedCount } = await pool.runBatch(batchPerWorker, rngSeed, bestFinishMs, bestExactMs, dynIntensity, focusRange, 4.0);
        stageEvals += batchPerWorker * opts.workers;
        totalEvals += batchPerWorker * opts.workers;
        stageFinished += finishedCount;
        stagePruned += pruned;

        let popChanged = false;

        // 1. Check strict champion improvement first!
        const top0 = allTop[0];
        if (top0 && top0.finishMs <= bestFinishMs && top0.exactFinishMs < bestExactMs - 0.005) {
          const prevExact = bestExactMs;
          const prevDiscrete = bestFinishMs;
          const candFull = champTicks.slice(0, startTick).concat(top0.suffix);
          const verA = await analyzeChampion(candFull, vehicleId, startTick);
          if (verA.summary.completed && verA.summary.hardCrashes === 0 && verA.summary.autoResets === 0 && verA.summary.finishMs <= bestFinishMs && verA.exactFinishMs < bestExactMs - 0.005) {
            champTicks = verA.trimmedTicks;
            bestFinishMs = verA.summary.finishMs;
            bestExactMs = verA.exactFinishMs;
            curA = verA;
            elites.unshift({ suffix: champTicks.slice(startTick), exactFinishMs: bestExactMs, finishMs: bestFinishMs, tag: top0.desc });
            popChanged = true;
            stageWins++;
            totalWins++;
            stallBatches = 0;

            const gainExact = prevExact - bestExactMs;
            const elapsed = ((performance.now() - tStage) / 1000).toFixed(1);
            const discreteDrop = bestFinishMs < prevDiscrete;
            console.log(`  [${elapsed}s evals=${stageEvals}] ${discreteDrop ? '*** NEW WR' : '+ sub-tick'} ${fmt(bestFinishMs)} (exact=${bestExactMs.toFixed(2)}ms, -${gainExact.toFixed(2)}ms, total -${(initialExactMs - bestExactMs).toFixed(2)}ms) | L1=${fmt(verA.summary.lap1Ms)} L2=${fmt(verA.summary.lap2Ms)} grz=${verA.summary.chargerGrazes} | ${top0.desc.slice(0, 75)}`);

            if (bestFinishMs < lastSavedMs) {
              const saved = await saveVerifiedEdgeRecord(outPrefix, champTicks, {
                stage: si + 1,
                startTick,
                totalWins,
                totalEvals,
                exactFinishMs: +bestExactMs.toFixed(2),
                desc: top0.desc,
                seed: opts.seed,
              }, vehicleId);
              lastSavedMs = saved.sum.finishMs;
              console.log(`    >>> SAVED & VERIFIED ${fmt(saved.sum.finishMs)} (parity=${saved.parityDiffM.toFixed(6)}m, crashes=0, resets=0) -> ${outPrefix}.trajectory.json`);
            }
          }
        } else {
          stallBatches++;
        }

        // 2. Admit diverse near-best elites into population μ so multi-step basins are bridged!
        for (const c of allTop.slice(0, 8)) {
          if (c.exactFinishMs > bestExactMs + 4.0) continue;
          const dup = elites.some(e => Math.abs(e.exactFinishMs - c.exactFinishMs) < 0.015);
          if (dup) continue;
          elites.push({ suffix: c.suffix, exactFinishMs: c.exactFinishMs, finishMs: c.finishMs, tag: c.desc });
          popChanged = true;
        }
        if (popChanged) {
          elites.sort((a, b) => a.exactFinishMs - b.exactFinishMs);
          if (elites.length > opts.popSize) elites = elites.slice(0, opts.popSize);
          await pool.setPopulation(curA.captured, elites, curA.sl2Spots, curA.refProgs, curA.refExs);
        }
      }

      const stageSec = ((performance.now() - tStage) / 1000).toFixed(1);
      console.log(`Stage ${si + 1} summary: ${stageEvals} evals (${(stageEvals / Math.max(0.1, Number(stageSec))).toFixed(1)}/s), ${stageFinished} clean finishes, ${stagePruned} pruned, ${stageWins} wins (pop=${elites.length}) -> ${fmt(bestFinishMs)} (${bestExactMs.toFixed(2)}ms)`);
    }

    if (bestExactMs < initialExactMs - 0.01) {
      const saved = await saveVerifiedEdgeRecord(outPrefix, champTicks, {
        final: true,
        totalWins,
        totalEvals,
        exactFinishMs: +bestExactMs.toFixed(2),
        seed: opts.seed,
      }, vehicleId);
      console.log(`\nFINAL VERIFIED SAVE: ${fmt(saved.sum.finishMs)} (exact=${bestExactMs.toFixed(2)}ms, -${(initialExactMs - bestExactMs).toFixed(2)}ms vs seed, parity=${saved.parityDiffM.toFixed(6)}m)`);
    }
  } finally {
    await pool.close();
  }

  console.log(`\nALL DONE in ${((performance.now() - t0) / 1000).toFixed(1)}s | ${totalEvals} rollouts | ${totalWins} improvements | ${fmt(initialMs)} (${initialExactMs.toFixed(2)}ms) -> ${fmt(bestFinishMs)} (${bestExactMs.toFixed(2)}ms)`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
