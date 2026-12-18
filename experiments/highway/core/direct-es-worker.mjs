import { parentPort, workerData } from 'node:worker_threads';
import { createWr1636Session, WR1636_VEHICLE_ID } from './wr1636-runtime.mjs';

const VEHICLE_ID = workerData?.vehicleId ?? WR1636_VEHICLE_ID;

let session = null;
async function ensureSession() {
  if (!session) {
    session = await createWr1636Session({ vehicleId: VEHICLE_ID, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false });
  }
  return session;
}

function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function cloneSlice(ticks) {
  return ticks.map(ev => ev.map(x => ({ action: x.action, down: x.down })));
}

function findActive(suffix) {
  const out = [];
  for (let i = 1; i < suffix.length - 2; i++) {
    if (suffix[i].length) out.push(i);
  }
  return out;
}

/**
 * Corner-focused correlated 8ms edge mutation with optional time-warp and charger-farming.
 */
function mutateSuffix(baseSuffix, activeIdxs, sl2Spots, rng, intensity = 1, focusRange = null) {
  const out = cloneSlice(baseSuffix);
  const len = out.length;
  if (len < 12) return null;

  const subPool = focusRange
    ? activeIdxs.filter(t => t >= focusRange[0] && t <= focusRange[1])
    : activeIdxs;
  const srcPool = subPool.length ? subPool : activeIdxs;
  if (!srcPool.length) return null;

  // Pick a tight corner focus window (60..220 ticks) so correlated shifts act on the SAME corner!
  const anchor = srcPool[Math.floor(rng() * srcPool.length)];
  const halfW = rng() < 0.78 ? (30 + Math.floor(rng() * 110)) : (180 + Math.floor(rng() * 350));
  const focusLo = Math.max(1, anchor - halfW);
  const focusHi = Math.min(len - 3, anchor + halfW);

  const localActive = srcPool.filter(t => t >= focusLo && t <= focusHi);
  const pool = localActive.length ? localActive : srcPool;

  // 1..4 correlated ops (mostly 1..3 so high survival rate!)
  const rOps = rng();
  const nOps = rOps < 0.30 ? 1 : rOps < 0.65 ? 2 : rOps < 0.88 ? 3 : Math.min(6, 3 + intensity);
  const opsDesc = [];

  for (let op = 0; op < nOps; op++) {
    const roll = rng();

    if (roll < 0.45) {
      // Op 1: Shift a single edge (or full pulse pair) by ±1..5 ticks!
      const t = pool[Math.floor(rng() * pool.length)];
      const evList = out[t];
      if (!evList || !evList.length) continue;
      const eIdx = Math.floor(rng() * evList.length);
      const ev = evList[eIdx];
      const maxD = rng() < 0.68 ? 2 : rng() < 0.90 ? 4 : 8;
      let d = Math.floor(rng() * (2 * maxD + 1)) - maxD;
      if (d === 0) d = rng() < 0.5 ? -1 : 1;
      const nt = t + d;
      if (nt < 1 || nt >= len - 1) continue;

      const isPulse = (ev.action === 2 || ev.action === 5 || ev.action === 8)
        && evList.some(x => x.action === ev.action && x.down !== ev.down);
      if (isPulse) {
        const moved = evList.filter(x => x.action === ev.action);
        out[t] = evList.filter(x => x.action !== ev.action);
        out[nt] = out[nt].concat(moved);
      } else {
        out[t] = evList.filter((_, idx) => idx !== eIdx);
        out[nt] = out[nt].concat([ev]);
      }
      opsDesc.push(`sh(${t}${d > 0 ? '+' : ''}${d},a${ev.action})`);
    } else if (roll < 0.72) {
      // Op 2: Paired shift (down + matching up moved together OR duration +/-1..3 ticks!)
      const t1 = pool[Math.floor(rng() * pool.length)];
      const downs = (out[t1] || []).filter(e => (e.action === 0 || e.action === 1 || e.action === 4) && e.down);
      if (!downs.length) continue;
      const ev1 = downs[Math.floor(rng() * downs.length)];
      let t2 = -1;
      for (let k = t1 + 1; k < Math.min(len - 1, t1 + 120); k++) {
        if (out[k].some(x => x.action === ev1.action && !x.down)) { t2 = k; break; }
      }
      if (t2 < 0) continue;
      const d1 = Math.floor(rng() * 5) - 2;
      const d2 = rng() < 0.55 ? d1 : (Math.floor(rng() * 5) - 2);
      if (d1 === 0 && d2 === 0) continue;
      const nt1 = t1 + d1, nt2 = t2 + d2;
      if (nt1 < 1 || nt2 >= len - 1 || nt1 >= nt2) continue;
      const i1 = out[t1].findIndex(x => x.action === ev1.action && x.down);
      if (i1 >= 0) out[t1].splice(i1, 1);
      const i2 = out[t2].findIndex(x => x.action === ev1.action && !x.down);
      if (i2 >= 0) out[t2].splice(i2, 1);
      out[nt1].push({ action: ev1.action, down: true });
      out[nt2].push({ action: ev1.action, down: false });
      opsDesc.push(`pr(${t1}/${t2},${d1}/${d2})`);
    } else if (roll < 0.84) {
      // Op 3: Corner block shift (±1..2 ticks keeping relative 8ms osd pattern intact!)
      const tA = pool[Math.floor(rng() * pool.length)];
      const span = 8 + Math.floor(rng() * 56);
      const tB = Math.min(len - 5, tA + span);
      const d = rng() < 0.5 ? (rng() < 0.75 ? -1 : -2) : (rng() < 0.75 ? 1 : 2);
      if (tA + d < 1 || tB + d >= len - 1) continue;
      const sliceCopy = out.slice(tA, tB + 1);
      for (let k = tA; k <= tB; k++) out[k] = [];
      for (let k = tA; k <= tB; k++) {
        out[k + d] = out[k + d].concat(sliceCopy[k - tA]);
      }
      opsDesc.push(`blk(${tA}..${tB},${d > 0 ? '+' : ''}${d})`);
    } else if (roll < 0.93) {
      // Op 4: Time-warp right after the mutated corner (shifts ALL remaining corners together!)
      const warpT = Math.min(len - 6, focusHi + 1 + Math.floor(rng() * Math.max(1, Math.min(120, len - focusHi - 6))));
      if (warpT < 2 || warpT >= len - 4) continue;
      if (rng() < 0.65) {
        if (warpT + 2 >= len) continue;
        if (out[warpT + 1].length) out[warpT] = out[warpT].concat(out[warpT + 1]);
        out.splice(warpT + 1, 1);
        out.push([]);
        opsDesc.push(`w(-1@${warpT})`);
      } else {
        out.splice(warpT, 0, []);
        opsDesc.push(`w(+1@${warpT})`);
      }
    } else {
      // Op 5: 1..3 tick micro-steer / drift tap (osd ridge tuning) or W-tap / Boost / EX shift
      const t = Math.max(2, Math.min(len - 6, focusLo + Math.floor(rng() * Math.max(1, focusHi - focusLo))));
      const kind = rng();
      if (kind < 0.45) {
        const dur = 1 + Math.floor(rng() * 3);
        const act = rng() < 0.4 ? 4 : (rng() < 0.5 ? 0 : 1);
        out[t].push({ action: act, down: true });
        out[Math.min(len - 2, t + dur)].push({ action: act, down: false });
        opsDesc.push(`tap(${t}+${dur},a${act})`);
      } else if (kind < 0.80) {
        // Delete a redundant duplicate edge (cleans noise in WR00!)
        const tDel = pool[Math.floor(rng() * pool.length)];
        if (out[tDel].length >= 2) {
          const eIdx = Math.floor(rng() * out[tDel].length);
          const ev = out[tDel][eIdx];
          if (ev.action === 0 || ev.action === 1 || ev.action === 4) {
            out[tDel].splice(eIdx, 1);
            opsDesc.push(`del(${tDel},a${ev.action})`);
          }
        }
      } else if (sl2Spots.length) {
        const sp = sl2Spots[Math.floor(rng() * sl2Spots.length)];
        if (sp.t >= 2 && sp.t + sp.delay + 2 < len) {
          const wTap = out[sp.t].filter(e => e.action === 2);
          out[sp.t] = out[sp.t].filter(e => e.action !== 2);
          out[sp.t + sp.delay].push({ action: 5, down: true }, { action: 5, down: false });
          if (wTap.length) out[sp.t + sp.delay + 1] = wTap.concat(out[sp.t + sp.delay + 1]);
          else out[sp.t + sp.delay + 1].push({ action: 2, down: false }, { action: 2, down: true });
          opsDesc.push(`farm(${sp.t})`);
        }
      }
    }
  }

  return { suffix: out, desc: opsDesc.join(','), focusHi };
}

