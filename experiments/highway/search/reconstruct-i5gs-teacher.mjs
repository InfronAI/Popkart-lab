import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { mkdirSync, writeFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { atomicJson, readJson } from '../../../apps/training-lab/src/storage.mjs';
import { exportSimulationKsv } from '../../../apps/training-lab/src/replays.mjs';
import { corners } from '../core/highway-driving.mjs';
import {
  PHYSICS_PROFILES,
  createFastSim,
  buildReferenceProfile,
  evaluateFidelity,
  verifyExactParity,
} from '../core/i5gs-teacher-solver.mjs';

function parseArgs(argv) {
  const opts = {
    output: null,
    vehicleId: 1587,
    refSource: 'i5gs',
    endStation: corners[1].start, // default 405m (end of bend 1)
    profile: 'pet800',
    dualAuto: true,
    beamWidth: 40,
    stepTicks: 5,
    lookaheadTicks: 6,
    polishRounds: 10,
    requireStock: 1,
    startOffset: 0,
    prefixFile: null,
    prefixTrim: 0,
    workers: Math.max(1, Math.min(8, os.cpus().length - 2)),
    maxTicks: null,
    slipWeight: 0.85,
    posWeight: 11.0,
    maxPosWeight: 4.0,
    lagWeight: 2.0,
    speedWeight: 0.55,
    stockWeight: 480,
    maxSlipDeg: 76,
    onsetSlack: 18,
    exactManeuver: false,
  };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const val = argv[++i];
    if (a === '--end-station') opts.endStation = Number(val);
    else if (a === '--vehicle') opts.vehicleId = Number(val);
    else if (a === '--ref') opts.refSource = val;
    else if (a === '--profile') opts.profile = val;
    else if (a === '--dual-auto') opts.dualAuto = val !== 'false';
    else if (a === '--beam') opts.beamWidth = Number(val);
    else if (a === '--step') opts.stepTicks = Number(val);
    else if (a === '--lookahead') opts.lookaheadTicks = Number(val);
    else if (a === '--polish') opts.polishRounds = Number(val);
    else if (a === '--require-stock') opts.requireStock = Number(val);
    else if (a === '--offset') opts.startOffset = Number(val);
    else if (a === '--prefix') opts.prefixFile = val;
    else if (a === '--prefix-trim') opts.prefixTrim = Number(val);
    else if (a === '--workers') opts.workers = Number(val);
    else if (a === '--max-ticks') opts.maxTicks = Number(val);
    else if (a === '--slip-weight') opts.slipWeight = Number(val);
    else if (a === '--pos-weight') opts.posWeight = Number(val);
    else if (a === '--max-pos-weight') opts.maxPosWeight = Number(val);
    else if (a === '--lag-weight') opts.lagWeight = Number(val);
    else if (a === '--speed-weight') opts.speedWeight = Number(val);
    else if (a === '--stock-weight') opts.stockWeight = Number(val);
    else if (a === '--max-slip') opts.maxSlipDeg = Number(val);
    else if (a === '--onset-slack') opts.onsetSlack = Number(val);
    else if (a === '--exact-maneuver') opts.exactManeuver = val !== 'false';
    else throw new Error(`Unknown option: ${a}`);
  }
  opts.output = pos[0];
  assert.ok(opts.output, 'Usage: reconstruct-i5gs-teacher <output.json> [--end-station 405] [--profile pet800|stock|pet800Garage|fitted] [--beam 40] [--step 5] [--polish 10] [--prefix prev.json]');
  assert.ok(PHYSICS_PROFILES[opts.profile], `Invalid profile: ${opts.profile}`);
  return opts;
}

class WorkerPool {
  constructor(count, workerData) {
    this.count = count;
    this.workerData = workerData;
    this.workers = [];
    this.nextBatchId = 1;
  }

  async init() {
    const workerUrl = new URL('../core/i5gs-teacher-worker.mjs', import.meta.url);
    const bootstrapUrl = new URL('../../../apps/training-lab/src/bootstrap.mjs', import.meta.url).href;
    await Promise.all(Array.from({ length: this.count }, () => new Promise((resolve, reject) => {
      const w = new Worker(workerUrl, {
        workerData: this.workerData,
        execArgv: ['--import', bootstrapUrl],
      });
      const onReady = msg => {
        if (msg?.ready) {
          w.off('message', onReady);
          this.workers.push(w);
          resolve();
        }
      };
      w.on('message', onReady);
      w.once('error', reject);
    })));
  }

  async evaluateBatch(tasks, evalOpts) {
    if (!tasks.length) return [];
    const batchId = this.nextBatchId++;
    const chunks = Array.from({ length: this.workers.length }, () => []);
    for (let i = 0; i < tasks.length; i++) {
      chunks[i % this.workers.length].push(tasks[i]);
    }
    const promises = chunks.map((chunk, wi) => {
      if (!chunk.length) return Promise.resolve([]);
      const w = this.workers[wi];
      return new Promise((resolve, reject) => {
        const onErr = err => {
          w.off('message', onMsg);
          reject(err);
        };
        const onMsg = msg => {
          if (msg?.batchId === batchId) {
            w.off('message', onMsg);
            w.off('error', onErr);
            resolve(msg.results);
          }
        };
        w.on('message', onMsg);
        w.once('error', onErr);
        w.postMessage({ batchId, tasks: chunk, evalOpts });
      });
    });
    const parts = await Promise.all(promises);
    const byId = new Map();
    for (const part of parts) for (const r of part) byId.set(r.id, r);
    return tasks.map(t => byId.get(t.id));
  }

