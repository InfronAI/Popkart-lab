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

const WORKER_URL = new URL('../core/splice-1636-worker.mjs', import.meta.url);
const BOOTSTRAP_PATH = fileURLToPath(new URL('../../../apps/training-lab/src/bootstrap.mjs', import.meta.url));

function parseArgs(argv) {
  const opts = {
    vehicleId: WR1636_VEHICLE_ID,
    seed: 'results/wr-1636/wr00-1m30s984-stock1636.trajectory.json',
    output: 'results/wr-1636/record-1636-splice',
    workers: 8,
    rounds: 3,
    windowTicks: 320,
    windowStride: 200,
    beamWidth: 32,
    bridgeBeam: 28,
    bridgeTicks: 128,
    maxShift: 5,
    startTick: 0,
    endTick: Infinity,
    skipBeam: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    if (a === '--skip-beam') { opts.skipBeam = true; continue; }
    const v = argv[++i];
    if (a === '--vehicle') opts.vehicleId = Number(v);
    else if (a === '--seed') opts.seed = v;
    else if (a === '--output') opts.output = v;
    else if (a === '--workers') opts.workers = Number(v);
    else if (a === '--rounds') opts.rounds = Number(v);
    else if (a === '--window') opts.windowTicks = Number(v);
    else if (a === '--stride') opts.windowStride = Number(v);
    else if (a === '--beam') opts.beamWidth = Number(v);
    else if (a === '--bridge-beam') opts.bridgeBeam = Number(v);
    else if (a === '--bridge-ticks') opts.bridgeTicks = Number(v);
    else if (a === '--max-shift') opts.maxShift = Number(v);
    else if (a === '--start-tick') opts.startTick = Number(v);
    else if (a === '--end-tick') opts.endTick = Number(v);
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

class SplicePool {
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

  _send(worker, payload) {
    const reqId = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(reqId, { resolve, reject });
      worker.postMessage({ ...payload, reqId });
    });
  }

  async setBase(baseTicks, refStates, refAccs) {
    await Promise.all(this.workers.map(w => this._send(w, { type: 'setBase', baseTicks, refStates, refAccs })));
  }

  async scanEdgeMutations(ckpt0, startTick, endTick, refEnd, jobs, endgame) {
    const n = this.workers.length;
    const chunks = Array.from({ length: n }, () => []);
    for (let i = 0; i < jobs.length; i++) chunks[i % n].push(jobs[i]);
    const parts = await Promise.all(chunks.map((c, i) =>
      c.length ? this._send(this.workers[i], { type: 'scanEdgeMutations', ckpt0, startTick, endTick, refEnd, jobs: c, endgame }) : { results: [] },
    ));
    return parts.flatMap(p => p.results);
  }

  async expandWindowBeam(items, stepTicks, endTick, refStatesSlice, endgame) {
    const n = this.workers.length;
    const chunks = Array.from({ length: n }, () => []);
    for (let i = 0; i < items.length; i++) chunks[i % n].push(items[i]);
    const parts = await Promise.all(chunks.map((c, i) =>
      c.length ? this._send(this.workers[i], { type: 'expandWindowBeam', items: c, stepTicks, endTick, refStatesSlice, endgame }) : { out: [] },
    ));
    return parts.flatMap(p => p.out);
  }

  async expandBridgeBeam(items, stepTicks, refTickOffset, endBridgeStep) {
    const n = this.workers.length;
    const chunks = Array.from({ length: n }, () => []);
    for (let i = 0; i < items.length; i++) chunks[i % n].push(items[i]);
    const parts = await Promise.all(chunks.map((c, i) =>
      c.length ? this._send(this.workers[i], { type: 'expandBridgeBeam', items: c, stepTicks, refTickOffset, endBridgeStep }) : { out: [] },
    ));
    return parts.flatMap(p => p.out);
  }

  async verifyFullSplices(spliceJobs, bestFinishMs, bestExactMs, maxRepairs = 4) {
    const n = this.workers.length;
    const chunks = Array.from({ length: n }, () => []);
    for (let i = 0; i < spliceJobs.length; i++) chunks[i % n].push(spliceJobs[i]);
    const parts = await Promise.all(chunks.map((c, i) =>
      c.length ? this._send(this.workers[i], { type: 'verifyFullSplices', spliceJobs: c, bestFinishMs, bestExactMs, maxRepairs }) : { verified: [] },
    ));
    return parts.flatMap(p => p.verified);
  }

  async close() {
    await Promise.all(this.workers.map(w => w.terminate()));
  }
}

