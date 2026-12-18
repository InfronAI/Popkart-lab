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
  replayWr1636StructuredActions,
  WR1636_VEHICLE_ID,
  WR1636_TICK_MS,
} from '../core/wr1636-runtime.mjs';
import { buildKartwebTrajectory } from '../../../apps/training-lab/src/kartweb-export.mjs';

const WORKER_URL = new URL('../core/wr1636-fine-beam-worker.mjs', import.meta.url);
const BOOTSTRAP_PATH = fileURLToPath(new URL('../../../apps/training-lab/src/bootstrap.mjs', import.meta.url));
const MANIFEST_PATH = path.resolve(process.cwd(), 'results/wr-1636/manifest.json');

function parseArgs(argv) {
  const opts = {
    vehicleId: WR1636_VEHICLE_ID,
    seed: 'results/wr-1636/wr00-1m30s984-stock1636.json',
    output: 'results/wr-1636/record-1636-beam',
    startTick: 0,
    stepTicks: 4,
    lookaheadTicks: 0,
    beam: 48,
    workers: 8,
    maxCorridorM: 6.0,
    maxProg: Infinity,
    speedWeight: 0.085,
    nitroWeight: 2.6,
    exWeight: 6.5,
    passes: 1,
    logEvery: 100,
    homotopyFrom: null,
    homotopyAlpha: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const v = argv[++i];
    if (a === '--vehicle') opts.vehicleId = Number(v);
    else if (a === '--homotopy-from') opts.homotopyFrom = Number(v);
    else if (a === '--homotopy-alpha') opts.homotopyAlpha = Number(v);
    else if (a === '--seed') opts.seed = v;
    else if (a === '--output') opts.output = v;
    else if (a === '--start-tick') opts.startTick = Number(v);
    else if (a === '--step') opts.stepTicks = Number(v);
    else if (a === '--lookahead') opts.lookaheadTicks = Number(v);
    else if (a === '--beam') opts.beam = Number(v);
    else if (a === '--workers') opts.workers = Number(v);
    else if (a === '--corridor') opts.maxCorridorM = Number(v);
    else if (a === '--max-prog') opts.maxProg = Number(v);
    else if (a === '--speed-w') opts.speedWeight = Number(v);
    else if (a === '--nitro-w') opts.nitroWeight = Number(v);
    else if (a === '--ex-w') opts.exWeight = Number(v);
    else if (a === '--passes') opts.passes = Number(v);
    else if (a === '--log-every') opts.logEvery = Number(v);
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function formatTime(ms) {
  if (!Number.isFinite(ms)) return 'DNF';
  const m = Math.floor(ms / 60000);
  const s = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
  return `${m}:${s}`;
}

function stepMixed(session, act) {
  if (Array.isArray(act)) {
    const [sm, dr, tap, bo, ex] = act;
    return session.stepStructuredAction({ steerMode: sm, driftHeld: dr, shortBoostTap: tap, boostPulse: bo, exPulse: ex });
  }
  return session.stepEdges(act.e);
}

function loadTrajectoryAsLosslessActions(trajData) {
  let L = false, R = false, rs = 0, dr = false;
  const out = [];
  for (let i = 0; i < trajData.ticks.length; i++) {
    const edges = (trajData.ticks[i].edges || []).map(e => ({ action: e.action, down: !!e.down }));
    let tap = 0, bo = 0, ex = 0;
    let fwdOff = false, fwdOn = false;
    for (const e of edges) {
      if (e.action === 0) { L = e.down; if (e.down) rs = 1; else if (R) rs = -1; else rs = 0; }
      else if (e.action === 1) { R = e.down; if (e.down) rs = -1; else if (L) rs = 1; else rs = 0; }
      else if (e.action === 2) { if (!e.down) fwdOff = true; else fwdOn = true; }
      else if (e.action === 4) { dr = e.down; }
      else if (e.action === 5 && e.down) { bo = 1; }
      else if (e.action === 8 && e.down) { ex = 1; }
    }
    if (fwdOff && fwdOn) tap = 1;
    const sm = (!L && !R) ? 0 : (L && !R) ? 1 : (!L && R) ? 2 : (rs >= 0 ? 3 : 4);
    out.push({ e: edges, p: [sm, dr ? 1 : 0, tap, bo, ex] });
  }
  return out;
}

async function buildTrace(label, packedActions, vehicleId = WR1636_VEHICLE_ID, homotopy = null) {
  const s = await createWr1636Session({ vehicleId, recordReplay: false, recordEdges: false, homotopy });
  const pts = [];
  let maxP = -1e9;
  for (let i = 0; i < packedActions.length; i++) {
    const b = s.vehicle.body;
    const vx = b.linearVelocity.x, vz = b.linearVelocity.z;
    const vHdg = Math.hypot(vx, vz) > 1 ? Math.atan2(vx, vz) : Math.atan2(b.forward.x, b.forward.z);
    const rawP = s.courseProgress();
    if (rawP > maxP) maxP = rawP;
    pts.push({ tick: i, prog: maxP, x: b.position.x, z: b.position.z, vHdg });
    const r = stepMixed(s, packedActions[i]);
    if (r.finished) break;
  }
  return { label, actions: packedActions, pts, finishMs: s.summary().finishMs };
}

function findMatchedTick(trace, prog, x, z) {
  const pts = trace.pts;
  let lo = 0, hi = pts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (pts[mid].prog < prog) lo = mid + 1;
    else hi = mid;
  }
  const wLo = Math.max(0, lo - 60), wHi = Math.min(pts.length - 1, lo + 60);
  let best = lo, bestD2 = Infinity;
  for (let i = wLo; i <= wHi; i++) {
    if (Math.abs(pts[i].prog - prog) > 40) continue;
    const dx = pts[i].x - x, dz = pts[i].z - z;
    const d2 = dx * dx + dz * dz;
    if (d2 < bestD2) { bestD2 = d2; best = i; }
  }
  if (!Number.isFinite(bestD2)) {
    const dx = pts[lo].x - x, dz = pts[lo].z - z;
    bestD2 = dx * dx + dz * dz;
    best = lo;
  }
  return { tick: best, dist: Math.sqrt(bestD2) };
}

function sliceActions(actions, startTick, len) {
  const out = new Array(len);
  const last = actions[actions.length - 1] || [0, 0, 0, 0, 0];
  for (let i = 0; i < len; i++) {
    const idx = startTick + i;
    const a = idx < actions.length ? actions[idx] : last;
    out[i] = Array.isArray(a) ? [a[0], a[1], a[2], a[3], a[4]] : { e: a.e, p: a.p };
  }
  return out;
}

function reconstructActions(prefixActions, node) {
  const segs = [];
  let cur = node;
  while (cur && cur.executed) {
    segs.push(cur.executed);
    cur = cur.parent;
  }
  segs.reverse();
  const out = prefixActions.slice();
  for (const seg of segs) {
    for (const a of seg) out.push(a);
  }
  return out;
}

class FineBeamPool {
  constructor(count, vehicleId = WR1636_VEHICLE_ID, homotopy = null) {
    this.workers = [];
    this.nextReqId = 1;
    this.pending = new Map();
    for (let i = 0; i < count; i++) {
      const w = new Worker(WORKER_URL, {
        workerData: { workerId: i, vehicleId, homotopy },
        execArgv: ['--import', BOOTSTRAP_PATH],
      });
      w.on('message', (msg) => {
        const p = this.pending.get(msg.reqId);
        if (!p) return;
        this.pending.delete(msg.reqId);
        if (msg.type === 'error') p.reject(new Error(msg.message));
        else p.resolve(msg.results);
      });
      w.on('error', (err) => {
        for (const [, p] of this.pending) p.reject(err);
        this.pending.clear();
      });
      this.workers.push(w);
    }
  }

  async expandAll(parentSpecs, params) {
    const n = this.workers.length;
    const chunks = Array.from({ length: n }, () => []);
    for (let i = 0; i < parentSpecs.length; i++) chunks[i % n].push(parentSpecs[i]);
    const promises = [];
    for (let i = 0; i < n; i++) {
      if (!chunks[i].length) continue;
      const reqId = this.nextReqId++;
      promises.push(new Promise((resolve, reject) => {
        this.pending.set(reqId, { resolve, reject });
        this.workers[i].postMessage({ type: 'expand', reqId, parents: chunks[i], ...params });
      }));
    }
    const parts = await Promise.all(promises);
    return parts.flat();
  }

  async close() {
    await Promise.all(this.workers.map(w => w.terminate()));
  }
}

function selectBeam(candidates, beamWidth, refTrace, maxCorridorM, recoveryMode = false) {
  // Filter out off-corridor trajectories and compute line-tracking anchor score
  const valid = [];
  const rejected = [];
  for (const c of candidates) {
    const m = findMatchedTick(refTrace, c.prog, c.x, c.z);
    c._lineDist = c.isRef || c.finished ? 0 : m.dist;
    const refPt = refTrace.pts[m.tick];
    const vHdg = Math.atan2(c.ckpt.body.linearVelocity.x, c.ckpt.body.linearVelocity.z);
    const dHdg = refPt ? Math.abs(Math.atan2(Math.sin(vHdg - refPt.vHdg), Math.cos(vHdg - refPt.vHdg))) : 0;
    c._anchorScore = (c.isRef || c.finished) ? c.score : (c.prog + c.spd * 0.05 - m.dist * 1.8 - dHdg * 12.0);
    if (c.isRef || c.finished || m.dist <= maxCorridorM) valid.push(c);
    else rejected.push(c);
  }
  if (valid.length < Math.min(beamWidth, candidates.length) && rejected.length) {
    // Never starve the beam down to just isRef when corridor is temporarily exceeded!
    rejected.sort((a, b) => a._lineDist - b._lineDist);
    valid.push(...rejected.slice(0, beamWidth - valid.length));
  }
  if (!valid.length) return [];

  const chosen = [];
  const used = new Set();

  function isDistinct(c, minD = 0.14, minP = 0.18) {
    for (const q of chosen) {
      if (Math.abs(c.prog - q.prog) < minP && Math.hypot(c.x - q.x, c.z - q.z) < minD && c.sl === q.sl && Math.abs(c.exR - q.exR) < 0.06 && c.exAct === q.exAct) {
        return false;
      }
    }
    return true;
  }

  function addFrom(sorted, quota, minD = 0.14) {
    let added = 0;
    for (const c of sorted) {
      if (chosen.length >= beamWidth || added >= quota) break;
      if (used.has(c)) continue;
      if (minD > 0 && !isDistinct(c, minD)) continue;
      used.add(c);
      chosen.push(c);
      added++;
    }
  }

  // Always preserve pinned champion reference in slot 0
  const refNode = valid.find(c => c.isRef);
  if (refNode) { used.add(refNode); chosen.push(refNode); }

  const byScore = valid.slice().sort((a, b) => b.score - a.score);
  const byRaw = valid.slice().sort((a, b) => b.rawProgScore - a.rawProgScore);
  const byEx = valid.slice().sort((a, b) => b.exProgScore - a.exProgScore);
  const byEnergy = valid.slice().sort((a, b) => b.energyProgScore - a.energyProgScore);
  const byAnchor = valid.slice().sort((a, b) => b._anchorScore - a._anchorScore);
  const byCenter = valid.slice().sort((a, b) => (b.centerScore ?? b._anchorScore) - (a.centerScore ?? a._anchorScore));
  const bySafeCorner = valid.slice().sort((a, b) => (b.safeCornerScore ?? b.centerScore ?? 0) - (a.safeCornerScore ?? a.centerScore ?? 0));

  if (recoveryMode) {
    // During backtrack recovery: keep full lateral diversity across road width + WR racing-line anchors + slow safe corners!
    const bySlowSafe = valid.slice().sort((a, b) => ((b.safeCornerScore ?? 0) - b.spd * 0.10) - ((a.safeCornerScore ?? 0) - a.spd * 0.10));
    const byLatR = new Map();
    for (const c of valid) {
      const lb = c.latBin ?? 0;
      if (!byLatR.has(lb)) byLatR.set(lb, []);
      byLatR.get(lb).push(c);
    }
    for (const arr of byLatR.values()) {
      arr.sort((a, b) => ((b.safeCornerScore ?? 0) - b.spd * 0.08) - ((a.safeCornerScore ?? 0) - a.spd * 0.08));
      addFrom(arr, 3, 0.08);
    }
    addFrom(byAnchor, Math.ceil(beamWidth * 0.25), 0.08);
    addFrom(bySlowSafe, Math.ceil(beamWidth * 0.25), 0.08);
    addFrom(byCenter, Math.ceil(beamWidth * 0.15), 0.08);
    addFrom(byScore, beamWidth, 0);
    return chosen;
  }

  // Pool F FIRST: racing-line anchors (24%)
  addFrom(byAnchor, Math.ceil(beamWidth * 0.24), 0.10);
  // Pool A: balanced speed + st=2 + osd + nitro + charger + EX (24%)
  addFrom(byScore, Math.ceil(beamWidth * 0.24), 0.10);
  // Pool C: EX & charger-farming specialists (18% — carries +9%..+36% EX across 20s to next 2.58x EX!)
  addFrom(byEx, Math.ceil(beamWidth * 0.18), 0.10);
  // Pool D: high-nitro / st=2 / osd banked lines (12%)
  addFrom(byEnergy, Math.ceil(beamWidth * 0.12), 0.12);
  // Pool 0: (latBin x slipBin x hdgBin) MAP-Elites grid (10%)
  const bestCell = new Map();
  for (const c of valid) {
    if (used.has(c)) continue;
    const key = `${c.latBin ?? 0}:${c.slipBin ?? 0}:${c.hdgBin ?? 0}`;
    const prev = bestCell.get(key);
    if (!prev || c.score > prev.score) bestCell.set(key, c);
  }
  const gridCells = [...bestCell.values()].sort((a, b) => b.score - a.score);
  addFrom(gridCells, Math.ceil(beamWidth * 0.10), 0);
  // Pool B: pure fastest progress (6%)
  addFrom(byRaw, Math.ceil(beamWidth * 0.06), 0.12);
  // Pool S: st=2 / b50 short-boost chain pool (6%)
  const byShortBoost = valid.filter(c => c.st === 2 || (c.b50 ?? 0) > 0).sort((a, b) => b.score - a.score);
  addFrom(byShortBoost, Math.ceil(beamWidth * 0.06), 0.10);
  // Pool E: fallback
  addFrom(byAnchor, beamWidth, 0.20);
  addFrom(byScore, beamWidth, 0);

  return chosen;
}

async function saveVerifiedRecord(outPrefix, mixedActions, meta, vehicleId = WR1636_VEHICLE_ID) {
  const asset = loadKartAsset(vehicleId);
  const sRec = await createWr1636Session({ vehicleId, recordReplay: true, recordEdges: true });
  for (let i = 0; i < mixedActions.length; i++) {
    const r = stepMixed(sRec, mixedActions[i]);
    if (r.finished) break;
  }
  const sum = sRec.summary();
  assert.equal(sum.completed, true, 'Record must finish 2 laps');
  assert.equal(sum.hardCrashes, 0, 'Record must have 0 hard crashes');
  assert.equal(sum.autoResets, 0, 'Record must have 0 auto resets');
  assert.equal(sRec.vehicle.dualBoostAuto, false, 'dualBoostAuto must be false');

  const edges = sRec.getRecordedEdgeTicks();
  const sVer = await replayWr1636EdgeTicks(edges, { vehicleId, recordReplay: false, stopOnFinish: true });
  const parityDiffM = Math.hypot(
    sRec.vehicle.body.position.x - sVer.vehicle.body.position.x,
    sRec.vehicle.body.position.y - sVer.vehicle.body.position.y,
    sRec.vehicle.body.position.z - sVer.vehicle.body.position.z,
  );
  assert.ok(parityDiffM < 1e-6, `Parity mismatch: ${parityDiffM}m`);
  const packedActions = mixedActions.map(a => (Array.isArray(a) ? a : a.p));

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
      finishTime: formatTime(sum.finishMs),
      parityEndPosDiffM: +parityDiffM.toFixed(6),
      deltaVsWr1Ms: sum.finishMs - 91296,
    },
    meta,
    actionFormat: ['steerMode(0..4)', 'driftHeld(0..1)', 'shortBoostTap(0..1)', 'boostPulse(0..1)', 'exPulse(0..1)'],
    totalTicks: packedActions.length,
    packedActions,
  };

  const replayJson = sRec.buildWebReplayJson({
    id,
    label: `${asset.vehicleName} (${asset.vehicleId}) 8ms Record Break (${formatTime(sum.finishMs)})`,
    kind: 'wr1636-record',
    vehicleName: asset.vehicleName,
    parityEndPosDiffM: +parityDiffM.toFixed(6),
    deltaVsWr1Ms: sum.finishMs - 91296,
  });
  const trajJson = buildKartwebTrajectory(replayJson, { generator: 'popkart-lab-beam' });

  fs.mkdirSync(path.dirname(outPrefix), { recursive: true });
  fs.writeFileSync(`${outPrefix}.json`, JSON.stringify(record));
  fs.writeFileSync(`${outPrefix}.replay.json`, JSON.stringify(replayJson));
  fs.writeFileSync(`${outPrefix}.trajectory.json`, JSON.stringify(trajJson));
  fs.writeFileSync(`${outPrefix}.ksv`, sRec.exportKsvBuffer());

  return { sum, parityDiffM, record };
}