  async close() {
    await Promise.all(this.workers.map(w => w.terminate()));
    this.workers = [];
  }
}

/** Generate physically rich native key chunks of length `step` for a beam state. */
function expandCandidates(beam, step, { vehicleId = 1587, dualAuto = true } = {}) {
  const end = beam.end;
  const prevMask = beam.keys.length ? beam.keys.at(-1) : 1;
  const chunks = [];
  const fill = mask => Array(step).fill(mask);
  const add = seq => chunks.push(seq);

  // Core steering holds
  add(fill(1));          // W
  add(fill(1 | 4));      // W+L
  add(fill(1 | 8));      // W+R

  const activeNitro = (end.physicsState === 3 || end.physicsState === 4 || end.physicsState === 10) && (end.stateRemainingMs || 0) > 120;
  // Drift initiation / continuation (disabled on pure straightaways where i5gs is not drifting so car never spins on narrow bridges!)
  const wantDrift = end.activeDrift || end.oneSubstepDrift || Math.abs(end.slipDeg) > 14 || Math.abs(beam.refSlipDeg || 0) > 10 || beam.refNearDrift !== false;
  if (wantDrift) {
    add(fill(1 | 4 | 16)); // W+L+Shift
    add(fill(1 | 8 | 16)); // W+R+Shift
    add(fill(1 | 16));     // W+Shift (neutral hold)
    // CRITICAL Popkart mechanic: mask 29 (W+L+R+Shift) overlaps opposite steer while keeping activeDrift alive!
    if ((prevMask & 16) || end.activeDrift) {
      add(fill(1 | 4 | 8 | 16)); // 29: overlapping countersteer while Shift held!
      if (!activeNitro) {
        add(fill(4 | 8 | 16));   // 28: coasting overlapping countersteer (only when not burning active nitro!)
      }
    }
  }

  // Sub-step transitions (critical for sharp flicks, drift-entry+counter, and release+recover!)
  if (step >= 4) {
    const half = Math.floor(step / 2);
    const rest = step - half;
    add([...Array(half).fill(1 | 4), ...Array(rest).fill(1)]);
    add([...Array(half).fill(1 | 8), ...Array(rest).fill(1)]);
    if (wantDrift) {
      // Drift entry -> overlapping countersteer (29)
      add([...Array(half).fill(1 | 4 | 16), ...Array(rest).fill(1 | 4 | 8 | 16)]);
      add([...Array(half).fill(1 | 8 | 16), ...Array(rest).fill(1 | 4 | 8 | 16)]);
      // Quick drift tap -> release
      const tap = 2;
      add([...Array(tap).fill(1 | 4 | 16), ...Array(step - tap).fill(1 | 4)]);
      add([...Array(tap).fill(1 | 8 | 16), ...Array(step - tap).fill(1 | 8)]);
      if ((prevMask & 16) || end.activeDrift) {
        // Release Shift mid-step into steer to settle gauge cleanly!
        add([...Array(half).fill(1 | 4 | 8 | 16), ...Array(rest).fill(1 | 8)]);
        add([...Array(half).fill(1 | 4 | 8 | 16), ...Array(rest).fill(1 | 4)]);
        add([...Array(half).fill(1 | 4 | 16), ...Array(rest).fill(1 | 8)]);
        add([...Array(half).fill(1 | 8 | 16), ...Array(rest).fill(1 | 4)]);
      }
    }
  }

  // Coasting / braking options: NEVER release W during active nitro except extreme 180-deg hairpin emergency!
  const highSlip = Math.abs(end.slipDeg) > 20 || end.activeDrift || end.oneSubstepDrift || Math.abs(beam.refSlipDeg || 0) > 25;
  const hairpinEmergency = Math.abs(end.slipDeg) > 76 || Math.abs(beam.refSlipDeg || 0) > 76 || Math.abs(beam.lat || 0) > 6.5;
  if (highSlip && (!activeNitro || hairpinEmergency)) {
    add(fill(4));          // L coast
    add(fill(8));          // R coast
    if (wantDrift) {
      add(fill(4 | 16));   // L+Shift coast-drift (tight hairpin rotation without acceleration)
      add(fill(8 | 16));   // R+Shift coast-drift
    }
    if (Math.abs(beam.lat || 0) > 2.2 || end.kph > 225) {
      add(fill(2 | 4));    // S+L brake
      add(fill(2 | 8));    // S+R brake
    }
  }

  // Short-boost tap when drift-exit window is open (and on 1449 also allow st=3/10 -> 318.5 km/h st=2 override!)
  const allowSb = end.canShortBoost && (end.physicsState === 0 || (vehicleId === 1449 && (end.physicsState === 3 || end.physicsState === 10)));
  if (allowSb && step >= 2) {
    add([0, ...Array(step - 1).fill(1)]);
    add([4, ...Array(step - 1).fill(1 | 4)]);
    add([8, ...Array(step - 1).fill(1 | 8)]);
    if (wantDrift) {
      add([4, ...Array(step - 1).fill(1 | 8 | 16)]);
      add([8, ...Array(step - 1).fill(1 | 4 | 16)]);
    }
  }

  // Manual dual-boost trigger (bit 32) when dualAuto is disabled (kartweb.app AI leaderboard requirement!)
  if (!dualAuto && end.dualMode === 1) {
    const dualBases = wantDrift ? [1, 1 | 4, 1 | 8, 1 | 4 | 16, 1 | 8 | 16] : [1, 1 | 4, 1 | 8];
    for (const m of dualBases) {
      add([m | 32, ...Array(step - 1).fill(m)]);
    }
  }

  // Nitro activation branches when stock > 0 and physicsState === 0 (or about to finish current nitro)
  const canNitroSoon = end.stock > 0 && (end.physicsState === 0 || (end.stateRemainingMs > 0 && end.stateRemainingMs <= step * 16 + 16));
  if (canNitroSoon) {
    const nitroBases = wantDrift ? [1, 1 | 4, 1 | 8, 1 | 4 | 16, 1 | 8 | 16] : [1, 1 | 4, 1 | 8];
    for (const m of nitroBases) {
      add([m | 32, ...Array(step - 1).fill(m)]);
      if (end.physicsState !== 0 && step >= 3) {
        const mid = Math.floor(step / 2);
        const seq = Array(step).fill(m);
        seq[mid] = m | 32;
        add(seq);
      }
    }
  }

  // EX (instant-acceleration, bit 64) branches when EX energy is usable and not yet active
  if (end.exUsable && !end.exActive) {
    const exBases = wantDrift ? [1, 1 | 4, 1 | 8, 1 | 4 | 16, 1 | 8 | 16, 1 | 4 | 8 | 16] : [1, 1 | 4, 1 | 8];
    for (const m of exBases) {
      add([m | 64, ...Array(step - 1).fill(m)]);
      if (canNitroSoon && (m === 1 || m === (1 | 4) || m === (1 | 8))) {
        add([m | 32 | 64, ...Array(step - 1).fill(m)]);
      }
    }
  }

  // Deduplicate identical chunks
  const seen = new Set();
  const unique = [];
  for (const seq of chunks) {
    const key = seq.join(',');
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(seq);
    }
  }
  return unique;
}