async function analyzeBase(baseTicks, vehicleId, ckptStride = 40) {
  const s = await createWr1636Session({ vehicleId, recordReplay: false, recordEdges: false });
  const refStates = [];
  const refAccs = [];
  const ckpts = new Map();
  let maxP = -1e9;

  for (let t = 0; t < baseTicks.length; t++) {
    if (t % ckptStride === 0) ckpts.set(t, s.captureCheckpoint());
    // Capture held-key state BEFORE tick t executes (so splice at tick t reconciles cleanly to this!)
    refAccs.push({
      leftHeld: s.acc.leftHeld,
      rightHeld: s.acc.rightHeld,
      rawSteer: s.acc.rawSteer,
      rawDriftHeld: s.acc.rawDriftHeld,
      forwardSource: s.acc.forwardSource,
    });
    const r = s.stepEdges(baseTicks[t]);
    const v = s.vehicle, b = v.body, rt = v.runtime;
    const vx = b.linearVelocity.x, vz = b.linearVelocity.z;
    const spd = Math.hypot(vx, vz) * 3.6;
    const vF = vx * b.forward.x + vz * b.forward.z;
    const vL = vx * b.right.x + vz * b.right.z;
    const slipDeg = spd > 5 ? Math.atan2(vL, vF) * 180 / Math.PI : 0;
    const vHdg = spd > 5 ? Math.atan2(vx, vz) : Math.atan2(b.forward.x, b.forward.z);
    const p = s.courseProgress();
    if (p > maxP) maxP = p;
    const sl = v.timeAttackSpeedSlots().filter(x => x >= 0).length;
    const g = v.mainGaugeRatio();
    const act = (rt.physicsState === 3 || rt.physicsState === 10) ? Math.min(1.0, (rt.stateRemainingMs || 0) / 2900) : 0;
    const exR = v.timeAttackTachometerGauges().instantRatio;
    refStates.push({
      tick: t + 1,
      prog: p,
      maxProg: maxP,
      x: b.position.x,
      z: b.position.z,
      spd,
      slipDeg,
      vHdg,
      st: rt.physicsState,
      sl,
      g,
      nTot: sl + g * 0.8 + act,
      exR,
      exAct: rt.instantAccelerationActive ? 1 : 0,
      b50: rt.driftLifecycleB50,
    });
    if (r.finished) {
      const trackLen2 = s.track.length * 2;
      const prevP = t > 0 ? refStates[t - 1].prog : 0;
      const exactFinishMs = r.elapsedMs - ((p - trackLen2) / Math.max(0.01, p - prevP)) * 8;
      return { summary: s.summary(), exactFinishMs, refStates, refAccs, ckpts, trimmedTicks: baseTicks.slice(0, t + 1) };
    }
  }
  return { summary: s.summary(), exactFinishMs: Infinity, refStates, refAccs, ckpts, trimmedTicks: baseTicks };
}

function findSpatialMatchTick(refStates, prog, x, z, hintTick) {
  let lo = Math.max(0, hintTick - 40);
  let hi = Math.min(refStates.length - 1, hintTick + 60);
  let bestT = Math.min(refStates.length - 1, hintTick);
  let bestScore = Infinity;
  for (let i = lo; i <= hi; i++) {
    const rs = refStates[i];
    const dp = Math.abs(rs.prog - prog);
    const d = Math.hypot(rs.x - x, rs.z - z);
    const sc = dp * 1.8 + d * 0.6;
    if (sc < bestScore) {
      bestScore = sc;
      bestT = rs.tick; // tick index in baseTicks right AFTER state i!
    }
  }
  return bestT;
}