async function runBeamPass(pool, donors, champActions, opts, passIdx, seedVehicleId, seedHomotopy = null, targetHomotopy = null) {
  const tPass = performance.now();
  const sameVehicle = seedVehicleId === opts.vehicleId && !targetHomotopy && !seedHomotopy;
  const champTrace = await buildTrace(`champ-p${passIdx}`, champActions, seedVehicleId, seedHomotopy);

  // Advance cleanly to startTick
  const initS = await createWr1636Session({ vehicleId: opts.vehicleId, recordReplay: false, recordEdges: false, homotopy: targetHomotopy });
  const prefixActions = [];
  for (let i = 0; i < Math.min(opts.startTick, champActions.length); i++) {
    stepMixed(initS, champActions[i]);
    prefixActions.push(champActions[i]);
  }
  const initCkpt = initS.captureCheckpoint();
  const initProg = initS.courseProgress();

  // Select diverse WR donors (fastest sector specialists: WR #1, #2, #3, #7, #10 + any prior beam pass)
  const keyDonors = donors.filter(d => /beam-p|wr01|wr02|wr03|wr07|wr10/i.test(d.label)).slice(0, 5);

  let beam = [{
    parent: null,
    executed: null,
    ckpt: initCkpt,
    prog: initProg,
    elapsedMs: initCkpt.elapsedMs,
    tick: initCkpt.tickIndex,
    isRef: true,
    finished: false,
    finishMs: null,
    spd: Math.hypot(initCkpt.body.linearVelocity.x, initCkpt.body.linearVelocity.z) * 3.6,
    sl: initS.vehicle.timeAttackSpeedSlots().filter(x => x >= 0).length,
    g: initS.vehicle.mainGaugeRatio(),
    exR: initS.vehicle.timeAttackTachometerGauges().instantRatio,
    chargerGrazes: initCkpt.chargerGrazes,
  }];

  let bestFinished = null;
  const maxSteps = Math.ceil((champActions.length - opts.startTick + (sameVehicle ? 120 : 600)) / opts.stepTicks);
  const beamHistory = []; // ring buffer for automatic backtracking on cross-vehicle collapses
  let backtracks = 0;
  let recoveryUntilStep = -1;
  const collapseHitsAtStep = new Map();

  console.log(`\n=== Fine-Beam Pass ${passIdx} (kart=${opts.vehicleId}): startTick=${opts.startTick} (prog=${initProg.toFixed(1)}m), step=${opts.stepTicks} (${opts.stepTicks * 8}ms), beam=${opts.beam}, corridor=${opts.maxCorridorM}m, maxSteps=${maxSteps} ===`);

  for (let step = 0; step < maxSteps; step++) {
    // Save snapshot for automatic backtracking (keep last 120 steps)
    beamHistory.push({ step, beam });
    if (beamHistory.length > 120) beamHistory.shift();
    const recoveryMode = step <= recoveryUntilStep;

    const active = [];
    const alreadyFinished = [];
    for (let i = 0; i < beam.length; i++) {
      if (beam[i].finished) alreadyFinished.push(beam[i]);
      else active.push({ node: beam[i], pIdx: i });
    }
    if (!active.length) break;

    const leadProg = Math.max(...active.map(a => a.node.prog));
    const endgameMode = leadProg >= 6600;

    // Build parent expansion specs
    const parentSpecs = active.map(({ node, pIdx }, rankInBeam) => {
      const refTick = node.isRef
        ? node.tick
        : findMatchedTick(champTrace, node.prog, node.ckpt.body.position.x, node.ckpt.body.position.z).tick;
      const refBlk = sliceActions(champTrace.actions, refTick, opts.stepTicks);
      const lookaheadBlk = opts.lookaheadTicks > 0
        ? sliceActions(champTrace.actions, refTick + opts.stepTicks, opts.lookaheadTicks)
        : null;
      const refPtNext = champTrace.pts[Math.min(champTrace.pts.length - 1, refTick + opts.stepTicks)] || null;

      let donorBlks = null;
      if (rankInBeam < 12 && keyDonors.length) {
        donorBlks = keyDonors.map(d => {
          const mt = findMatchedTick(d, node.prog, node.ckpt.body.position.x, node.ckpt.body.position.z);
          return sliceActions(d.actions, mt.tick, opts.stepTicks);
        });
      }

      return {
        pIdx,
        rankInBeam,
        ckpt: node.ckpt,
        isRef: node.isRef,
        refBlk,
        lookaheadBlk,
        refPt: refPtNext ? { x: refPtNext.x, z: refPtNext.z, vHdg: refPtNext.vHdg } : null,
        donorBlks,
      };
    });

    const expanded = await pool.expandAll(parentSpecs, {
      stepTicks: opts.stepTicks,
      lookaheadTicks: opts.lookaheadTicks,
      recoveryMode,
      endgameMode,
      speedWeight: opts.speedWeight,
      nitroWeight: opts.nitroWeight,
      exWeight: opts.exWeight,
      lineWeight: targetHomotopy ? 0.8 : 0,
      hdgWeight: targetHomotopy ? 8.0 : 0,
    });

    // Attach tree parent references and check for new finishers
    const allNext = alreadyFinished.slice();
    for (const c of expanded) {
      const parNode = beam[c.pIdx];
      const nextNode = {
        ...c,
        parent: parNode,
      };
      if (nextNode.finished) {
        if (!bestFinished || nextNode.finishMs < bestFinished.finishMs) {
          bestFinished = nextNode;
          console.log(`  >>> FINISHER at step ${step}: ${formatTime(nextNode.finishMs)} (${nextNode.finishMs - 91296 >= 0 ? '+' : ''}${nextNode.finishMs - 91296}ms vs WR #1) | v=${nextNode.spd.toFixed(1)} grz=${nextNode.chargerGrazes}`);
        }
      }
      allNext.push(nextNode);
    }

    // Early stop once we have a finisher and current elapsedMs exceeds bestFinished.finishMs + 80ms
    const curElapsed = active[0].node.elapsedMs + opts.stepTicks * 8;
    if (bestFinished && curElapsed > bestFinished.finishMs + 64) {
      break;
    }

    beam = selectBeam(allNext, opts.beam, champTrace, opts.maxCorridorM, recoveryMode);
    if (!beam.length) {
      const samplePrev = active[0]?.node;
      console.error(`COLLAPSE DIAG step=${step}: active=${active.length}, expanded=${expanded.length}, allNext=${allNext.length}, prev=(prog=${samplePrev?.prog?.toFixed(2)}, v=${samplePrev?.spd?.toFixed(1)}, cr=${samplePrev?.ckpt?.hardCrashes}, ar=${samplePrev?.ckpt?.autoResets}, st=${samplePrev?.st}, lat=${samplePrev?.latBin}, slip=${samplePrev?.slipDeg?.toFixed(1)})`);
      if (backtracks < 60 && beamHistory.length >= 16) {
        backtracks++;
        const region = Math.floor(step / 16);
        const hits = (collapseHitsAtStep.get(region) || 0) + 1;
        collapseHitsAtStep.set(region, hits);
        const jump = Math.min(beamHistory.length - 1, 14 + (hits - 1) * 14);
        const snap = beamHistory[beamHistory.length - 1 - jump];
        beamHistory.length = beamHistory.length - 1 - jump;
        // Rotate selection strategy on repeated hits so backtracking never loops deterministically!
        const strategy = hits % 3;
        let candParents;
        if (strategy === 1) {
          candParents = snap.beam.slice().sort((a, b) => ((b.safeCornerScore ?? 0) - b.spd * 0.10) - ((a.safeCornerScore ?? 0) - a.spd * 0.10));
        } else if (strategy === 2) {
          candParents = snap.beam.slice().sort((a, b) => (b._anchorScore ?? b.anchorScore ?? 0) - (a._anchorScore ?? a.anchorScore ?? 0));
        } else {
          // Pick lower half / inside-lane parents
          candParents = snap.beam.slice().sort((a, b) => a.spd - b.spd);
        }
        beam = candParents.slice(0, Math.max(24, Math.ceil(candParents.length * 0.65)));
        recoveryUntilStep = step + 10;
        step = snap.step - 1;
        console.log(`  <<< BACKTRACK #${backtracks} (regionHit=${hits}, strat=${strategy}): rewound ${jump} steps to step=${snap.step} (prog=${beam[0]?.prog?.toFixed(1)}m, v=${beam[0]?.spd?.toFixed(1)}, kept=${beam.length}, recoveryUntil=${recoveryUntilStep})`);
        continue;
      }
      throw new Error(`Beam collapsed at step ${step}!`);
    }

    if ((step + 1) % opts.logEvery === 0 || step === maxSteps - 1 || (opts.maxProg < Infinity && leadProg >= opts.maxProg)) {
      const refN = beam.find(b => b.isRef);
      const lead = beam.reduce((a, b) => (b.prog > a.prog ? b : a), beam[0]);
      const seedProgAtT = champTrace.pts[Math.min(champTrace.pts.length - 1, lead.tick)]?.prog ?? lead.prog;
      const leadDiffM = refN ? (lead.prog - refN.prog) : (lead.prog - seedProgAtT);
      const dtMs = -Math.round((leadDiffM / Math.max(40, lead.spd / 3.6)) * 1000);
      const elapsedS = ((performance.now() - tPass) / 1000).toFixed(1);
      console.log(
        `  [step ${String(step + 1).padStart(4)}/${maxSteps} t=${formatTime(lead.elapsedMs)}] (${elapsedS}s)`
        + ` lead=${lead.prog.toFixed(1)}m (${leadDiffM >= 0 ? '+' : ''}${leadDiffM.toFixed(2)}m ≈ ${dtMs >= 0 ? '+' : ''}${dtMs}ms vs seed)`
        + ` | v=${lead.spd.toFixed(1)} sl=${lead.sl} ex=${(lead.exR * 100).toFixed(0)}% grz=${lead.chargerGrazes} (exp=${expanded.length})`,
      );
      if (opts.maxProg < Infinity && lead.prog >= opts.maxProg) {
        return { finishMs: Infinity, actions: reconstructActions(prefixActions, lead), benchLead: lead, benchDtMs: dtMs };
      }
    }
  }

  if (!bestFinished) throw new Error('No candidate finished 2 laps!');
  const winActions = reconstructActions(prefixActions, bestFinished);
  console.log(`Fine-Beam Pass ${passIdx} finished in ${((performance.now() - tPass) / 1000).toFixed(1)}s -> ${formatTime(bestFinished.finishMs)} (${bestFinished.finishMs}ms)`);
  return { finishMs: bestFinished.finishMs, actions: winActions };
}