/** Niche key for behavioral diversity preservation across beam steps. */
function nicheKey(item) {
  const slip = item.end.slipDeg;
  const slipBin = slip < -45 ? -3 : slip < -22 ? -2 : slip < -7 ? -1 : slip <= 7 ? 0 : slip <= 22 ? 1 : slip <= 45 ? 2 : 3;
  const nitroCount = item.events.releases.length;
  const stock = item.end.stock;
  const gVal = Math.max(item.end.gauge || 0, item.end.pendingRatio || 0);
  const gaugeBin = Math.min(4, Math.floor(gVal * 5));
  const stateBin = item.end.physicsState === 10 ? 2 : (item.end.physicsState === 3 || item.end.physicsState === 4) ? 1 : 0;
  const exBin = item.end.exActive ? 2 : (item.events.exActivations?.length ? 1 : 0);
  const latBin = Math.max(-3, Math.min(3, Math.round((item.lat || 0) / 2.5)));
  return `${slipBin}|${nitroCount}:${stock}:${gaugeBin}:${stateBin}:${exBin}|${latBin}`;
}

function selectDiverseBeam(candidates, beamWidth) {
  const clean = candidates.filter(c => c.crashes === 0);
  const pool = clean.length >= Math.min(8, beamWidth) ? clean : candidates;
  pool.sort((a, b) => a.score - b.score);

  const selected = [];
  const used = new Set();
  const stateDedup = new Set();
  const tryAdd = c => {
    if (selected.length >= beamWidth || used.has(c.id)) return false;
    const gBucket = Math.round(Math.max(c.end.gauge || 0, c.end.pendingRatio || 0) * 10);
    const sk = `${c.end.x.toFixed(1)},${c.end.z.toFixed(1)},${Math.round(c.end.slipDeg / 4)},${c.events.releases.length}:${c.end.stock}:${gBucket}`;
    if (stateDedup.has(sk)) return false;
    stateDedup.add(sk);
    used.add(c.id);
    selected.push(c);
    return true;
  };

  // Pool A (25%): High-charge / nitro-release elites (prevents shallow-drift greed from killing full-tank builders!)
  const chargeSorted = pool.slice().sort((a, b) => {
    const ca = a.events.releases.length * 2.0 + a.end.stock * 1.5 + (a.end.gauge || 0) * 0.6 + (a.end.pendingRatio || 0) * 0.4;
    const cb = b.events.releases.length * 2.0 + b.end.stock * 1.5 + (b.end.gauge || 0) * 0.6 + (b.end.pendingRatio || 0) * 0.4;
    if (Math.abs(cb - ca) > 0.08) return cb - ca;
    return a.score - b.score;
  });
  const chargeQuota = Math.max(4, Math.floor(beamWidth * 0.25));
  for (const c of chargeSorted) {
    if (selected.length >= chargeQuota) break;
    tryAdd(c);
  }

  // Pool B (15%): Fastest arc / speed elites
  const fastSorted = pool.slice().sort((a, b) => (b.arc + b.end.kph * 0.05) - (a.arc + a.end.kph * 0.05));
  const fastTarget = selected.length + Math.max(3, Math.floor(beamWidth * 0.15));
  for (const c of fastSorted) {
    if (selected.length >= fastTarget) break;
    tryAdd(c);
  }

  // Pool B2 (15%): Reference-slip & line-aligned elites (keeps hairpin-ready branches alive when lag greed wants to overshoot!)
  const alignSorted = pool.slice().sort((a, b) => {
    const ea = Math.abs((a.end.slipDeg || 0) - (a.refSlipDeg || 0)) * 1.2 + Math.abs(a.lat || 0) * 6 + Math.abs((a.end.kph || 0) - (a.refKph || 240)) * 0.15;
    const eb = Math.abs((b.end.slipDeg || 0) - (b.refSlipDeg || 0)) * 1.2 + Math.abs(b.lat || 0) * 6 + Math.abs((b.end.kph || 0) - (b.refKph || 240)) * 0.15;
    return ea - eb;
  });
  const alignTarget = selected.length + Math.max(3, Math.floor(beamWidth * 0.15));
  for (const c of alignSorted) {
    if (selected.length >= alignTarget) break;
    tryAdd(c);
  }

  // Pool C (40%): Behavioral niche champions (slip direction x charge x lateral position)
  const byNiche = new Map();
  for (const c of pool) {
    const nk = nicheKey(c);
    if (!byNiche.has(nk)) byNiche.set(nk, c); // pool is already sorted by score!
  }
  const nicheTarget = Math.floor(beamWidth * 0.85);
  for (const c of byNiche.values()) {
    if (selected.length >= nicheTarget) break;
    tryAdd(c);
  }

  // Pool D (remaining): Global best
  for (const c of pool) {
    if (selected.length >= beamWidth) break;
    tryAdd(c);
  }
  for (const c of pool) {
    if (selected.length >= beamWidth) break;
    if (!used.has(c.id)) { used.add(c.id); selected.push(c); }
  }

  return selected;
}