function buildWindowEdgeJobs(baseTicks, refStates, startTick, endTick, maxShift) {
  const jobs = [];
  let nextId = 1;
  const activeEvents = [];
  for (let t = Math.max(1, startTick); t < endTick - 24; t++) {
    if (baseTicks[t].length) activeEvents.push(t);
  }

  // 1. Single edge event shifts (±1..maxShift)
  for (const t of activeEvents) {
    const evList = baseTicks[t];
    for (let eIdx = 0; eIdx < evList.length; eIdx++) {
      const ev = evList[eIdx];
      // Skip individual half of a W-tap or boost pulse; move pairs as a unit instead!
      const isPulsePair = (ev.action === 2 && evList.some(x => x.action === 2 && x.down !== ev.down))
        || (ev.action === 5 && evList.some(x => x.action === 5 && x.down !== ev.down))
        || (ev.action === 8 && evList.some(x => x.action === 8 && x.down !== ev.down));
      if (isPulsePair && ev.down) continue;

      for (let d = -maxShift; d <= maxShift; d++) {
        if (d === 0) continue;
        const nt = t + d;
        if (nt < startTick || nt >= endTick - 8) continue;
        if (isPulsePair) {
          const moved = evList.filter(x => x.action === ev.action);
          const srcRem = evList.filter(x => x.action !== ev.action);
          const dstAdd = baseTicks[nt].concat(moved);
          jobs.push({ id: nextId++, patches: [[t, srcRem], [nt, dstAdd]] });
        } else {
          const srcRem = evList.filter((_, idx) => idx !== eIdx);
          const dstAdd = baseTicks[nt].concat([ev]);
          jobs.push({ id: nextId++, patches: [[t, srcRem], [nt, dstAdd]] });
        }
      }
    }
  }

  // 2. Paired steer / drift event shifts (shift down + next up together!)
  for (let i = 0; i < activeEvents.length; i++) {
    const t1 = activeEvents[i];
    for (const ev1 of baseTicks[t1]) {
      if ((ev1.action !== 0 && ev1.action !== 1 && ev1.action !== 4) || !ev1.down) continue;
      // Find matching release within 90 ticks
      let t2 = -1;
      for (let j = i + 1; j < activeEvents.length && activeEvents[j] - t1 <= 90; j++) {
        if (baseTicks[activeEvents[j]].some(x => x.action === ev1.action && !x.down)) {
          t2 = activeEvents[j];
          break;
        }
      }
      if (t2 < 0) continue;
      for (const d of [-3, -2, -1, 1, 2, 3]) {
        const nt1 = t1 + d, nt2 = t2 + d;
        if (nt1 < startTick || nt2 >= endTick - 8 || nt1 === t2 || nt2 === t1) continue;
        const map = new Map();
        const get = idx => map.has(idx) ? map.get(idx) : baseTicks[idx].slice();
        const s1 = get(t1); const i1 = s1.findIndex(x => x.action === ev1.action && x.down); if (i1 >= 0) s1.splice(i1, 1); map.set(t1, s1);
        const s2 = get(t2); const i2 = s2.findIndex(x => x.action === ev1.action && !x.down); if (i2 >= 0) s2.splice(i2, 1); map.set(t2, s2);
        const d1 = get(nt1); d1.push({ action: ev1.action, down: true }); map.set(nt1, d1);
        const d2 = get(nt2); d2.push({ action: ev1.action, down: false }); map.set(nt2, d2);
        jobs.push({ id: nextId++, patches: [...map.entries()] });
      }
    }
  }

  // 3. Fill any st=0 gaps inside window with early W-tap (if b50 > 0) or Nitro (if sl > 0)!
  for (let t = Math.max(10, startTick); t < endTick - 16; t += 2) {
    const rs = refStates[t - 1];
    if (!rs || rs.st !== 0) continue;
    if (rs.b50 > 0) {
      jobs.push({ id: nextId++, patches: [[t, baseTicks[t].concat([{ action: 2, down: false }, { action: 2, down: true }])]] });
    }
    if (rs.sl > 0) {
      jobs.push({ id: nextId++, patches: [[t, baseTicks[t].concat([{ action: 5, down: true }, { action: 5, down: false }])]] });
    }
  }

  return jobs;
}

