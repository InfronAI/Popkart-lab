import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import {
  createWr1636Session,
  replayWr1636EdgeTicks,
  replayWr1636StructuredActions,
  WR1636_VEHICLE_ID,
  WR1636_TICK_MS,
} from '../core/wr1636-runtime.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_URL = new URL('../core/wr1636-opt-worker.mjs', import.meta.url);
const BOOTSTRAP_PATH = fileURLToPath(new URL('../../../apps/training-lab/src/bootstrap.mjs', import.meta.url));
const MANIFEST_PATH = path.resolve(process.cwd(), 'results/wr-1636/manifest.json');

function parseArgs(argv) {
  const opts = {
    seed: 'results/wr-1636/wr01-1m31s296-stock1636.json',
    output: 'results/wr-1636/record-1636-opt',
    startProg: 0,
    stageM: 320,
    lookaheadM: 220,
    beam: 16,
    muts: 44,
    workers: 8,
    passes: 2,
    rngSeed: 20261211,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const v = argv[++i];
    if (a === '--seed') opts.seed = v;
    else if (a === '--output') opts.output = v;
    else if (a === '--start-prog') opts.startProg = Number(v);
    else if (a === '--stage-m') opts.stageM = Number(v);
    else if (a === '--lookahead-m') opts.lookaheadM = Number(v);
    else if (a === '--beam') opts.beam = Number(v);
    else if (a === '--muts') opts.muts = Number(v);
    else if (a === '--workers') opts.workers = Number(v);
    else if (a === '--passes') opts.passes = Number(v);
    else if (a === '--rng-seed') opts.rngSeed = Number(v);
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

class Rng {
  constructor(seed = 42) { this.s = seed >>> 0; }
  next() {
    this.s = (this.s + 0x6D2B79F5) >>> 0;
    let t = Math.imul(this.s ^ (this.s >>> 15), this.s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(lo, hi) { return lo + Math.floor(this.next() * (hi - lo + 1)); }
  pick(arr) { return arr[Math.floor(this.next() * arr.length)]; }
}

function formatTime(ms) {
  if (!Number.isFinite(ms)) return 'DNF';
  const m = Math.floor(ms / 60000);
  const s = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
  return `${m}:${s}`;
}

function cloneActs(acts) {
  const out = new Array(acts.length);
  for (let i = 0; i < acts.length; i++) {
    const a = acts[i];
    out[i] = [a[0], a[1], a[2], a[3], a[4]];
  }
  return out;
}

// Precompute spatial trace for a packed action sequence so we can match donors at any (x, z, prog)
async function buildDonorTrace(label, packedActions) {
  const s = await createWr1636Session({ recordReplay: false, recordEdges: false });
  const pts = [];
  for (let i = 0; i < packedActions.length; i++) {
    const [sm, dr, tap, bo, ex] = packedActions[i];
    const b = s.vehicle.body;
    pts.push({
      tick: i,
      prog: s.courseProgress(),
      x: b.position.x,
      z: b.position.z,
    });
    const r = s.stepStructuredAction({ steerMode: sm, driftHeld: dr, shortBoostTap: tap, boostPulse: bo, exPulse: ex });
    if (r.finished) break;
  }
  return { label, actions: packedActions, pts, finishMs: s.summary().finishMs };
}

function findDonorTick(donor, prog, x, z) {
  const pts = donor.pts;
  // Binary search by prog
  let lo = 0, hi = pts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (pts[mid].prog < prog) lo = mid + 1;
    else hi = mid;
  }
  const winLo = Math.max(0, lo - 40);
  const winHi = Math.min(pts.length - 1, lo + 40);
  let best = lo, bestD2 = Infinity;
  for (let i = winLo; i <= winHi; i++) {
    if (Math.abs(pts[i].prog - prog) > 30) continue;
    const dx = pts[i].x - x, dz = pts[i].z - z;
    const d2 = dx * dx + dz * dz;
    if (d2 < bestD2) { bestD2 = d2; best = i; }
  }
  return best;
}

function extractSegment(donorActions, startTick, segLen, tailLen) {
  const seg = [];
  const tail = [];
  const last = donorActions[donorActions.length - 1] || [0, 0, 0, 0, 0];
  for (let i = 0; i < segLen; i++) {
    const idx = startTick + i;
    const a = idx < donorActions.length ? donorActions[idx] : last;
    seg.push([a[0], a[1], a[2], a[3], a[4]]);
  }
  for (let i = 0; i < tailLen; i++) {
    const idx = startTick + segLen + i;
    const a = idx < donorActions.length ? donorActions[idx] : last;
    tail.push([a[0], a[1], a[2], a[3], a[4]]);
  }
  return { seg, tail };
}

/**
 * Generate structured physics-aware mutations for a segment.
 */
function mutateSegment(baseSeg, rng, { isEndgame = false, aggressive = false } = {}) {
  const seg = cloneActs(baseSeg);
  const n = seg.length;
  if (n < 10) return { seg, autoDualBoost: true, autoShortBoost: false, autoEndgameNitro: isEndgame, autoEndgameEx: isEndgame };

  let autoDualBoost = true;
  let autoShortBoost = rng.next() < 0.35;
  let autoEndgameNitro = isEndgame && rng.next() < 0.55;
  let autoEndgameEx = isEndgame && rng.next() < 0.55;

  const numOps = aggressive ? rng.int(2, 4) : rng.int(1, 3);
  for (let opIdx = 0; opIdx < numOps; opIdx++) {
    const op = rng.int(0, 8);

    if (op === 0 || op === 1) {
      // Shift 1-2 steerMode run-length edges by ±1..±8 ticks
      const edges = [];
      for (let i = 1; i < n; i++) if (seg[i][0] !== seg[i - 1][0]) edges.push(i);
      if (edges.length) {
        const idx = rng.pick(edges);
        const shift = rng.pick([-8, -5, -3, -2, -1, 1, 2, 3, 5, 8]);
        const leftVal = seg[idx - 1][0], rightVal = seg[idx][0];
        if (shift > 0) {
          for (let k = idx; k < Math.min(n, idx + shift); k++) seg[k][0] = leftVal;
        } else {
          for (let k = Math.max(0, idx + shift); k < idx; k++) seg[k][0] = rightVal;
        }
      }
    } else if (op === 2) {
      // Shift a drift edge by ±1..±6 ticks
      const edges = [];
      for (let i = 1; i < n; i++) if (seg[i][1] !== seg[i - 1][1]) edges.push(i);
      if (edges.length) {
        const idx = rng.pick(edges);
        const shift = rng.pick([-6, -4, -2, -1, 1, 2, 4, 6]);
        const leftVal = seg[idx - 1][1], rightVal = seg[idx][1];
        if (shift > 0) {
          for (let k = idx; k < Math.min(n, idx + shift); k++) seg[k][1] = leftVal;
        } else {
          for (let k = Math.max(0, idx + shift); k < idx; k++) seg[k][1] = rightVal;
        }
      }
    } else if (op === 3) {
      // Micro-steer / L+R overlap adjustment window (2..14 ticks)
      const len = rng.int(2, 14);
      const t0 = rng.int(0, Math.max(0, n - len));
      const newSm = rng.int(0, 4);
      for (let k = t0; k < t0 + len; k++) seg[k][0] = newSm;
    } else if (op === 4) {
      // Short-boost W-tap timing shift (±1..±4 ticks) or insertion
      const taps = [];
      for (let i = 0; i < n; i++) if (seg[i][2]) taps.push(i);
      if (taps.length && rng.next() < 0.7) {
        const idx = rng.pick(taps);
        const dst = Math.max(0, Math.min(n - 1, idx + rng.pick([-4, -3, -2, -1, 1, 2, 3, 4])));
        seg[idx][2] = 0;
        seg[dst][2] = 1;
      } else {
        const dst = rng.int(0, n - 1);
        seg[dst][2] = 1;
      }
      autoShortBoost = rng.next() < 0.5;
    } else if (op === 5) {
      // Nitro (boostPulse) shift (±2..±30 ticks) or insert early nitro
      const boosts = [];
      for (let i = 0; i < n; i++) if (seg[i][3]) boosts.push(i);
      if (boosts.length && rng.next() < 0.7) {
        const idx = rng.pick(boosts);
        const dst = Math.max(0, Math.min(n - 1, idx + rng.pick([-30, -18, -10, -5, -2, 2, 5, 10, 18, 30])));
        seg[idx][3] = 0;
        seg[dst][3] = 1;
      } else {
        const dst = rng.int(0, n - 1);
        seg[dst][3] = 1;
      }
    } else if (op === 6) {
      // EX (exPulse) strategic mutation: insert, shift, or drop
      const exs = [];
      for (let i = 0; i < n; i++) if (seg[i][4]) exs.push(i);
      const r = rng.next();
      if (exs.length && r < 0.5) {
        const idx = rng.pick(exs);
        const dst = Math.max(0, Math.min(n - 1, idx + rng.pick([-80, -40, -20, -8, 8, 20, 40, 80])));
        seg[idx][4] = 0;
        seg[dst][4] = 1;
      } else if (exs.length && r < 0.7) {
        const idx = rng.pick(exs);
        seg[idx][4] = 0;
      } else {
        const dst = rng.int(0, n - 1);
        seg[dst][4] = 1;
      }
    } else if (op === 7) {
      // Short drift pulse insertion or deletion (4..16 ticks)
      const len = rng.int(4, 16);
      const t0 = rng.int(0, Math.max(0, n - len));
      const val = rng.next() < 0.5 ? 1 : 0;
      for (let k = t0; k < t0 + len; k++) seg[k][1] = val;
    } else {
      // Symmetric S-curve / phase-shift whole segment by ±1..±3 ticks
      const shift = rng.pick([-3, -2, -1, 1, 2, 3]);
      if (shift > 0) {
        const pad = seg[0].slice();
        for (let k = n - 1; k >= shift; k--) seg[k] = seg[k - shift];
        for (let k = 0; k < shift; k++) seg[k] = [pad[0], pad[1], 0, 0, 0];
      } else {
        const s = -shift;
        const pad = seg[n - 1].slice();
        for (let k = 0; k < n - s; k++) seg[k] = seg[k + s];
        for (let k = n - s; k < n; k++) seg[k] = [pad[0], pad[1], 0, 0, 0];
      }
    }
  }

  return { seg, autoDualBoost, autoShortBoost, autoEndgameNitro, autoEndgameEx };
}

class WorkerPool {
  constructor(count) {
    this.workers = [];
    this.nextReqId = 1;
    this.pending = new Map();
    for (let i = 0; i < count; i++) {
      const w = new Worker(WORKER_URL, {
        workerData: { workerId: i },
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

  async evalAll(checkpoints, candidates, evalParams) {
    const n = this.workers.length;
    const chunks = Array.from({ length: n }, () => []);
    for (let i = 0; i < candidates.length; i++) chunks[i % n].push(candidates[i]);

    const promises = [];
    for (let i = 0; i < n; i++) {
      if (!chunks[i].length) continue;
      const reqId = this.nextReqId++;
      promises.push(new Promise((resolve, reject) => {
        this.pending.set(reqId, { resolve, reject });
        this.workers[i].postMessage({
          type: 'eval',
          reqId,
          checkpoints,
          candidates: chunks[i],
          ...evalParams,
        });
      }));
    }
    const parts = await Promise.all(promises);
    return parts.flat();
  }

  async close() {
    await Promise.all(this.workers.map(w => w.terminate()));
  }
}

function selectDiverseBeam(validResults, beamWidth, isFinalStage) {
  if (!validResults.length) return [];

  // Score each candidate: lower is better!
  for (const r of validResults) {
    if (isFinalStage) {
      r.score = (r.completed ? r.finishMs : 1e9 - r.maxProg * 100) + r.newHardCrashes * 100_000;
      r.rawTime = r.completed ? r.finishMs : 1e9;
      r.energyScore = r.score;
    } else {
      const baseTime = r.lookaheadReached ? r.lookaheadReachMs : (r.stageReachMs + 5000 - r.maxProg * 2);
      const boostBonus = r.exitState === 2 ? 95 : r.exitState === 10 ? 90 : r.exitState === 3 ? 60 : 0;
      const energyCredit = r.exitSpeedKmh * 2.1 + r.exitSlots * 145 + r.exitGauge * 110 + r.exitExRatio * 240 + boostBonus + r.oneSubMs * 0.03;
      r.rawTime = baseTime;
      r.score = baseTime - energyCredit + r.st0Ms * 0.25 + r.newHardCrashes * 100_000;
      r.energyScore = baseTime - energyCredit * 1.45;
    }
  }

  const chosen = [];
  const usedIds = new Set();

  function isDistinct(cand, minSpatial = 0.18, minTime = 8) {
    for (const c of chosen) {
      const d = Math.hypot(cand.stageX - c.stageX, cand.stageZ - c.stageZ);
      const dt = Math.abs(cand.stageReachMs - c.stageReachMs);
      if (d < minSpatial && dt < minTime && cand.exitSlots === c.exitSlots && Math.abs(cand.exitExRatio - c.exitExRatio) < 0.05) {
        return false;
      }
    }
    return true;
  }

  function pickFrom(sorted, quota, minSpatial = 0.12) {
    let added = 0;
    for (const r of sorted) {
      if (chosen.length >= beamWidth || added >= quota) break;
      if (usedIds.has(r.id)) continue;
      if (minSpatial > 0 && !isDistinct(r, minSpatial)) continue;
      usedIds.add(r.id);
      chosen.push(r);
      added++;
    }
  }

  const byScore = validResults.slice().sort((a, b) => a.score - b.score);
  const byTime = validResults.slice().sort((a, b) => a.rawTime - b.rawTime);
  const byEnergy = validResults.slice().sort((a, b) => a.energyScore - b.energyScore);

  if (isFinalStage) {
    pickFrom(byScore, beamWidth, 0);
    return chosen;
  }

  // Always keep #1 best overall regardless of distance
  if (byScore.length) {
    usedIds.add(byScore[0].id);
    chosen.push(byScore[0]);
  }
  // Pool A: balanced effective time (50% of beam)
  pickFrom(byScore, Math.ceil(beamWidth * 0.50), 0.12);
  // Pool B: pure fastest time (20% of beam)
  pickFrom(byTime, Math.ceil(beamWidth * 0.20), 0.15);
  // Pool C: highest exit energy (slots + EX + speed) (20% of beam)
  pickFrom(byEnergy, Math.ceil(beamWidth * 0.20), 0.15);
  // Pool D: fill remaining with spatially diverse lines
  pickFrom(byScore, beamWidth, 0.35);
  pickFrom(byScore, beamWidth, 0);
  return chosen;
}

async function runSinglePass(pool, donors, championActions, opts, passIdx, rng) {
  const passStart = performance.now();
  const champTrace = await buildDonorTrace(`champ-p${passIdx}`, championActions);
  const allDonors = [champTrace, ...donors];

  // Build initial checkpoint at startProg
  const initSession = await createWr1636Session({ recordReplay: false, recordEdges: false });
  const prefixActions = [];
  let startTick = 0;
  if (opts.startProg > 0) {
    for (let i = 0; i < championActions.length; i++) {
      if (initSession.courseProgress() >= opts.startProg) {
        startTick = i;
        break;
      }
      const [sm, dr, tap, bo, ex] = championActions[i];
      initSession.stepStructuredAction({ steerMode: sm, driftHeld: dr, shortBoostTap: tap, boostPulse: bo, exPulse: ex });
      prefixActions.push([sm, dr, tap, bo, ex]);
    }
  }
  const initCkpt = initSession.captureCheckpoint();
  const startProgActual = initSession.courseProgress();

  // Build forward stages from startProgActual to 7543m
  const stageTargets = [];
  let p = startProgActual + opts.stageM;
  while (p < 7200) {
    stageTargets.push(Math.round(p));
    p += opts.stageM;
  }
  stageTargets.push(7543); // Final stage goes straight to finish line!

  let beam = [{
    ckpt: initCkpt,
    actions: prefixActions,
    stageProg: startProgActual,
    stageReachMs: initCkpt.elapsedMs,
    score: initCkpt.elapsedMs,
    isChampSeed: true,
  }];

  console.log(`\n=== Pass ${passIdx}: startProg=${startProgActual.toFixed(1)}m (tick ${startTick}), ${stageTargets.length} stages, beam=${opts.beam}, muts=${opts.muts}, workers=${opts.workers} ===`);

  for (let sIdx = 0; sIdx < stageTargets.length; sIdx++) {
    const tStage = performance.now();
    const targetProg = stageTargets[sIdx];
    const isFinal = sIdx === stageTargets.length - 1;
    const lookaheadProg = isFinal ? 7600 : Math.min(7543, targetProg + opts.lookaheadM);
    const isEndgame = targetProg >= 6400;

    // Estimate ticks needed for stage + lookahead (~0.66m/tick, generous margin)
    const distNeed = (lookaheadProg - beam[0].stageProg) + 240;
    const estTotalTicks = Math.max(380, Math.min(2600, Math.ceil(distNeed / 0.52)));
    const segTicks = isFinal ? estTotalTicks : Math.max(280, Math.ceil((targetProg - beam[0].stageProg + 140) / 0.55));
    const tailTicks = isFinal ? 0 : Math.max(200, estTotalTicks - segTicks);

    const checkpoints = beam.map(b => b.ckpt);
    const candidates = [];
    let candId = 0;

    for (let pIdx = 0; pIdx < beam.length; pIdx++) {
      const parent = beam[pIdx];
      const px = parent.ckpt.body.position.x;
      const pz = parent.ckpt.body.position.z;
      const pProg = parent.stageProg;

      // 1. Always preserve exact champion continuation on parent 0 (and donor-matched continuation on every parent)
      const champTick = findDonorTick(champTrace, pProg, px, pz);
      const basePair = extractSegment(champTrace.actions, pIdx === 0 && parent.isChampSeed ? parent.ckpt.tickIndex : champTick, segTicks, tailTicks);

      candidates.push({
        id: candId++,
        parentIdx: pIdx,
        segActions: basePair.seg,
        tailActions: basePair.tail,
        autoDualBoost: false,
        autoShortBoost: false,
        autoEndgameNitro: false,
        autoEndgameEx: false,
      });

      // Variant with smart autoDualBoost + autoShortBoost (+ endgame auto spend)
      candidates.push({
        id: candId++,
        parentIdx: pIdx,
        segActions: basePair.seg,
        tailActions: basePair.tail,
        autoDualBoost: true,
        autoShortBoost: true,
        autoEndgameNitro: isEndgame,
        autoEndgameEx: isEndgame,
      });

      // 2. Multi-WR Donor Splicing (for top 6 beam parents)
      if (pIdx < 6) {
        const donorSample = isEndgame ? allDonors.slice(1) : [allDonors[1], allDonors[2], allDonors[3], allDonors[7], allDonors[8], allDonors[10]].filter(Boolean);
        for (const donor of donorSample) {
          const dtick = findDonorTick(donor, pProg, px, pz);
          for (const shift of [0, -2, 2]) {
            const st = Math.max(0, dtick + shift);
            const dp = extractSegment(donor.actions, st, segTicks, tailTicks);
            candidates.push({
              id: candId++,
              parentIdx: pIdx,
              segActions: dp.seg,
              tailActions: dp.tail,
              autoDualBoost: true,
              autoShortBoost: rng.next() < 0.5,
              autoEndgameNitro: isEndgame,
              autoEndgameEx: isEndgame,
            });
          }
        }
      }

      // 3. Structured Physics-Aware Mutations
      const mutCount = isFinal ? Math.round(opts.muts * 1.6) : (pIdx < 4 ? opts.muts : Math.round(opts.muts * 0.65));
      for (let m = 0; m < mutCount; m++) {
        // 25% chance to mutate on top of a random WR donor instead of champ
        let srcSeg = basePair.seg;
        let srcTail = basePair.tail;
        if (allDonors.length > 1 && rng.next() < 0.25) {
          const d = rng.pick(allDonors);
          const dt = Math.max(0, findDonorTick(d, pProg, px, pz) + rng.int(-3, 3));
          const dp = extractSegment(d.actions, dt, segTicks, tailTicks);
          srcSeg = dp.seg;
          srcTail = dp.tail;
        }
        const mutated = mutateSegment(srcSeg, rng, { isEndgame, aggressive: m >= mutCount * 0.65 });
        candidates.push({
          id: candId++,
          parentIdx: pIdx,
          segActions: mutated.seg,
          tailActions: srcTail,
          autoDualBoost: mutated.autoDualBoost,
          autoShortBoost: mutated.autoShortBoost,
          autoEndgameNitro: mutated.autoEndgameNitro,
          autoEndgameEx: mutated.autoEndgameEx,
        });
      }
    }

    const rawResults = await pool.evalAll(checkpoints, candidates, {
      stageTargetProg: targetProg,
      lookaheadProg,
      isFinalStage: isFinal,
      maxEvalTicks: estTotalTicks,
      maxHardCrashes: 0,
    });

    const valid = rawResults.filter(r => !r.aborted && r.stageReached && (isFinal ? r.completed : true));
    const selected = selectDiverseBeam(valid, opts.beam, isFinal);
    if (!selected.length) {
      throw new Error(`Stage ${sIdx} (${targetProg}m) produced 0 zero-hard-crash survivors!`);
    }

    // Build next beam
    const nextBeam = selected.map((r, idx) => {
      const parent = beam[r.parentIdx];
      return {
        ckpt: r.stageCkpt,
        actions: parent.actions.concat(r.executedSeg),
        stageProg: r.stageProg,
        stageReachMs: r.stageReachMs,
        finishMs: r.finishMs,
        completed: r.completed,
        score: r.score,
        rawTime: r.rawTime,
        exitSpeedKmh: r.exitSpeedKmh,
        exitSlots: r.exitSlots,
        exitExRatio: r.exitExRatio,
        chargerGrazes: r.chargerGrazes,
        isChampSeed: idx === 0 && r.id === 0 && parent.isChampSeed,
      };
    });

    const best = nextBeam[0];
    // Compare best stageReachMs against champion at same targetProg
    const champRefTick = findDonorTick(champTrace, targetProg, best.ckpt.body.position.x, best.ckpt.body.position.z);
    const champRefMs = (champRefTick + 1) * 8;
    const deltaMs = best.stageReachMs - champRefMs;
    const stageSec = ((performance.now() - tStage) / 1000).toFixed(1);
    console.log(
      `  [S${String(sIdx + 1).padStart(2)}/${stageTargets.length} -> ${String(targetProg).padStart(4)}m]`
      + ` (${stageSec}s, ${candidates.length} cands -> ${valid.length} ok)`
      + ` best=${formatTime(isFinal ? best.finishMs : best.stageReachMs)} (${deltaMs >= 0 ? '+' : ''}${deltaMs}ms vs seed)`
      + ` | v=${best.exitSpeedKmh.toFixed(1)} sl=${best.exitSlots} ex=${(best.exitExRatio * 100).toFixed(0)}% grz=${best.chargerGrazes}`,
    );

    beam = nextBeam;
  }

  const winner = beam[0];
  console.log(`Pass ${passIdx} done in ${((performance.now() - passStart) / 1000).toFixed(1)}s -> best finish = ${formatTime(winner.finishMs)} (${winner.finishMs}ms)`);
  return winner;
}

async function saveVerifiedRecord(outPrefix, packedActions, meta) {
  // 1. Full independent clean rollout from tick 0 with full 3D recording
  const actions = packedActions.map(([steerMode, driftHeld, shortBoostTap, boostPulse, exPulse]) => ({
    steerMode, driftHeld, shortBoostTap, boostPulse, exPulse,
  }));
  const sRec = await replayWr1636StructuredActions(actions, { recordReplay: true, stopOnFinish: true });
  const sum = sRec.summary();
  assert.equal(sum.completed, true, 'Record must finish 2 laps');
  assert.equal(sum.hardCrashes, 0, 'Record must have 0 hard crashes');

  // 2. Independent raw edge replay verification -> 0.000000m parity!
  const edges = sRec.getRecordedEdgeTicks();
  const sVer = await replayWr1636EdgeTicks(edges, { recordReplay: false, stopOnFinish: true });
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
    vehicleId: WR1636_VEHICLE_ID,
    vehicleName: 'Light Knight Xun',
    trackId: 'village_R01',
    physicsProfile: 'stock-1636',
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

  fs.mkdirSync(path.dirname(outPrefix), { recursive: true });
  fs.writeFileSync(`${outPrefix}.json`, JSON.stringify(record));
  fs.writeFileSync(`${outPrefix}.replay.json`, JSON.stringify(sRec.buildWebReplayJson({
    id,
    label: `1636 Record Sprint (${formatTime(sum.finishMs)})`,
    kind: 'wr1636-record',
    parityEndPosDiffM: +parityDiffM.toFixed(6),
    deltaVsWr1Ms: sum.finishMs - 91296,
  })));
  fs.writeFileSync(`${outPrefix}.ksv`, sRec.exportKsvBuffer());

  return { sum, parityDiffM, record };
}

async function main() {
  const tStart = performance.now();
  const opts = parseArgs(process.argv.slice(2));
  const rng = new Rng(opts.rngSeed);

  const seedRec = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), opts.seed), 'utf8'));
  let champActions = seedRec.packedActions;
  let champMs = seedRec.summary.finishMs;
  console.log(`Loaded seed: ${seedRec.id} (${formatTime(champMs)}, ${champActions.length} ticks)`);

  // Load all 10 WR donors for multi-trajectory splicing
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const donors = [];
  for (const t of manifest.teachers) {
    const rec = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'results/wr-1636', t.jsonFile), 'utf8'));
    donors.push(await buildDonorTrace(t.id, rec.packedActions));
  }
  console.log(`Loaded ${donors.length} world-record donor trajectories (${formatTime(donors[0].finishMs)} .. ${formatTime(donors.at(-1).finishMs)})`);

  const pool = new WorkerPool(opts.workers);
  const passHistory = [];
  try {
    for (let pass = 1; pass <= opts.passes; pass++) {
      const winner = await runSinglePass(pool, donors, champActions, opts, pass, rng);
      passHistory.push({ pass, finishMs: winner.finishMs, finishTime: formatTime(winner.finishMs), deltaVsWr1Ms: winner.finishMs - 91296 });
      if (winner.finishMs < champMs) {
        const gain = champMs - winner.finishMs;
        champMs = winner.finishMs;
        champActions = winner.actions;
        const saved = await saveVerifiedRecord(path.resolve(process.cwd(), opts.output), champActions, {
          seed: opts.seed,
          startProg: opts.startProg,
          stageM: opts.stageM,
          beam: opts.beam,
          muts: opts.muts,
          passHistory,
        });
        console.log(
          `\n*** NEW RECORD SAVED (Pass ${pass}): ${formatTime(saved.sum.finishMs)} (${saved.sum.finishMs}ms, -${gain}ms vs prev, ${saved.sum.finishMs - 91296}ms vs WR #1)`
          + ` | L1=${formatTime(saved.sum.lap1Ms)} L2=${formatTime(saved.sum.lap2Ms)} | hardCr=${saved.sum.hardCrashes} grz=${saved.sum.chargerGrazes} | parity=${saved.parityDiffM.toFixed(6)}m ***\n`,
        );
        // Add new champion to donor pool for next pass!
        donors.unshift(await buildDonorTrace(`opt-pass${pass}-${champMs}`, champActions));
      } else {
        console.log(`Pass ${pass} did not improve upon ${formatTime(champMs)}.`);
      }
    }
  } finally {
    await pool.close();
  }

  console.log(`\nOptimization complete in ${((performance.now() - tStart) / 1000).toFixed(1)}s. Final best: ${formatTime(champMs)} (${champMs - 91296}ms vs WR #1).`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