/** Compress key array into run-length segments. */
function toRuns(keys) {
  const runs = [];
  for (let i = 0; i < keys.length; i++) {
    const m = keys[i];
    if (runs.length && runs.at(-1).mask === m) runs.at(-1).len++;
    else runs.push({ mask: m, start: i, len: 1 });
  }
  return runs;
}

/**
 * Multi-scale coordinate + neighborhood polishing on a complete native key sequence.
 */
async function polishSequence(pool, bestKeys, ref, opts, evalOpts, frozenPrefixLen = 0) {
  let curKeys = bestKeys.slice();
  const [initRes] = await pool.evaluateBatch([{ id: 0, keys: curKeys, startOffset: opts.startOffset, needFidelity: true }], evalOpts);
  let curBest = initRes;
  console.log(`[Polish 0] score=${curBest.score.toFixed(2)} crashes=${curBest.crashes} gate=${curBest.gateHit ? curBest.gateHit.ms.toFixed(1) + 'ms' : 'NO'} kph=${(curBest.gateHit?.kph ?? curBest.end.kph).toFixed(1)} stock=${curBest.gateHit?.stock ?? curBest.end.stock} gauge=${((curBest.gateHit?.gauge ?? curBest.end.gauge) * 100).toFixed(0)}% posRmse=${curBest.fidelity.posRmse.toFixed(2)}m slipCorr=${curBest.fidelity.slipCorr.toFixed(3)}`);

  const candidateMasks = [1, 1 | 4, 1 | 8, 1 | 4 | 16, 1 | 8 | 16, 1 | 4 | 8 | 16, 1 | 16, 4 | 8 | 16, 4, 8, 0];

  for (let round = 1; round <= opts.polishRounds; round++) {
    const runs = toRuns(curKeys);
    const proposals = [];
    let nextId = 1;
    const seen = new Set([curKeys.join(',')]);
    const propose = arr => {
      // Ensure tail has enough buffer if shortened
      const padded = arr.length < curKeys.length + 12 ? [...arr, ...Array(12).fill(1)] : arr;
      const key = padded.join(',');
      if (!seen.has(key)) {
        seen.add(key);
        proposals.push({ id: nextId++, keys: padded, startOffset: opts.startOffset });
      }
    };

    // 1. Shift every run boundary after frozenPrefixLen by +-1, +-2, +-3 ticks
    for (let r = 0; r < runs.length - 1; r++) {
      const a = runs[r], b = runs[r + 1];
      const boundary = b.start;
      if (boundary <= frozenPrefixLen) continue;
      for (const delta of [-3, -2, -1, 1, 2, 3]) {
        const nb = boundary + delta;
        if (nb <= Math.max(frozenPrefixLen, a.start) || nb >= b.start + b.len) continue;
        const copy = curKeys.slice();
        if (delta > 0) {
          for (let k = boundary; k < nb; k++) copy[k] = a.mask;
        } else {
          for (let k = nb; k < boundary; k++) copy[k] = b.mask;
        }
        propose(copy);
      }
    }

    // 2. Try alternative mask for short runs (<= 8 ticks) or inserting 2-tick micro-pulses at boundaries
    for (let r = 0; r < runs.length; r++) {
      const seg = runs[r];
      if (seg.start < frozenPrefixLen) continue;
      if (seg.len <= 8) {
        for (const m of candidateMasks) {
          if (m === seg.mask) continue;
          const copy = curKeys.slice();
          for (let k = seg.start; k < seg.start + seg.len; k++) copy[k] = m;
          propose(copy);
        }
      }
      // Try moving nitro press (bit 32) or EX press (bit 64) earlier/later by 1..4 ticks
      for (const bit of [32, 64]) {
        if (seg.mask & bit) {
          for (const d of [-4, -3, -2, -1, 1, 2, 3, 4]) {
            const target = seg.start + d;
            if (target < frozenPrefixLen || target >= curKeys.length) continue;
            const copy = curKeys.slice();
            for (let k = seg.start; k < seg.start + seg.len; k++) copy[k] = copy[k] & ~bit;
            copy[target] = copy[target] | bit;
            propose(copy);
          }
        }
      }
    }

    // 3. Sliding 3-tick window substitutions every 6 ticks (local micro-optimization)
    const winStep = round % 2 === 1 ? 6 : 5;
    const winStartOffset = (round * 2) % winStep;
    const activeLen = curBest.gateHit ? curBest.gateHit.tick : curKeys.length;
    for (let t = frozenPrefixLen + winStartOffset; t < activeLen - 2; t += winStep) {
      const orig = curKeys[t];
      // Test key steering/shift/coast tweaks on 2-3 tick window
      const tweaks = [1, 1 | 4, 1 | 8, 1 | 4 | 16, 1 | 8 | 16, 1 | 4 | 8 | 16, 1 | 16, 0];
      for (const m of tweaks) {
        if (m === orig && curKeys[t + 1] === m) continue;
        const copy = curKeys.slice();
        copy[t] = m;
        copy[t + 1] = m;
        if (round <= 4 && t + 2 < activeLen) copy[t + 2] = m;
        propose(copy);
      }
    }

    if (!proposals.length) break;
    // Cap batch size per round if huge, prioritizing boundary shifts + nitro shifts
    const batch = proposals.slice(0, 1200);
    const results = await pool.evaluateBatch(batch, evalOpts);

    // Pick best strictly clean improvement
    let bestCand = null;
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (r.crashes > 0) continue;
      if (!r.gateHit && curBest.gateHit) continue;
      if (r.score < curBest.score - 1e-4) {
        if (!bestCand || r.score < bestCand.res.score) {
          bestCand = { res: r, keys: batch[i].keys };
        }
      }
    }

    if (!bestCand) {
      console.log(`[Polish ${round}] converged (tested ${batch.length} edits, no further improvement)`);
      break;
    }

    // Greedy combination: also try combining top-5 non-overlapping improvements!
    const topImps = [];
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (r.crashes === 0 && (r.gateHit || !curBest.gateHit) && r.score < curBest.score - 0.5) {
        topImps.push({ res: r, keys: batch[i].keys });
      }
    }
    topImps.sort((a, b) => a.res.score - b.res.score);

    let chosenKeys = bestCand.keys;
    let chosenRes = bestCand.res;

    if (topImps.length >= 2) {
      const combos = [];
      let combined = topImps[0].keys.slice();
      for (let k = 1; k < Math.min(8, topImps.length); k++) {
        const alt = topImps[k].keys;
        const merged = combined.slice();
        let applied = 0;
        for (let t = frozenPrefixLen; t < Math.min(curKeys.length, alt.length); t++) {
          if (alt[t] !== curKeys[t] && combined[t] === curKeys[t]) {
            merged[t] = alt[t];
            applied++;
          }
        }
        if (applied > 0) {
          combos.push({ id: k, keys: merged, startOffset: opts.startOffset });
        }
      }
      if (combos.length) {
        const comboRes = await pool.evaluateBatch(combos, evalOpts);
        for (let i = 0; i < comboRes.length; i++) {
          const r = comboRes[i];
          if (r.crashes === 0 && (r.gateHit || !chosenRes.gateHit) && r.score < chosenRes.score) {
            chosenRes = r;
            chosenKeys = combos[i].keys;
          }
        }
      }
    }

    // Trim keys cleanly to gate crossing + 2 ticks
    const trimLen = chosenRes.gateHit ? chosenRes.gateHit.tick + 2 : chosenKeys.length;
    curKeys = chosenKeys.slice(0, trimLen);
    const [refreshed] = await pool.evaluateBatch([{ id: 0, keys: curKeys, startOffset: opts.startOffset, needFidelity: true }], evalOpts);
    curBest = refreshed;
    console.log(`[Polish ${round}] tested=${batch.length} score=${curBest.score.toFixed(2)} gate=${curBest.gateHit ? curBest.gateHit.ms.toFixed(1) + 'ms' : 'NO'} (gap=${curBest.fidelity.timeGapMs?.toFixed(1)}ms) kph=${(curBest.gateHit?.kph ?? curBest.end.kph).toFixed(1)} stock=${curBest.gateHit?.stock ?? curBest.end.stock} gauge=${((curBest.gateHit?.gauge ?? curBest.end.gauge) * 100).toFixed(0)}% posRmse=${curBest.fidelity.posRmse.toFixed(2)}m slipMae=${curBest.fidelity.slipMae.toFixed(1)}° slipCorr=${curBest.fidelity.slipCorr.toFixed(3)}`);
  }

  return { keys: curKeys, best: curBest };
}