async function runWindowMicroBeam(pool, ckpt0, startTick, endTick, refStates, beamWidth, endgame) {
  const stepTicks = 2; // 16ms resolution!
  const refSlice = refStates.slice(Math.max(0, startTick - 1), Math.min(refStates.length, endTick + 4));
  let nodes = [{ parent: null, execEdges: [], ckpt: ckpt0, tick: startTick, isRef: true, score: 0, finished: false, finishMs: null }];
  let bestFinished = null;

  for (let t = startTick; t < endTick; t += stepTicks) {
    const active = nodes.filter(n => !n.finished);
    if (!active.length) break;
    const items = active.map((n, idx) => ({ parentIdx: idx, ckpt: n.ckpt, tick0: n.tick, isRef: n.isRef }));
    const expanded = await pool.expandWindowBeam(items, stepTicks, endTick, refSlice, endgame);
    if (!expanded.length) break;

    const next = [];
    for (const e of expanded) {
      const par = active[e.parentIdx];
      const node = { ...e, parent: par };
      if (node.finished) {
        const ex = node.exactFinishMs ?? node.finishMs;
        if (!bestFinished || ex < (bestFinished.exactFinishMs ?? bestFinished.finishMs)) bestFinished = node;
      } else {
        next.push(node);
      }
    }
    if (!next.length) break;
    next.sort((a, b) => b.score - a.score);

    const chosen = [];
    const refN = next.find(n => n.isRef);
    if (refN) chosen.push(refN);
    const seen = new Set();
    for (const c of next) {
      if (chosen.length >= beamWidth) break;
      if (c === refN) continue;
      const key = `${Math.round(c.prog * 2)}_${Math.round(c.x * 2)}_${Math.round(c.z * 2)}_${c.st}_${Math.round(c.nTot * 2)}`;
      if (seen.has(key) && chosen.length >= Math.floor(beamWidth * 0.6)) continue;
      seen.add(key);
      chosen.push(c);
    }
    nodes = chosen;
  }

  function unwindEdges(node) {
    const chunks = [];
    let cur = node;
    while (cur && cur.parent) {
      chunks.push(cur.execEdges);
      cur = cur.parent;
    }
    chunks.reverse();
    return chunks.flat();
  }

  const out = [];
  if (bestFinished) {
    out.push({ finished: true, finishMs: bestFinished.finishMs, exactFinishMs: bestFinished.exactFinishMs ?? bestFinished.finishMs, windowEdges: unwindEdges(bestFinished), localScore: 1e7 - (bestFinished.exactFinishMs ?? bestFinished.finishMs) * 100 });
  }
  const refEnd = refStates[Math.min(refStates.length - 1, endTick - 1)];
  for (const n of nodes) {
    if (n.isRef) continue;
    const dp = n.prog - refEnd.prog;
    const dSpd = n.spd - refEnd.spd;
    const dN = n.nTot - refEnd.nTot;
    const dEx = (n.exR + (n.exAct ? 0.15 : 0)) - (refEnd.exR + (refEnd.exAct ? 0.15 : 0));
    if (!endgame && (dN < -0.28 || dEx < -0.05)) continue;
    const localScore = dp + dSpd * 0.055 + (endgame ? 0 : (dN * 2.2 + dEx * 12.5));
    if (localScore > 0.14 && dp > -0.10) {
      out.push({
        finished: false,
        windowEdges: unwindEdges(n),
        localScore,
        dp,
        dSpd,
        dN,
        dEx,
        prog: n.prog,
        x: n.x,
        z: n.z,
        spd: n.spd,
        ckpt: n.ckpt,
      });
    }
  }
  out.sort((a, b) => b.localScore - a.localScore);
  return out.slice(0, 10);
}