async function main() {
  const t0 = performance.now();
  const opts = parseArgs(process.argv.slice(2));
  const seedRec = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), opts.seed), 'utf8'));
  const isTrajectorySeed = Array.isArray(seedRec.ticks);
  let seedVehicleId = seedRec.race?.kart?.itemId ?? seedRec.vehicleId ?? WR1636_VEHICLE_ID;
  let champActions = isTrajectorySeed ? loadTrajectoryAsLosslessActions(seedRec) : seedRec.packedActions;
  const targetHomotopy = (opts.homotopyFrom && Number.isFinite(opts.homotopyAlpha) && opts.homotopyAlpha < 1)
    ? { fromVehicleId: opts.homotopyFrom, alpha: opts.homotopyAlpha }
    : null;
  const seedHomotopy = seedRec.homotopy ?? null;
  let seedFinishMs = seedRec.summary?.finishMs ?? seedRec.result?.timeMs ?? null;
  if (!Number.isFinite(seedFinishMs)) {
    const probe = await buildTrace('seed-probe', champActions, seedVehicleId, seedHomotopy);
    seedFinishMs = probe.finishMs;
  }
  let champMs = (seedVehicleId === opts.vehicleId && !targetHomotopy && !seedHomotopy) ? seedFinishMs : Infinity;
  console.log(`Target kart: ${opts.vehicleId} (${loadKartAsset(opts.vehicleId).vehicleName}${targetHomotopy ? `, homotopy alpha=${targetHomotopy.alpha}` : ', PURE STOCK'}) | Seed: ${seedRec.id || path.basename(opts.seed)} (kart=${seedVehicleId}, ${formatTime(seedFinishMs)}, ${champActions.length} ticks${isTrajectorySeed ? ', LOSSLESS EDGES' : ''})`);

  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const donors = [];
  for (const t of manifest.teachers) {
    const rec = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'results/wr-1636', t.jsonFile), 'utf8'));
    donors.push(await buildTrace(t.id, rec.packedActions, WR1636_VEHICLE_ID));
  }

  const pool = new FineBeamPool(opts.workers, opts.vehicleId, targetHomotopy);
  try {
    let curSeedHomotopy = seedHomotopy;
    for (let pass = 1; pass <= opts.passes; pass++) {
      const res = await runBeamPass(pool, donors, champActions, opts, pass, seedVehicleId, curSeedHomotopy, targetHomotopy);
      if (res.finishMs < champMs) {
        const gain = Number.isFinite(champMs) ? (champMs - res.finishMs) : 0;
        champMs = res.finishMs;
        champActions = res.actions;
        seedVehicleId = opts.vehicleId;
        curSeedHomotopy = targetHomotopy;
        if (targetHomotopy) {
          // Intermediate homotopy bridge seed (NOT a stock record; save lightweight .json only!)
          const outPrefix = path.resolve(process.cwd(), opts.output);
          fs.mkdirSync(path.dirname(outPrefix), { recursive: true });
          const bridgeRec = {
            id: path.basename(outPrefix),
            vehicleId: opts.vehicleId,
            homotopy: targetHomotopy,
            summary: { finishMs: champMs, finishTime: formatTime(champMs), completed: true, hardCrashes: 0, autoResets: 0 },
            totalTicks: champActions.length,
            packedActions: champActions,
          };
          fs.writeFileSync(`${outPrefix}.json`, JSON.stringify(bridgeRec));
          console.log(`\n*** HOMOTOPY BRIDGE SAVED (alpha=${targetHomotopy.alpha}, kart=${opts.vehicleId}): ${formatTime(champMs)} (${champMs}ms) -> ${outPrefix}.json ***\n`);
        } else {
          const saved = await saveVerifiedRecord(path.resolve(process.cwd(), opts.output), champActions, {
            pass,
            vehicleId: opts.vehicleId,
            seed: opts.seed,
            startTick: opts.startTick,
            stepTicks: opts.stepTicks,
            beam: opts.beam,
            speedWeight: opts.speedWeight,
            nitroWeight: opts.nitroWeight,
            exWeight: opts.exWeight,
          }, opts.vehicleId);
          console.log(
            `\n*** NEW VERIFIED RECORD (Pass ${pass}, kart=${opts.vehicleId}): ${formatTime(saved.sum.finishMs)} (${saved.sum.finishMs}ms${gain ? `, -${gain}ms vs prev` : ''}, ${saved.sum.finishMs - 91296}ms vs WR #1)`
            + ` | L1=${formatTime(saved.sum.lap1Ms)} L2=${formatTime(saved.sum.lap2Ms)} | hardCr=${saved.sum.hardCrashes} grz=${saved.sum.chargerGrazes} | parity=${saved.parityDiffM.toFixed(6)}m ***\n`,
          );
        }
        donors.unshift(await buildTrace(`beam-p${pass}-${champMs}`, champActions, opts.vehicleId, targetHomotopy));
      } else {
        console.log(`Pass ${pass}: matched ${formatTime(champMs)} (no improvement).`);
      }
    }
  } finally {
    await pool.close();
  }
  console.log(`\nAll passes done in ${((performance.now() - t0) / 1000).toFixed(1)}s. Final best: ${formatTime(champMs)} (${champMs - 91296}ms vs WR #1).`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