async function main() {
  const tStart = performance.now();
  const opts = parseArgs(process.argv.slice(2));
  console.log('=== i5gs Native Key Teacher Reconstruction ===');
  console.log({ ...opts, profileDesc: PHYSICS_PROFILES[opts.profile].description });

  // Reference setup on main thread
  const mainSim = await createFastSim({ vehicleId: opts.vehicleId, profile: opts.profile, dualAuto: opts.dualAuto });
  const ref = buildReferenceProfile(mainSim.road, opts.endStation, { refSource: opts.refSource });
  console.log(`Reference target: station=${opts.endStation}m, arc=${ref.gateArc.toFixed(1)}m, refTime=${ref.segmentMs.toFixed(1)}ms, exitKph=${ref.gateKph.toFixed(1)}, nitroOnsets=${ref.nitroOnsets.map(n => n.raceMs + 'ms@' + n.arc.toFixed(0) + 'm').join(', ')}${ref.exOnsets?.length ? ', exOnsets=' + ref.exOnsets.map(e => e.raceMs + 'ms@' + e.arc.toFixed(0) + 'm').join(', ') : ''}`);

  // Optional prefix inheritance from previous corner!
  let initialKeys = [];
  let frozenPrefixLen = 0;
  if (opts.prefixFile) {
    const prev = readJson(opts.prefixFile);
    assert.ok(Array.isArray(prev.keys) && prev.keys.length > 0, `Prefix file missing keys: ${opts.prefixFile}`);
    // Trim prefix to exact gate crossing tick if available (no trailing buffer)
    const cut = Math.max(0, (prev.fidelity?.finished && prev.gateTick ? prev.gateTick : prev.keys.length) - opts.prefixTrim);
    initialKeys = prev.keys.slice(0, cut);
    frozenPrefixLen = initialKeys.length;
    console.log(`Inherited ${frozenPrefixLen} ticks (${frozenPrefixLen * 16}ms, trim=${opts.prefixTrim}) from ${opts.prefixFile}`);
  }

  const evalOpts = {
    targetEndArc: ref.gateArc,
    requireStockAtEnd: opts.requireStock,
    maxAllowedSlipDeg: opts.maxSlipDeg,
    onsetArcSlack: opts.onsetSlack,
    exactManeuver: opts.exactManeuver,
    scoreStartIdx: frozenPrefixLen,
    vehicleId: opts.vehicleId,
    weights: opts.exactManeuver ? {} : {
      lag: opts.lagWeight,
      pos: opts.posWeight,
      maxPos: opts.maxPosWeight,
      slip: opts.slipWeight,
      speed: opts.speedWeight,
      stockBonus: opts.stockWeight,
    },
  };

  const pool = new WorkerPool(opts.workers, {
    vehicleId: opts.vehicleId,
    refSource: opts.refSource,
    profile: opts.profile,
    dualAuto: opts.dualAuto,
    endStation: opts.endStation,
    prefixKeys: initialKeys,
    startOffset: opts.startOffset,
  });
  await pool.init();
  console.log(`Initialized ${opts.workers} worker threads in ${((performance.now() - tStart) / 1000).toFixed(2)}s`);

  try {
    // Initialize beam
    let beams;
    let prefixRefMs = 0;
    if (initialKeys.length > 0) {
      const [seedRes] = await pool.evaluateBatch([{ id: 0, keys: initialKeys, startOffset: opts.startOffset }], evalOpts);
      assert.equal(seedRes.crashes, 0, 'Inherited prefix has collisions');
      beams = [{ ...seedRes, keys: initialKeys }];
      prefixRefMs = ref.dense[seedRes.refIdx]?.raceMs ?? 0;
      console.log(`Prefix end state: arc=${seedRes.arc.toFixed(1)}m kph=${seedRes.end.kph.toFixed(1)} slip=${seedRes.end.slipDeg.toFixed(1)}° stock=${seedRes.end.stock} gauge=${(seedRes.end.gauge * 100).toFixed(0)}% st=${seedRes.end.physicsState}`);
    } else {
      // Launch straight for first 16 ticks (256ms); on wr00 also seed t=96ms startRaceBooster re-trigger!
      const launchKeys = Array(16).fill(1);
      const launchCandidates = [launchKeys];
      if (opts.refSource === 'wr00') {
        const retrigger = Array(16).fill(1);
        retrigger[5] = 0; // W up at 80ms -> W down at 96ms re-triggers 1400ms start boost!
        launchCandidates.push(retrigger);
      }
      const seedResults = await pool.evaluateBatch(
        launchCandidates.map((k, idx) => ({ id: idx, keys: k, startOffset: opts.startOffset })),
        evalOpts,
      );
      beams = seedResults.map((r, idx) => ({ ...r, keys: launchCandidates[idx] }));
    }

    const remainingRefMs = Math.max(2500, ref.segmentMs - prefixRefMs);
    const maxTicks = opts.maxTicks ?? Math.ceil((frozenPrefixLen * 16 + remainingRefMs * 1.45 + 2500) / 16);
    const completed = [];
    let totalEvals = 0;

    for (let stepIdx = 0; ; stepIdx++) {
      const curTicks = beams[0].keys.length;
      if (curTicks >= maxTicks) break;

      // Expand all active beams
      const tasks = [];
      let taskId = 1;
      for (const b of beams) {
        if (b.gateHit) continue;
        const chunks = expandCandidates(b, opts.stepTicks, { vehicleId: opts.vehicleId, dualAuto: opts.dualAuto });
        for (const chunk of chunks) {
          tasks.push({
            id: taskId++,
            keys: b.keys.concat(chunk),
            startOffset: opts.startOffset,
            lookaheadTicks: opts.lookaheadTicks,
            lookaheadMask: chunk.at(-1) & ~32, // continue last steering/drift without repeating Ctrl
          });
        }
      }
      if (!tasks.length) break;

      const results = await pool.evaluateBatch(tasks, evalOpts);
      totalEvals += results.length;

      const active = [];
      for (let i = 0; i < results.length; i++) {
        const r = results[i];
        const item = { ...r, keys: tasks[i].keys };
        if (r.gateHit && r.crashes === 0) {
          completed.push(item);
        } else {
          active.push(item);
        }
      }

      if (!active.length) break;
      beams = selectDiverseBeam(active, opts.beamWidth);

      // Keep top completed candidates sorted
      completed.sort((a, b) => a.score - b.score);
      if (completed.length > 24) completed.length = 24;

      if (stepIdx % 5 === 0 || completed.length > 0 && stepIdx % 2 === 0) {
        const top = beams[0];
        const bestDone = completed[0];
        const doneStr = bestDone
          ? ` | DONE(${completed.length}): ${bestDone.gateHit.ms.toFixed(1)}ms kph=${bestDone.gateHit.kph.toFixed(1)} stk=${bestDone.gateHit.stock} g=${(bestDone.gateHit.gauge * 100).toFixed(0)}%`
          : '';
        console.log(`[Beam t=${(top.keys.length * 16).toString().padStart(5)}ms] evals=${tasks.length} bestArc=${top.arc.toFixed(1)}/${ref.gateArc.toFixed(0)}m kph=${top.end.kph.toFixed(1)} slip=${top.end.slipDeg.toFixed(0)}°(ref ${top.refSlipDeg.toFixed(0)}°) rel=${top.events.releases.length} stk=${top.end.stock} g=${(top.end.gauge * 100).toFixed(0)}% score=${top.score.toFixed(1)}${doneStr}`);
      }

      // Stop early once we have plenty of strong finished trajectories AND all remaining beams are well past best finish time
      if (completed.length >= 12 && curTicks > completed[0].gateHit.tick + 18) break;
    }

    console.log(`\nBeam search finished: ${totalEvals} evals in ${((performance.now() - tStart) / 1000).toFixed(1)}s, clean completions=${completed.length}`);
    assert.ok(completed.length > 0, 'No clean zero-collision gate completion found!');

    // Evaluate fidelity of top 5 completed beams to choose best starting seed for polishing
    const topSeeds = completed.slice(0, 6);
    const seedEvals = await pool.evaluateBatch(
      topSeeds.map((c, idx) => ({ id: idx, keys: c.keys.slice(0, c.gateHit.tick + 2), startOffset: opts.startOffset, needFidelity: true })),
      evalOpts,
    );
    console.log('\n--- Top Beam Completions ---');
    for (let i = 0; i < seedEvals.length; i++) {
      const f = seedEvals[i].fidelity;
      console.log(`  #${i}: score=${seedEvals[i].score.toFixed(1)} time=${f.timeMs.toFixed(1)}ms (gap=${f.timeGapMs.toFixed(1)}ms, ${f.timeRatioPct.toFixed(2)}%) exitKph=${f.exitKph.toFixed(1)} stk=${f.exitStock} g=${(f.exitGauge * 100).toFixed(0)}% posRmse=${f.posRmse.toFixed(2)}m spdMae=${f.speedMae.toFixed(1)} slipMae=${f.slipMae.toFixed(1)}° slipCorr=${f.slipCorr.toFixed(3)} nitroAlign=${(f.nitroAlign * 100).toFixed(0)}%`);
    }

    let bestSeedIdx = 0;
    for (let i = 1; i < seedEvals.length; i++) {
      if (seedEvals[i].score < seedEvals[bestSeedIdx].score) bestSeedIdx = i;
    }
    const seedKeys = topSeeds[bestSeedIdx].keys.slice(0, topSeeds[bestSeedIdx].gateHit.tick + 2);

    console.log(`\n--- Stage 2: Polishing seed #${bestSeedIdx} (${opts.polishRounds} rounds) ---`);
    const polished = await polishSequence(pool, seedKeys, ref, opts, evalOpts, frozenPrefixLen);

    // Stage 3: Exact official createKeyboardDrive parity verification & artifact export!
    console.log('\n--- Stage 3: Official createKeyboardDrive Parity Verification ---');
    const rawFinalKeys = polished.keys.slice(0, polished.best.gateHit.tick + 2);
    const { fast, snapshot, keys: finalKeys } = await verifyExactParity(rawFinalKeys, {
      vehicleId: opts.vehicleId,
      refSource: opts.refSource,
      profile: opts.profile,
      dualAuto: opts.dualAuto,
      startOffset: opts.startOffset,
      endStation: opts.endStation,
    });
    const finalFidelity = evaluateFidelity(fast, ref);
    console.log('EXACT PARITY VERIFIED (0.000000m diff vs createKeyboardDrive)!');
    console.log({
      profile: opts.profile,
      endStation: opts.endStation,
      ticks: finalKeys.length,
      timeMs: finalFidelity.timeMs !== null ? +finalFidelity.timeMs.toFixed(2) : null,
      refMs: +finalFidelity.refMs.toFixed(2),
      timeGapMs: finalFidelity.timeGapMs !== null ? +finalFidelity.timeGapMs.toFixed(2) : null,
      timeRatioPct: +finalFidelity.timeRatioPct.toFixed(2),
      exitKph: +finalFidelity.exitKph.toFixed(2),
      refExitKph: +finalFidelity.refExitKph.toFixed(2),
      exitStock: finalFidelity.exitStock,
      exitGaugePct: +(finalFidelity.exitGauge * 100).toFixed(1),
      crashes: finalFidelity.crashes,
      posRmseM: +finalFidelity.posRmse.toFixed(3),
      maxPosErrM: +finalFidelity.maxPosErr.toFixed(3),
      speedMaeKph: +finalFidelity.speedMae.toFixed(2),
      yawMaeDeg: +finalFidelity.yawMae.toFixed(2),
      slipMaeDeg: +finalFidelity.slipMae.toFixed(2),
      slipCorr: +finalFidelity.slipCorr.toFixed(4),
      driftIoU: +finalFidelity.driftIoU.toFixed(3),
      nitroAlignPct: +(finalFidelity.nitroAlign * 100).toFixed(1),
      dualAlignPct: +(finalFidelity.dualAlign * 100).toFixed(1),
      events: finalFidelity.events,
    });

    // Save KSV & replay JSON next to output
    mkdirSync(path.dirname(path.resolve(opts.output)), { recursive: true });
    const baseNoExt = opts.output.replace(/\.json$/i, '');
    const ksvPath = baseNoExt + '.ksv';
    const replayPath = baseNoExt + '.replay.json';
    const ksvBytes = exportSimulationKsv(snapshot);
    writeFileSync(ksvPath, ksvBytes);
    atomicJson(replayPath, { ...snapshot, keys: finalKeys, physicsProfile: opts.profile, physicsPatch: mainSim.patch });

    atomicJson(opts.output, {
      version: 1,
      referenceHash: ref.hash,
      profile: opts.profile,
      profileDescription: PHYSICS_PROFILES[opts.profile].description,
      physicsPatch: mainSim.patch,
      dualAuto: opts.dualAuto,
      startOffset: opts.startOffset,
      endStation: opts.endStation,
      frozenPrefixLen,
      prefixFile: opts.prefixFile,
      gateTick: polished.best.gateHit.tick,
      keys: finalKeys,
      runs: toRuns(finalKeys),
      fidelity: finalFidelity,
      artifacts: {
        ksv: path.resolve(ksvPath),
        replay: path.resolve(replayPath),
      },
      searchMeta: {
        beamWidth: opts.beamWidth,
        stepTicks: opts.stepTicks,
        polishRounds: opts.polishRounds,
        totalBeamEvals: totalEvals,
        elapsedSec: +((performance.now() - tStart) / 1000).toFixed(2),
      },
    });
    console.log(`Saved report -> ${opts.output}`);
    console.log(`Saved KSV    -> ${ksvPath}`);
  } finally {
    await pool.close();
  }
}

await main();
