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

const WORKER_URL = new URL('../core/wr1636-polish-worker.mjs', import.meta.url);
const BOOTSTRAP_PATH = fileURLToPath(new URL('../../../apps/training-lab/src/bootstrap.mjs', import.meta.url));

function parseArgs(argv) {
  const opts = {
    seed: 'experiments/highway/references/world-records/1/snapshot_1m31s296_kart1636.json',
    vehicleId: null,
    output: 'results/wr-1636/record-1636-polish',
    workers: 8,
    rounds: 4,
    horizonTicks: 420,
    ckptStride: 60,
    maxShift: 3,
    topVerify: 24,
    stabilizeTop: 48,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const v = argv[++i];
    if (a === '--seed') opts.seed = v;
    else if (a === '--vehicle') opts.vehicleId = Number(v);
    else if (a === '--output') opts.output = v;
    else if (a === '--workers') opts.workers = Number(v);
    else if (a === '--rounds') opts.rounds = Number(v);
    else if (a === '--horizon') opts.horizonTicks = Number(v);
    else if (a === '--max-shift') opts.maxShift = Number(v);
    else if (a === '--top-verify') opts.topVerify = Number(v);
    else if (a === '--stabilize-top') opts.stabilizeTop = Number(v);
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

class Pool {
  constructor(n, vehicleId = WR1636_VEHICLE_ID) {
    this.workers = [];
    this.pending = new Map();
    this.nextId = 1;
    for (let i = 0; i < n; i++) {
      const w = new Worker(WORKER_URL, { execArgv: ['--import', BOOTSTRAP_PATH], workerData: { vehicleId } });
      w.on('message', (m) => {
        const p = this.pending.get(m.reqId);
        if (!p) return;
        this.pending.delete(m.reqId);
        if (m.type === 'error') p.reject(new Error(m.message));
        else p.resolve(m.results);
      });
      w.on('error', (err) => {
        for (const [, p] of this.pending) p.reject(err);
        this.pending.clear();
      });
      this.workers.push(w);
    }
  }
  async setRefPts(refPts) {
    await Promise.all(this.workers.map(w => new Promise((resolve, reject) => {
      const reqId = this.nextId++;
      this.pending.set(reqId, { resolve, reject });
      w.postMessage({ type: 'setRefPts', reqId, refPts });
    })));
  }
  async evalStabilized(checkpoints, baseTicks, jobs, bestFinishMs, bestExactMs) {
    const n = this.workers.length;
    const chunks = Array.from({ length: n }, () => []);
    for (let i = 0; i < jobs.length; i++) chunks[i % n].push(jobs[i]);
    const promises = [];
    for (let i = 0; i < n; i++) {
      if (!chunks[i].length) continue;
      const reqId = this.nextId++;
      promises.push(new Promise((resolve, reject) => {
        this.pending.set(reqId, { resolve, reject });
        this.workers[i].postMessage({ type: 'evalStabilized', reqId, checkpoints, baseTicks, jobs: chunks[i], bestFinishMs, bestExactMs });
      }));
    }
    return (await Promise.all(promises)).flat();
  }
  async eval(checkpoints, baseTicks, jobs, fullRace = false) {
    const n = this.workers.length;
    const chunks = Array.from({ length: n }, () => []);
    for (let i = 0; i < jobs.length; i++) chunks[i % n].push(jobs[i]);
    const promises = [];
    for (let i = 0; i < n; i++) {
      if (!chunks[i].length) continue;
      const reqId = this.nextId++;
      promises.push(new Promise((resolve, reject) => {
        this.pending.set(reqId, { resolve, reject });
        this.workers[i].postMessage({ type: 'eval', reqId, checkpoints, baseTicks, jobs: chunks[i], fullRace });
      }));
    }
    return (await Promise.all(promises)).flat();
  }
  async close() {
    await Promise.all(this.workers.map(w => w.terminate()));
  }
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

function applyPatches(baseTicks, patches) {
  const copy = baseTicks.map(e => e.map(x => ({ ...x })));
  for (const [t, ev] of patches) {
    if (t >= 0 && t < copy.length) copy[t] = ev.map(x => ({ ...x }));
  }
  return copy;
}

async function traceBase(baseTicks, ckptStride, vehicleId = WR1636_VEHICLE_ID) {
  const s = await createWr1636Session({ vehicleId, startOffset: 0, recordReplay: false, recordEdges: false });
  const ckpts = [];
  const ckptIdxByTick = new Map();
  const progs = new Float64Array(baseTicks.length + 1);
  const speeds = new Float64Array(baseTicks.length + 1);
  const exs = new Float64Array(baseTicks.length + 1);
  const slots = new Uint8Array(baseTicks.length + 1);
  const gauges = new Float64Array(baseTicks.length + 1);
  const refPts = [];

  let finishTick = baseTicks.length;
  let exactFinishMs = Infinity;
  const trackLen2 = s.track.length * 2;
  for (let i = 0; i < baseTicks.length; i++) {
    if (i % ckptStride === 0) {
      ckptIdxByTick.set(i, ckpts.length);
      ckpts.push(s.captureCheckpoint());
    }
    progs[i] = s.courseProgress();
    const r = s.stepEdges(baseTicks[i]);
    progs[i + 1] = r.distance;
    speeds[i + 1] = r.speedKmh;
    const v = s.vehicle;
    const b = v.body;
    const vx = b.linearVelocity.x, vz = b.linearVelocity.z;
    refPts.push({
      tick: i,
      prog: r.distance,
      x: b.position.x,
      z: b.position.z,
      vHdg: r.speedKmh > 5 ? Math.atan2(vx, vz) : Math.atan2(b.forward.x, b.forward.z),
    });
    exs[i + 1] = v.timeAttackTachometerGauges().instantRatio;
    slots[i + 1] = v.timeAttackSpeedSlots().filter(x => x >= 0).length;
    gauges[i + 1] = v.mainGaugeRatio();
    if (r.finished) {
      finishTick = i + 1;
      const stepM = Math.max(0.01, progs[i + 1] - progs[i]);
      exactFinishMs = r.elapsedMs - ((progs[i + 1] - trackLen2) / stepM) * 8;
      break;
    }
  }
  return { sum: s.summary(), exactFinishMs, ckpts, ckptIdxByTick, progs, speeds, exs, slots, gauges, refPts, finishTick };
}

function buildWindowMutations(baseTicks, activeEvents, finishTick, ckptStride, ckptIdxByTick, progs, horizonTicks, maxShift) {
  const jobs = [];
  let nextId = 1;

  for (let ei = 0; ei < activeEvents.length; ei++) {
    const idx = activeEvents[ei];
    if (idx < 6 || idx >= finishTick - 4) continue;
    const startTick = Math.max(0, Math.floor((idx - maxShift - 2) / ckptStride) * ckptStride);
    const ckptIdx = ckptIdxByTick.get(startTick);
    if (ckptIdx === undefined) continue;
    const endTick = Math.min(finishTick + 40, idx + horizonTicks);
    const targetTick = Math.min(finishTick - 2, idx + horizonTicks - 40);
    const targetProg = targetTick < finishTick - 2 ? progs[targetTick] : null;
    const baseMs = targetTick * 8;

    // 1. Single-event time shift (-maxShift .. +maxShift)
    for (let d = -maxShift; d <= maxShift; d++) {
      if (d === 0) continue;
      const dst = idx + d;
      if (dst <= startTick || dst >= baseTicks.length) continue;
      jobs.push({
        id: nextId++,
        desc: `shift(${idx}, ${d > 0 ? '+' : ''}${d})`,
        ckptIdx,
        startTick,
        endTick,
        targetProg,
        baseMs,
        targetTick,
        patches: [
          [idx, []],
          [dst, [...baseTicks[dst], ...baseTicks[idx]]],
        ],
      });
    }

    // 2. Single-sub-edge shift when a tick has multiple edges (split them by ±1..±2 ticks!)
    if (baseTicks[idx].length >= 2) {
      for (let k = 0; k < baseTicks[idx].length; k++) {
        const edge = baseTicks[idx][k];
        const rest = baseTicks[idx].filter((_, j) => j !== k);
        for (const d of [-2, -1, 1, 2]) {
          const dst = idx + d;
          if (dst <= startTick || dst >= baseTicks.length) continue;
          jobs.push({
            id: nextId++,
            desc: `split(${idx}[${k}], ${d > 0 ? '+' : ''}${d})`,
            ckptIdx,
            startTick,
            endTick,
            targetProg,
            baseMs,
            targetTick,
            patches: [
              [idx, rest],
              [dst, [...baseTicks[dst], edge]],
            ],
          });
        }
      }
    }

    // 3. Coupled pair shift: shift event[ei] and event[ei+1] together by ±1, ±2 if within 24 ticks!
    if (ei + 1 < activeEvents.length) {
      const idx2 = activeEvents[ei + 1];
      if (idx2 - idx <= 24 && idx2 < finishTick - 4) {
        for (const d of [-2, -1, 1, 2]) {
          const d1 = idx + d, d2 = idx2 + d;
          if (d1 <= startTick || d2 >= baseTicks.length) continue;
          const map = new Map();
          map.set(idx, []);
          map.set(idx2, []);
          const addTo = (t, arr) => {
            const cur = map.has(t) ? map.get(t) : baseTicks[t].slice();
            map.set(t, [...cur, ...arr]);
          };
          addTo(d1, baseTicks[idx]);
          addTo(d2, baseTicks[idx2]);
          jobs.push({
            id: nextId++,
            desc: `pair(${idx}+${idx2}, ${d > 0 ? '+' : ''}${d})`,
            ckptIdx,
            startTick,
            endTick,
            targetProg,
            baseMs,
            targetTick,
            patches: [...map.entries()],
          });
        }
      }
    }
  }
  return jobs;
}

async function saveWinner(outPrefix, baseTicks, meta, vehicleId = WR1636_VEHICLE_ID) {
  const asset = loadKartAsset(vehicleId);
  const edgeObjs = baseTicks.map((edges, tick) => ({ tick, timeMs: tick * WR1636_TICK_MS, edges }));
  const sRec = await replayWr1636EdgeTicks(edgeObjs, { vehicleId, recordReplay: true, stopOnFinish: true });
  const sum = sRec.summary();
  assert.equal(sum.completed, true);
  assert.equal(sum.hardCrashes, 0);
  assert.equal(sum.autoResets, 0);
  assert.equal(sRec.vehicle.dualBoostAuto, false);

  const sVer = await replayWr1636EdgeTicks(sRec.getRecordedEdgeTicks(), { vehicleId, recordReplay: false, stopOnFinish: true });
  const parityDiffM = Math.hypot(
    sRec.vehicle.body.position.x - sVer.vehicle.body.position.x,
    sRec.vehicle.body.position.y - sVer.vehicle.body.position.y,
    sRec.vehicle.body.position.z - sVer.vehicle.body.position.z,
  );
  assert.ok(parityDiffM < 1e-6, `Parity mismatch: ${parityDiffM}m`);

  const id = path.basename(outPrefix);
  const record = {
    id,
    rank: 0,
    vehicleId: asset.vehicleId,
    vehicleName: asset.vehicleName,
    trackId: 'village_R01',
    physicsProfile: `stock-${asset.vehicleId}`,
    engineGrade: asset.grade,
    tickMs: WR1636_TICK_MS,
    summary: {
      ...sum,
      finishTime: fmt(sum.finishMs),
      parityEndPosDiffM: +parityDiffM.toFixed(6),
      deltaVsWr1Ms: sum.finishMs - 91296,
    },
    meta,
  };
  const replayJson = sRec.buildWebReplayJson({
    id,
    label: `${asset.vehicleName} (${asset.vehicleId}) 8ms Refined Record (${fmt(sum.finishMs)})`,
    kind: 'wr1636-record',
    vehicleName: asset.vehicleName,
    parityEndPosDiffM: +parityDiffM.toFixed(6),
    deltaVsWr1Ms: sum.finishMs - 91296,
    ...meta,
  });
  const trajJson = buildKartwebTrajectory(replayJson, { generator: 'popkart-lab-polish' });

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
  const seed = loadSeedEdgeTicks(opts.seed);
  const vehicleId = opts.vehicleId ?? seed.vehicleId;
  let champTicks = seed.ticks;
  const pool = new Pool(opts.workers, vehicleId);

  try {
    let trace = await traceBase(champTicks, opts.ckptStride, vehicleId);
    let champMs = trace.sum.finishMs;
    let champExactMs = trace.exactFinishMs;
    console.log(`Loaded seed (kart=${vehicleId}): ${fmt(champMs)} (exact=${champExactMs.toFixed(2)}ms, L1=${fmt(trace.sum.lap1Ms)}, L2=${fmt(trace.sum.lap2Ms)}, hardCr=${trace.sum.hardCrashes}, grz=${trace.sum.chargerGrazes})`);

    for (let round = 1; round <= opts.rounds; round++) {
      const active = [];
      for (let i = 0; i < trace.finishTick; i++) if (champTicks[i].length) active.push(i);
      const jobs = buildWindowMutations(
        champTicks, active, trace.finishTick, opts.ckptStride, trace.ckptIdxByTick,
        trace.progs, opts.horizonTicks, opts.maxShift,
      );
      console.log(`\n=== Round ${round}/${opts.rounds}: scanning ${jobs.length} exact 8ms edge mutations across ${active.length} events ===`);
      const tR = performance.now();
      const res = await pool.eval(trace.ckpts, champTicks, jobs, false);

      // Rank candidates by continuous sub-tick local time gain + speed/energy credit
      const jobById = new Map(jobs.map(j => [j.id, j]));
      const promising = [];
      for (const r of res) {
        if (r.aborted) continue;
        const j = jobById.get(r.id);
        let gainMs = 0;
        if (j.targetProg === null) {
          if (!r.completed) continue;
          gainMs = champExactMs - (r.exactFinishMs ?? r.finishMs);
        } else {
          if (!Number.isFinite(r.exactReachMs ?? r.reachMs)) continue;
          const baseV = trace.speeds[j.targetTick];
          const baseEx = trace.exs[j.targetTick];
          const baseSl = trace.slots[j.targetTick];
          const baseG = trace.gauges[j.targetTick];
          const rawGain = j.baseMs - (r.exactReachMs ?? r.reachMs);
          const energyGain = (r.reachSpeed - baseV) * 1.6 + (r.reachSlots - baseSl) * 140 + (r.reachGauge - baseG) * 90 + (r.reachEx - baseEx) * 200;
          gainMs = rawGain + energyGain;
          if (rawGain < -1 && energyGain < 8) continue;
        }
        if (gainMs > 0.6) {
          promising.push({ job: j, r, gainMs });
        }
      }
      promising.sort((a, b) => b.gainMs - a.gainMs);
      console.log(`Local scan done in ${((performance.now() - tR) / 1000).toFixed(1)}s: ${promising.length} promising local improvements (top gain=${promising[0]?.gainMs.toFixed(2) ?? 0}ms)`);

      if (!promising.length) break;

      // Full-race verify top K diverse (spread across track) candidates!
      const toVerify = [];
      const usedRegions = new Map();
      for (const p of promising) {
        const reg = Math.floor(p.job.startTick / 160);
        const cnt = usedRegions.get(reg) || 0;
        if (cnt >= 5) continue;
        usedRegions.set(reg, cnt + 1);
        toVerify.push(p.job);
        if (toVerify.length >= opts.topVerify) break;
      }

      const fullRes = await pool.eval(trace.ckpts, champTicks, toVerify, true);
      const winners = [];
      for (const r of fullRes) {
        const exMs = r.exactFinishMs ?? r.finishMs;
        if (!r.aborted && r.completed && r.hardCrashes === 0 && r.autoResets === 0 && r.finishMs <= champMs && exMs < champExactMs - 0.02) {
          winners.push({ job: jobById.get(r.id), finishMs: r.finishMs, exactFinishMs: exMs });
        }
      }
      winners.sort((a, b) => a.exactFinishMs - b.exactFinishMs);
      console.log(`Full-race verified ${toVerify.length} candidates -> ${winners.length} STRICT IMPROVEMENTS (sub-tick & discrete)!`);
      for (const w of winners.slice(0, 12)) {
        console.log(`  [WIN] ${w.job.desc} -> ${fmt(w.finishMs)} (exact=${w.exactFinishMs.toFixed(2)}ms, -${(champExactMs - w.exactFinishMs).toFixed(2)}ms vs prev)`);
      }

      if (!winners.length && opts.stabilizeTop > 0) {
        await pool.setRefPts(trace.refPts);
        // Pick top K diverse promising candidates (preferring latest-to-earliest + highest local gain!)
        const stabJobs = [];
        const usedStabReg = new Map();
        for (const p of promising) {
          const reg = Math.floor(p.job.startTick / 200);
          if ((usedStabReg.get(reg) || 0) >= 2) continue;
          usedStabReg.set(reg, (usedStabReg.get(reg) || 0) + 1);
          stabJobs.push(p.job);
          if (stabJobs.length >= opts.stabilizeTop) break;
        }
        const tStab = performance.now();
        console.log(`Running Edge-Shift Feedback Stabilizer on ${stabJobs.length} top local improvements across ${opts.workers} cores...`);
        const stabAll = await pool.evalStabilized(trace.ckpts, champTicks, stabJobs, champMs, champExactMs);
        const stabRes = stabAll.filter(x => x.win).sort((a, b) => a.exactFinishMs - b.exactFinishMs);
        const reasonCounts = {};
        for (const x of stabAll) {
          const k = x.win ? 'WIN' : (x.failReason || 'other');
          reasonCounts[k] = (reasonCounts[k] || 0) + 1;
        }
        console.log(`Stabilized scan done in ${((performance.now() - tStab) / 1000).toFixed(1)}s -> ${stabRes.length} STRICT STABILIZED IMPROVEMENTS! Breakdown:`, reasonCounts);
        const nearMiss = stabAll.filter(x => !x.win && x.completed).sort((a, b) => a.exactFinishMs - b.exactFinishMs).slice(0, 5);
        for (const nm of nearMiss) {
          const jb = jobById.get(nm.id);
          console.log(`  [completed] ${jb.desc} -> ${fmt(nm.finishMs)} (exact=${nm.exactFinishMs.toFixed(2)}ms, +${(nm.exactFinishMs - champExactMs).toFixed(2)}ms, stabs=${nm.stabs})`);
        }
        for (const w of stabRes.slice(0, 10)) {
          const jb = jobById.get(w.id);
          console.log(`  [STAB WIN] ${jb.desc} -> ${fmt(w.finishMs)} (exact=${w.exactFinishMs.toFixed(2)}ms, -${(champExactMs - w.exactFinishMs).toFixed(2)}ms, stabs=${w.stabs} bt=${w.backtracks ?? 0})`);
        }
        if (stabRes.length) {
          const bestStab = stabRes[0];
          const jb = jobById.get(bestStab.id);
          const candTicks = champTicks.slice(0, jb.startTick).concat(bestStab.patchedSuffix);
          const chk = await traceBase(candTicks, opts.ckptStride, vehicleId);
          if (chk.sum.completed && chk.sum.hardCrashes === 0 && chk.sum.autoResets === 0 && chk.sum.finishMs <= champMs && chk.exactFinishMs < champExactMs - 0.02) {
            champTicks = candTicks.slice(0, chk.finishTick);
            champMs = chk.sum.finishMs;
            champExactMs = chk.exactFinishMs;
            trace = chk;
            const saved = await saveWinner(path.resolve(process.cwd(), opts.output), champTicks, { round, accepted: 1, stabilized: true, stabs: bestStab.stabs, exactFinishMs: +champExactMs.toFixed(2) }, vehicleId);
            console.log(`*** SAVED STABILIZED RECORD: ${fmt(saved.sum.finishMs)} (exact=${champExactMs.toFixed(2)}ms, ${saved.sum.finishMs - 90984}ms vs WR00) | L1=${fmt(saved.sum.lap1Ms)} L2=${fmt(saved.sum.lap2Ms)} | parity=${saved.parityDiffM.toFixed(6)}m ***`);
            continue;
          }
        }
      }

      if (!winners.length) {
        console.log('No single/paired or stabilized edge shift broke continuous full-race finish time in this round.');
        break;
      }

      // Greedily combine non-overlapping winners using continuous exactFinishMs!
      let accepted = 0;
      let curTicks = champTicks;
      let curMs = champMs;
      let curExactMs = champExactMs;
      const bestWin = winners[0];
      curTicks = applyPatches(curTicks, bestWin.job.patches);
      curMs = bestWin.finishMs;
      curExactMs = bestWin.exactFinishMs;
      accepted = 1;

      const usedStarts = [bestWin.job.startTick];
      for (let wi = 1; wi < winners.length; wi++) {
        const w = winners[wi];
        if (usedStarts.some(st => Math.abs(st - w.job.startTick) < 180)) continue;
        const candTicks = applyPatches(curTicks, w.job.patches);
        const chk = await traceBase(candTicks, 100000, vehicleId);
        const sm = chk.sum;
        if (sm.completed && sm.hardCrashes === 0 && sm.autoResets === 0 && sm.finishMs <= curMs && chk.exactFinishMs < curExactMs - 0.02) {
          curTicks = candTicks;
          curMs = sm.finishMs;
          curExactMs = chk.exactFinishMs;
          usedStarts.push(w.job.startTick);
          accepted++;
          console.log(`  [STACKED #${accepted}] +${w.job.desc} -> ${fmt(curMs)} (exact=${curExactMs.toFixed(2)}ms, -${(champExactMs - curExactMs).toFixed(2)}ms round gain)`);
        }
      }

      champTicks = curTicks;
      champMs = curMs;
      champExactMs = curExactMs;
      trace = await traceBase(champTicks, opts.ckptStride, vehicleId);
      const saved = await saveWinner(path.resolve(process.cwd(), opts.output), champTicks, { round, accepted, exactFinishMs: +champExactMs.toFixed(2) }, vehicleId);
      console.log(`*** SAVED NEW RECORD: ${fmt(saved.sum.finishMs)} (exact=${champExactMs.toFixed(2)}ms, ${saved.sum.finishMs - 90984}ms vs WR00) | L1=${fmt(saved.sum.lap1Ms)} L2=${fmt(saved.sum.lap2Ms)} | parity=${saved.parityDiffM.toFixed(6)}m ***`);
    }

    console.log(`\nDone in ${((performance.now() - t0) / 1000).toFixed(1)}s. Final best: ${fmt(champMs)} (exact=${champExactMs.toFixed(2)}ms, ${champMs - 90984}ms vs WR00).`);
  } finally {
    await pool.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