if (parentPort) {
  let elites = []; // [{ suffix, activeIdxs, exactFinishMs }]
  let sl2Spots = [];
  let startCkpt = null;
  let refProgs = null;
  let refExs = null;

  parentPort.on('message', async msg => {
    try {
      const s = await ensureSession();

      if (msg.type === 'setPopulation') {
        startCkpt = msg.startCkpt;
        sl2Spots = msg.sl2Spots || [];
        refProgs = msg.refProgs || null;
        refExs = msg.refExs || null;
        elites = msg.elites.map(e => ({
          suffix: e.suffix,
          exactFinishMs: e.exactFinishMs,
          activeIdxs: findActive(e.suffix),
        }));
        parentPort.postMessage({ reqId: msg.reqId, ok: true });
        return;
      }

      if (msg.type === 'runBatch') {
        const { reqId, count, seed, bestFinishMs, bestExactMs, intensity, focusRange, acceptMarginMs = 1.2 } = msg;
        const rng = makeRng(seed);
        const trackLen2 = s.track.length * 2;
        const cr0 = startCkpt.hardCrashes;
        const ar0 = startCkpt.autoResets ?? 0;

        const kept = [];
        let crashes = 0;
        let pruned = 0;
        let finishedCount = 0;

        for (let i = 0; i < count; i++) {
          let mut = null;
          // 18% 2-point crossover between two elites (combines improvements from different corners!)
          if (elites.length >= 2 && rng() < 0.18) {
            const pA = elites[rng() < 0.6 ? 0 : Math.floor(rng() * elites.length)];
            const pB = elites[Math.floor(rng() * elites.length)];
            if (pA !== pB && pA.suffix.length > 60 && pB.suffix.length > 60) {
              const minL = Math.min(pA.suffix.length, pB.suffix.length);
              const cut = 20 + Math.floor(rng() * (minL - 40));
              const child = cloneSlice(pA.suffix.slice(0, cut)).concat(cloneSlice(pB.suffix.slice(cut)));
              mut = { suffix: child, desc: `xover(@${cut})`, focusHi: cut };
            }
          }
          if (!mut) {
            const parentIdx = (elites.length === 1 || rng() < 0.50) ? 0 : Math.floor(rng() * elites.length);
            const par = elites[parentIdx];
            mut = mutateSuffix(par.suffix, par.activeIdxs, sl2Spots, rng, intensity, focusRange);
          }
          if (!mut) continue;

          const suf = mut.suffix;
          s.restoreCheckpoint(startCkpt);
          let ok = true;
          let finished = false;
          let finishMs = Infinity;
          let exactFinishMs = Infinity;
          let prevP = s.courseProgress();
          let usedTicks = 0;
          const pruneAfter = mut.focusHi + 320;

          for (let k = 0; k < suf.length + 24; k++) {
            const ev = k < suf.length ? suf[k] : [];
            const r = s.stepEdges(ev);
            usedTicks = k + 1;
            if (r.hardCrashes > cr0 || s.summary().autoResets > ar0) {
              ok = false;
              crashes++;
              break;
            }
            const p = s.courseProgress();
            if (r.finished) {
              finished = true;
              finishMs = r.elapsedMs;
              exactFinishMs = r.elapsedMs - ((p - trackLen2) / Math.max(0.01, p - prevP)) * 8;
              break;
            }
            // Fast progress-envelope pruning: abort hopelessly slow rollouts early (3-5x speedup!)
            if (refProgs && k > pruneAfter && (k & 63) === 0 && k < refProgs.length) {
              if (p < refProgs[k] - 2.4) {
                const exR = s.vehicle.timeAttackTachometerGauges().instantRatio;
                if (!refExs || exR < refExs[k] + 0.05) {
                  ok = false;
                  pruned++;
                  break;
                }
              }
            }
            prevP = p;
            if (r.elapsedMs > bestFinishMs + 16) {
              ok = false;
              pruned++;
              break;
            }
          }

          if (ok && finished) {
            finishedCount++;
            // Allow near-best elites (up to +acceptMarginMs, even +1 discrete tick!) into population μ!
            if (exactFinishMs < bestExactMs + acceptMarginMs) {
              const trimmed = suf.slice(0, usedTicks);
              while (trimmed.length < usedTicks) trimmed.push([]);
              kept.push({
                finishMs,
                exactFinishMs,
                suffix: trimmed,
                desc: mut.desc,
                focusHi: mut.focusHi,
                grz: s.summary().chargerGrazes,
              });
            }
          }
        }

        kept.sort((a, b) => a.exactFinishMs - b.exactFinishMs);
        parentPort.postMessage({ reqId, top: kept.slice(0, 4), crashes, pruned, finishedCount });
        return;
      }
    } catch (err) {
      parentPort.postMessage({ reqId: msg.reqId, error: err.stack || err.message });
    }
  });
}