async function runBridgeReconverge(pool, cand, tMatch, bridgeTicks, bridgeBeam) {
  const stepTicks = 4;
  const steps = Math.max(8, Math.round(bridgeTicks / stepTicks));
  let nodes = [{ parent: null, execEdges: [], ckpt: cand.ckpt, matchCost: 0, finished: false, finishMs: null }];
  let bestFinished = null;

  for (let s = 0; s < steps; s++) {
    const active = nodes.filter(n => !n.finished);
    if (!active.length) break;
    const items = active.map((n, idx) => ({ parentIdx: idx, ckpt: n.ckpt, stepIndex: s }));
    const expanded = await pool.expandBridgeBeam(items, stepTicks, tMatch, s === steps - 1);
    if (!expanded.length) break;

    const next = [];
    for (const e of expanded) {
      const par = active[e.parentIdx];
      const node = { ...e, parent: par };
      if (node.finished) {
        const ex = node.exactFinishMs ?? node.finishMs;
        if (!bestFinished || ex < (bestFinished.exactFinishMs ?? bestFinished.finishMs)) bestFinished = node;
      } else {
        next.push(node);
      }
    }
    if (!next.length) break;
    next.sort((a, b) => a.matchCost - b.matchCost);
    const chosen = [];
    const seen = new Set();
    for (const c of next) {
      if (chosen.length >= bridgeBeam) break;
      const key = `${Math.round(c.prog * 2)}_${Math.round(c.dist * 4)}_${Math.round(c.dH * 25)}`;
      if (seen.has(key) && chosen.length >= Math.floor(bridgeBeam * 0.5)) continue;
      seen.add(key);
      chosen.push(c);
    }
    nodes = chosen;
  }

  function unwindEdges(node) {
    const chunks = [];
    let cur = node;
    while (cur && cur.parent) {
      chunks.push(cur.execEdges);
      cur = cur.parent;
    }
    chunks.reverse();
    return chunks.flat();
  }

  const endpoints = [];
  if (bestFinished) endpoints.push({ finished: true, finishMs: bestFinished.finishMs, bridgeEdges: unwindEdges(bestFinished) });
  nodes.sort((a, b) => a.matchCost - b.matchCost);
  for (const n of nodes.slice(0, 8)) {
    endpoints.push({ finished: false, ckpt: n.ckpt, dist: n.dist, dH: n.dH, prog: n.prog, bridgeEdges: unwindEdges(n) });
  }
  return endpoints;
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
    label: `${asset.vehicleName} (${asset.vehicleId}) 8ms Closed-Loop Stitch Record (${fmt(sum.finishMs)})`,
    kind: 'wr1636-record',
    vehicleName: asset.vehicleName,
    parityEndPosDiffM: +parityDiffM.toFixed(6),
    deltaVsWr0Ms: sum.finishMs - 90984,
    deltaVsWr1Ms: sum.finishMs - 91296,
  });
  const trajJson = buildKartwebTrajectory(replayJson, { generator: 'popkart-lab-splice-1636' });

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

function materializeWindowEdges(baseTicks, startTick, endTick, cand) {
  if (cand.windowEdges) return cand.windowEdges;
  const out = baseTicks.slice(startTick, endTick).map(ev => ev.map(x => ({ action: x.action, down: x.down })));
  for (const [t, ev] of cand.patches) {
    const idx = t - startTick;
    if (idx >= 0 && idx < out.length) out[idx] = ev.map(x => ({ action: x.action, down: x.down }));
  }
  return out;
}

async function main() {
  const t0 = performance.now();
  const opts = parseArgs(process.argv.slice(2));
  const loaded = loadSeedEdgeTicks(opts.seed);
  const vehicleId = opts.vehicleId || loaded.vehicleId;
  let baseTicks = loaded.ticks;

  let analysis = await analyzeBase(baseTicks, vehicleId, 40);
  baseTicks = analysis.trimmedTicks;
  assert.equal(analysis.summary.completed, true, 'Seed must finish 2 laps');
  assert.equal(analysis.summary.hardCrashes, 0, 'Seed must have 0 hard crashes');
  let bestFinishMs = analysis.summary.finishMs;
  let bestExactMs = analysis.exactFinishMs;
  const initialMs = bestFinishMs;
  const initialExactMs = bestExactMs;

  console.log(`Splice-1636 Optimizer | kart=${vehicleId} (${loadKartAsset(vehicleId).vehicleName}, PURE STOCK)`);
  console.log(`Seed: ${opts.seed} -> ${fmt(bestFinishMs)} (exact=${bestExactMs.toFixed(2)}ms, L1=${fmt(analysis.summary.lap1Ms)}, L2=${fmt(analysis.summary.lap2Ms)}, grz=${analysis.summary.chargerGrazes}, ticks=${baseTicks.length})`);

  const pool = new SplicePool(opts.workers, vehicleId);
  const outPrefix = path.resolve(process.cwd(), opts.output);
  let totalAccepted = 0;

  try {
    await pool.setBase(baseTicks, analysis.refStates, analysis.refAccs);

    for (let round = 1; round <= opts.rounds; round++) {
      let roundGainsExact = 0;
      const reverseOrder = round % 2 === 1;
      console.log(`\n==================== ROUND ${round}/${opts.rounds} (${reverseOrder ? 'BACKWARD' : 'FORWARD'}, best=${fmt(bestFinishMs)} exact=${bestExactMs.toFixed(2)}ms) ====================`);
      const maxEnd = Math.min(baseTicks.length, opts.endTick);
      const strideAligned = Math.floor(opts.windowStride / 40) * 40;
      const starts = [];
      for (let ws = Math.floor(opts.startTick / 40) * 40; ws < maxEnd - 80; ws += strideAligned) starts.push(ws);
      if (reverseOrder) starts.reverse();

      for (const wStart of starts) {
        if (wStart >= baseTicks.length - 80) continue;
        const tWin = performance.now();
        const wEnd = Math.min(baseTicks.length, wStart + opts.windowTicks);
        const ckpt0 = analysis.ckpts.get(wStart);
        if (!ckpt0) continue;
        const refEnd = analysis.refStates[Math.min(analysis.refStates.length - 1, wEnd - 1)];
        const endgame = wEnd >= baseTicks.length - 500;

        // Stage A1: 8ms edge mutations
        const edgeJobs = buildWindowEdgeJobs(baseTicks, analysis.refStates, wStart, wEnd, opts.maxShift);
        const edgeWinners = edgeJobs.length
          ? await pool.scanEdgeMutations(ckpt0, wStart, wEnd, refEnd, edgeJobs, endgame)
          : [];

        // Stage A2: 16ms local micro-beam
        const beamWinners = opts.skipBeam
          ? []
          : await runWindowMicroBeam(pool, ckpt0, wStart, wEnd, analysis.refStates, opts.beamWidth, endgame);

        // Merge and deduplicate top candidates
        const allCands = edgeWinners.concat(beamWinners).sort((a, b) => (b.localScore ?? b.score) - (a.localScore ?? a.score));
        const topCands = [];
        const seenPos = new Set();
        for (const c of allCands) {
          if (c.finished) { topCands.push(c); continue; }
          const key = `${Math.round(c.prog * 4)}_${Math.round(c.x * 2)}_${Math.round(c.z * 2)}`;
          if (seenPos.has(key)) continue;
          seenPos.add(key);
          topCands.push(c);
          if (topCands.length >= 14) break;
        }

        if (!topCands.length) continue;

        let acceptedNewTicks = null;
        let acceptedMs = bestFinishMs;
        let acceptedExactMs = bestExactMs;
        let acceptedTag = '';

        // Direct finish check (for last window!)
        for (const c of topCands) {
          const exMs = c.exactFinishMs ?? c.finishMs;
          if (c.finished && c.finishMs <= acceptedMs && exMs < acceptedExactMs - 0.08) {
            acceptedMs = c.finishMs;
            acceptedExactMs = exMs;
            acceptedNewTicks = baseTicks.slice(0, wStart).concat(materializeWindowEdges(baseTicks, wStart, wEnd, c));
            acceptedTag = 'endgame-direct';
          }
        }

        // Stage B1: Fast direct time-shifted tail splice + auto-repair across all top candidates
        if (!acceptedNewTicks && wEnd < baseTicks.length) {
          const directJobs = [];
          const jobMeta = new Map();
          let jId = 1;
          for (let ci = 0; ci < topCands.length; ci++) {
            const c = topCands[ci];
            if (c.finished) continue;
            const tMatch = findSpatialMatchTick(analysis.refStates, c.prog, c.x, c.z, wEnd);
            for (const off of [-2, -1, 0, 1, 2]) {
              const tailStart = Math.max(wStart + 16, Math.min(baseTicks.length - 1, tMatch + off));
              const id = jId++;
              directJobs.push({ id, ckpt: c.ckpt, tailStartTick: tailStart, targetAcc: analysis.refAccs[tailStart] });
              jobMeta.set(id, { ci, c, tailStart, kind: 'direct' });
            }
          }
          const verified = await pool.verifyFullSplices(directJobs, acceptedMs, acceptedExactMs, 4);
          for (const v of verified) {
            if (v.finishMs <= acceptedMs && v.exactFinishMs < acceptedExactMs - 0.08) {
              const m = jobMeta.get(v.id);
              const winEdges = materializeWindowEdges(baseTicks, wStart, wEnd, m.c);
              acceptedMs = v.finishMs;
              acceptedExactMs = v.exactFinishMs;
              acceptedNewTicks = baseTicks.slice(0, wStart).concat(winEdges, v.fullTailEdges);
              acceptedTag = `direct(dt=${wEnd - v.tailStartTick}tk,rep=${v.repairs},dp=${m.c.dp?.toFixed(2) ?? '?'}m)`;
            }
          }
        }

        // Stage B2: Closed-loop 128-tick 28-beam Re-Convergence Bridge + auto-repair on top 4 candidates!
        if (!acceptedNewTicks && wEnd + opts.bridgeTicks < baseTicks.length) {
          const bridgeCandidates = topCands.filter(c => !c.finished).slice(0, 4);
          for (const c of bridgeCandidates) {
            const tMatch = findSpatialMatchTick(analysis.refStates, c.prog, c.x, c.z, wEnd);
            const tJoin = Math.min(baseTicks.length - 1, tMatch + opts.bridgeTicks);
            const endpoints = await runBridgeReconverge(pool, c, tMatch, opts.bridgeTicks, opts.bridgeBeam);
            const bridgeJobs = [];
            const bMeta = new Map();
            let bId = 1;
            for (const ep of endpoints) {
              if (ep.finished && ep.finishMs <= acceptedMs) {
                const winEdges = materializeWindowEdges(baseTicks, wStart, wEnd, c);
                acceptedMs = ep.finishMs;
                acceptedExactMs = ep.finishMs - 0.5;
                acceptedNewTicks = baseTicks.slice(0, wStart).concat(winEdges, ep.bridgeEdges);
                acceptedTag = 'bridge-finish';
                continue;
              }
              for (const off of [-2, -1, 0, 1, 2]) {
                const tailStart = Math.max(wEnd, Math.min(baseTicks.length - 1, tJoin + off));
                const id = bId++;
                bridgeJobs.push({ id, ckpt: ep.ckpt, tailStartTick: tailStart, targetAcc: analysis.refAccs[tailStart] });
                bMeta.set(id, { ep, tailStart });
              }
            }
            if (bridgeJobs.length) {
              const verified = await pool.verifyFullSplices(bridgeJobs, acceptedMs, acceptedExactMs, 4);
              for (const v of verified) {
                if (v.finishMs <= acceptedMs && v.exactFinishMs < acceptedExactMs - 0.08) {
                  const m = bMeta.get(v.id);
                  const winEdges = materializeWindowEdges(baseTicks, wStart, wEnd, c);
                  acceptedMs = v.finishMs;
                  acceptedExactMs = v.exactFinishMs;
                  acceptedNewTicks = baseTicks.slice(0, wStart).concat(winEdges, m.ep.bridgeEdges, v.fullTailEdges);
                  acceptedTag = `bridge(d=${m.ep.dist.toFixed(2)}m,rep=${v.repairs},dp=${c.dp?.toFixed(2) ?? '?'}m)`;
                }
              }
            }
            if (acceptedNewTicks) break;
          }
        }

        const winSec = ((performance.now() - tWin) / 1000).toFixed(1);
        const p0 = analysis.refStates[Math.max(0, wStart - 1)]?.prog ?? 0;
        const p1 = refEnd.prog;

        if (acceptedNewTicks && acceptedMs <= bestFinishMs && acceptedExactMs < bestExactMs - 0.08) {
          const prevExact = bestExactMs;
          const newAnalysis = await analyzeBase(acceptedNewTicks, vehicleId, 40);
          if (newAnalysis.summary.completed && newAnalysis.summary.hardCrashes === 0 && newAnalysis.summary.autoResets === 0 && newAnalysis.summary.finishMs <= bestFinishMs && newAnalysis.exactFinishMs < bestExactMs - 0.05) {
            const gainExact = prevExact - newAnalysis.exactFinishMs;
            const saved = await saveVerifiedEdgeRecord(outPrefix, newAnalysis.trimmedTicks, {
              round,
              window: [wStart, wEnd],
              progRange: [+p0.toFixed(1), +p1.toFixed(1)],
              tag: acceptedTag,
              gainExactMs: +gainExact.toFixed(2),
              exactFinishMs: +newAnalysis.exactFinishMs.toFixed(2),
              seed: opts.seed,
            }, vehicleId);
            bestFinishMs = saved.sum.finishMs;
            bestExactMs = newAnalysis.exactFinishMs;
            totalAccepted++;
            roundGainsExact += gainExact;
            analysis = newAnalysis;
            baseTicks = newAnalysis.trimmedTicks;
            await pool.setBase(baseTicks, analysis.refStates, analysis.refAccs);
            console.log(`  *** IMPROVED [${p0.toFixed(0)}..${p1.toFixed(0)}m] (${winSec}s): ${fmt(bestFinishMs)} (exact=${bestExactMs.toFixed(2)}ms, -${gainExact.toFixed(2)}ms, total -${(initialExactMs - bestExactMs).toFixed(2)}ms vs WR00) via ${acceptedTag} | L1=${fmt(saved.sum.lap1Ms)} L2=${fmt(saved.sum.lap2Ms)} grz=${saved.sum.chargerGrazes} parity=${saved.parityDiffM.toFixed(6)}m ***`);
          }
        } else {
          const topDp = topCands[0]?.dp ?? 0;
          console.log(`  [win ${String(p0.toFixed(0)).padStart(4)}..${String(p1.toFixed(0)).padStart(4)}m] (${winSec}s) cands=${topCands.length} bestLocalDp=${topDp >= 0 ? '+' : ''}${topDp.toFixed(2)}m -> kept ${fmt(bestFinishMs)} (${bestExactMs.toFixed(2)}ms)`);
        }
      }

      console.log(`Round ${round} done: saved -${roundGainsExact.toFixed(2)}ms -> ${fmt(bestFinishMs)} (exact=${bestExactMs.toFixed(2)}ms)`);
      if (roundGainsExact < 0.2) break;
    }
  } finally {
    await pool.close();
  }

  console.log(`\nALL DONE in ${((performance.now() - t0) / 1000).toFixed(1)}s | Accepted ${totalAccepted} splices | ${fmt(initialMs)} (${initialExactMs.toFixed(2)}ms) -> ${fmt(bestFinishMs)} (${bestExactMs.toFixed(2)}ms, gain -${(initialExactMs - bestExactMs).toFixed(2)}ms)`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
