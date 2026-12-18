import { parentPort, workerData } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { createWr1636Session, WR1636_VEHICLE_ID } from './wr1636-runtime.mjs';

const VEHICLE_ID = workerData?.vehicleId ?? WR1636_VEHICLE_ID;
const WRAP = a => Math.atan2(Math.sin(a), Math.cos(a));
let session = null;
let cachedRefPts = null;

async function ensureSession() {
  if (!session) {
    session = await createWr1636Session({ vehicleId: VEHICLE_ID, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false });
  }
  return session;
}

function refNear(prog, x, z, hint) {
  const pts = cachedRefPts;
  const lo = Math.max(0, hint - 36);
  const hi = Math.min(pts.length - 1, hint + 48);
  let best = Math.min(pts.length - 1, Math.max(0, hint));
  let bestSc = Infinity;
  for (let i = lo; i <= hi; i++) {
    const pt = pts[i];
    const sc = Math.hypot(pt.x - x, pt.z - z) + Math.abs(pt.prog - prog) * 0.35;
    if (sc < bestSc) {
      bestSc = sc;
      best = i;
    }
  }
  const pt = pts[best];
  return { pt, dist: Math.hypot(pt.x - x, pt.z - z) };
}

/**
 * Evaluate exact edge-level mutations from a base checkpoint over a local horizon
 * (or all the way to finish if fullRace = true).
 */
async function evaluateJobs(msg) {
  const s = await ensureSession();
  const { checkpoints, baseTicks, jobs, fullRace = false } = msg;
  const out = [];
  const trackLen2 = s.track.length * 2;

  for (const job of jobs) {
    const ck = checkpoints[job.ckptIdx];
    s.restoreCheckpoint(ck);
    const startHard = ck.hardCrashes;
    const startAutoResets = ck.autoResets ?? 0;
    const patchMap = new Map(job.patches);
    const maxTick = fullRace ? baseTicks.length + 16 : Math.min(baseTicks.length, job.endTick);

    let aborted = false;
    let finishMs = Infinity;
    let exactFinishMs = Infinity;
    let reachMs = Infinity;
    let exactReachMs = Infinity;
    let reachSpeed = 0;
    let reachEx = 0;
    let reachSlots = 0;
    let reachGauge = 0;
    let reachState = 0;
    let endProg = s.courseProgress();
    let prevProg = endProg;

    for (let t = job.startTick; t < maxTick; t++) {
      const ev = patchMap.has(t) ? patchMap.get(t) : (t < baseTicks.length ? baseTicks[t] : []);
      const r = s.stepEdges(ev);
      if (r.hardCrashes > startHard || s.summary().autoResets > startAutoResets) {
        aborted = true;
        break;
      }
      const p = r.distance;
      const stepM = Math.max(0.01, p - prevProg);
      if (!fullRace && job.targetProg && reachMs === Infinity && p >= job.targetProg) {
        const v = s.vehicle;
        reachMs = r.elapsedMs;
        exactReachMs = r.elapsedMs - ((p - job.targetProg) / stepM) * 8;
        reachSpeed = r.speedKmh;
        reachEx = v.timeAttackTachometerGauges().instantRatio;
        reachSlots = v.timeAttackSpeedSlots().filter(x => x >= 0).length;
        reachGauge = v.mainGaugeRatio();
        reachState = v.runtime.physicsState;
        endProg = p;
        break;
      }
      if (r.finished) {
        finishMs = r.elapsedMs;
        exactFinishMs = r.elapsedMs - ((p - trackLen2) / stepM) * 8;
        endProg = p;
        break;
      }
      prevProg = p;
      endProg = p;
    }

    const sum = s.summary();
    const v = s.vehicle;
    out.push({
      id: job.id,
      aborted,
      completed: sum.completed,
      finishMs: sum.completed ? sum.finishMs : Infinity,
      exactFinishMs: sum.completed ? exactFinishMs : Infinity,
      reachMs,
      exactReachMs,
      reachSpeed: reachMs < Infinity ? reachSpeed : Math.hypot(v.body.linearVelocity.x, v.body.linearVelocity.z) * 3.6,
      reachEx: reachMs < Infinity ? reachEx : v.timeAttackTachometerGauges().instantRatio,
      reachSlots: reachMs < Infinity ? reachSlots : v.timeAttackSpeedSlots().filter(x => x >= 0).length,
      reachGauge: reachMs < Infinity ? reachGauge : v.mainGaugeRatio(),
      reachState: reachMs < Infinity ? reachState : v.runtime.physicsState,
      endProg,
      hardCrashes: sum.hardCrashes,
      grazes: sum.chargerGrazes,
      autoResets: sum.autoResets,
    });
  }
  return out;
}

/**
 * Edge-Shift Feedback Stabilizer: carries a promising local mutation all the way
 * to the finish line by damping lateral/heading drift via ±1..4 tick shifts of
 * WR00's OWN 8ms edges + ±1..3 tick time-warps (preserving 100% of 8ms osd taps!).
 */
async function evaluateStabilizedJobs(msg) {
  const s = await ensureSession();
  const { checkpoints, baseTicks, jobs, bestFinishMs, bestExactMs, maxJobMs = 20000 } = msg;
  const trackLen2 = s.track.length * 2;
  const STRIDE = 64;
  const HORIZON = 128;
  const out = [];

  for (const job of jobs) {
    const tJob0 = performance.now();
    const ck0 = checkpoints[job.ckptIdx];
    const startTick = job.startTick;
    const cr0 = ck0.hardCrashes;
    const ar0 = ck0.autoResets ?? 0;

    // Build mutated suffix starting at startTick
    let suffix = baseTicks.slice(startTick).map(ev => ev.map(x => ({ action: x.action, down: x.down })));
    for (const [t, ev] of job.patches) {
      const idx = t - startTick;
      if (idx >= 0 && idx < suffix.length) {
        suffix[idx] = ev.map(x => ({ action: x.action, down: x.down }));
      }
    }

    // Fast-forward cleanly past the mutated region before turning on feedback stabilizer
    const maxPatchRel = job.patches.reduce((m, [t]) => Math.max(m, t - startTick), 0);
    const stabStartRel = Math.min(suffix.length - 1, maxPatchRel + 8);
    s.restoreCheckpoint(ck0);
    let aborted = false;
    let finished = false;
    let finishMs = Infinity;
    let exactFinishMs = Infinity;
    let prevP = s.courseProgress();
    let curRel = 0;

    while (curRel < stabStartRel) {
      const r = s.stepEdges(suffix[curRel]);
      if (r.hardCrashes > cr0 || s.summary().autoResets > ar0) { aborted = true; break; }
      const p = s.courseProgress();
      if (r.finished) {
        finished = true;
        finishMs = r.elapsedMs;
        exactFinishMs = r.elapsedMs - ((p - trackLen2) / Math.max(0.01, p - prevP)) * 8;
        curRel++;
        break;
      }
      prevP = p;
      curRel++;
    }

    if (aborted) continue;
    if (finished) {
      if (finishMs <= bestFinishMs && exactFinishMs < bestExactMs - 0.02) {
        out.push({ id: job.id, completed: true, finishMs, exactFinishMs, stabs: 0, patchedSuffix: suffix.slice(0, curRel) });
      }
      continue;
    }

    let curCkpt = s.captureCheckpoint();
    const history = []; // [{ rel, ckpt, suffixSnap }]
    let totalStabs = 0;
    let backtracks = 0;

    function evalWindow(candSuf, ckpt, rel0, len) {
      s.restoreCheckpoint(ckpt);
      let sumD = 0, maxD = 0, sumH = 0, n = 0;
      let pp = s.courseProgress();
      for (let k = 0; k < len; k++) {
        const idx = rel0 + k;
        const ev = idx < candSuf.length ? candSuf[idx] : [];
        const r = s.stepEdges(ev);
        if (r.hardCrashes > cr0 || s.summary().autoResets > ar0) return null;
        const p = s.courseProgress();
        if (r.finished) {
          const exMs = r.elapsedMs - ((p - trackLen2) / Math.max(0.01, p - pp)) * 8;
          return { finished: true, finishMs: r.elapsedMs, exactFinishMs: exMs, cost: -1e7 + exMs * 100 };
        }
        pp = p;
        if ((k & 7) === 7 || k === len - 1) {
          const b = s.vehicle.body;
          const m = refNear(p, b.position.x, b.position.z, startTick + idx);
          const spd = Math.hypot(b.linearVelocity.x, b.linearVelocity.z) * 3.6;
          const vH = spd > 5 ? Math.atan2(b.linearVelocity.x, b.linearVelocity.z) : Math.atan2(b.forward.x, b.forward.z);
          const dH = Math.abs(WRAP(vH - m.pt.vHdg));
          sumD += m.dist;
          if (m.dist > maxD) maxD = m.dist;
          sumH += dH;
          n++;
        }
      }
      const b = s.vehicle.body;
      const p = s.courseProgress();
      const m = refNear(p, b.position.x, b.position.z, startTick + rel0 + len - 1);
      const spd = Math.hypot(b.linearVelocity.x, b.linearVelocity.z) * 3.6;
      const vH = spd > 5 ? Math.atan2(b.linearVelocity.x, b.linearVelocity.z) : Math.atan2(b.forward.x, b.forward.z);
      const dH = Math.abs(WRAP(vH - m.pt.vHdg));
      const dp = p - m.pt.prog;
      const cost = (sumD / Math.max(1, n)) * 2.5 + maxD * 1.5 + m.dist * 4.5 + dH * 40.0 + (sumH / Math.max(1, n)) * 20.0 - dp * 0.45;
      return { finished: false, cost, maxD, endDist: m.dist, endDH: dH, prog: p };
    }

    function stabilizeOne(curSuf, ckpt, rel0, horizon, deep = false) {
      let best = evalWindow(curSuf, ckpt, rel0, horizon);
      let bestSuf = curSuf;
      let bestCost = best ? best.cost : Infinity;

      if (!deep && best && (best.finished || (best.maxD <= 0.45 && best.endDist <= 0.35 && best.endDH <= 0.04))) {
        return { best, bestSuf, changed: false };
      }

      // 1. Time-warp ±1..3 ticks (shifts all downstream corners together!)
      for (const dw of [-3, -2, -1, 1, 2, 3]) {
        const cand = curSuf.slice();
        if (dw < 0) {
          const del = -dw;
          if (rel0 + 1 + del >= cand.length) continue;
          let merged = cand[rel0].slice();
          for (let k = 0; k < del; k++) merged = merged.concat(cand[rel0 + 1 + k]);
          cand[rel0] = merged;
          cand.splice(rel0 + 1, del);
        } else {
          for (let k = 0; k < dw; k++) cand.splice(rel0 + 1, 0, []);
        }
        const res = evalWindow(cand, ckpt, rel0, horizon);
        if (res && res.cost < bestCost) { bestCost = res.cost; best = res; bestSuf = cand; }
      }

      // 2. Shift WR00's own 8ms steer/drift edges by ±1..4 ticks (lean single pass!)
      const baseNow = bestSuf;
      const scanEnd = Math.min(baseNow.length - 4, rel0 + (deep ? STRIDE + 24 : STRIDE));
      for (let t = rel0; t < scanEnd; t++) {
        const evList = baseNow[t];
        if (!evList || !evList.length) continue;
        for (let ei = 0; ei < evList.length; ei++) {
          const ev = evList[ei];
          if (ev.action !== 0 && ev.action !== 1 && ev.action !== 4) continue;
          for (const d of (deep ? [-4, -2, -1, 1, 2, 4] : [-2, -1, 1, 2])) {
            const nt = t + d;
            if (nt < rel0 || nt >= baseNow.length - 1) continue;
            const cand = baseNow.slice();
            cand[t] = evList.filter((_, idx) => idx !== ei);
            cand[nt] = cand[nt].concat([ev]);
            const res = evalWindow(cand, ckpt, rel0, horizon);
            if (res && res.cost < bestCost) { bestCost = res.cost; best = res; bestSuf = cand; }
          }
        }
      }

      // 3. Tiny micro-steer nudge if still > 0.14m off or crashed
      if (!best || best.endDist > 0.14) {
        const baseNow2 = bestSuf;
        for (const off of (deep ? [0, 8, 16, 24] : [0, 8, 16])) {
          for (const act of [0, 1]) {
            for (const dur of [1, 2, 4]) {
              const tA = rel0 + off, tB = tA + dur;
              if (tB >= baseNow2.length - 1) continue;
              const cand = baseNow2.slice();
              cand[tA] = cand[tA].concat([{ action: act, down: true }]);
              cand[tB] = cand[tB].concat([{ action: act, down: false }]);
              const res = evalWindow(cand, ckpt, rel0, horizon);
              if (res && res.cost < bestCost) { bestCost = res.cost; best = res; bestSuf = cand; }
            }
          }
        }
      }

      return { best, bestSuf, changed: bestSuf !== curSuf };
    }

    let failReason = 'unknown';
    while (curRel < suffix.length + 32) {
      if (performance.now() - tJob0 > maxJobMs) { aborted = true; failReason = 'timeout'; break; }
      if (curCkpt.elapsedMs > bestFinishMs + 8) { aborted = true; failReason = 'slow'; break; }
      if (totalStabs > 55) { aborted = true; failReason = 'max_stabs'; break; }

      history.push({ rel: curRel, ckpt: curCkpt, suf: suffix.slice() });
      if (history.length > 5) history.shift();

      let { best, bestSuf, changed } = stabilizeOne(suffix, curCkpt, curRel, HORIZON, false);
      if (!best) {
        ({ best, bestSuf, changed } = stabilizeOne(suffix, curCkpt, curRel, HORIZON, true));
      }
      if (!best && backtracks < 3 && history.length >= 2) {
        backtracks++;
        const pop = Math.min(history.length - 1, 2);
        const snap = history[history.length - 1 - pop];
        history.length = history.length - pop;
        const deepRes = stabilizeOne(snap.suf, snap.ckpt, snap.rel, HORIZON + pop * STRIDE, true);
        if (deepRes.best) {
          suffix = deepRes.bestSuf;
          curCkpt = snap.ckpt;
          curRel = snap.rel;
          best = deepRes.best;
          bestSuf = suffix;
          changed = true;
        }
      }
      if (!best) { aborted = true; failReason = 'lost'; break; }
      if (changed) { suffix = bestSuf; totalStabs++; }

      // Commit STRIDE ticks
      s.restoreCheckpoint(curCkpt);
      let pp = s.courseProgress();
      for (let k = 0; k < STRIDE; k++) {
        const idx = curRel + k;
        const ev = idx < suffix.length ? suffix[idx] : [];
        const r = s.stepEdges(ev);
        if (r.hardCrashes > cr0 || s.summary().autoResets > ar0) { aborted = true; failReason = 'commit_crash'; break; }
        const p = s.courseProgress();
        if (r.finished) {
          finished = true;
          finishMs = r.elapsedMs;
          exactFinishMs = r.elapsedMs - ((p - trackLen2) / Math.max(0.01, p - pp)) * 8;
          curRel = idx + 1;
          break;
        }
        pp = p;
      }
      if (aborted || finished) break;
      curCkpt = s.captureCheckpoint();
      curRel += STRIDE;
    }

    if (!aborted && finished && finishMs <= bestFinishMs && exactFinishMs < bestExactMs - 0.02) {
      out.push({
        id: job.id,
        completed: true,
        win: true,
        finishMs,
        exactFinishMs,
        stabs: totalStabs,
        backtracks,
        patchedSuffix: suffix.slice(0, curRel),
      });
    } else {
      out.push({
        id: job.id,
        completed: !aborted && finished,
        win: false,
        finishMs,
        exactFinishMs,
        failReason: (!aborted && finished) ? 'slower' : failReason,
        prog: Math.round(s.courseProgress()),
        stabs: totalStabs,
      });
    }
  }
  return out;
}

parentPort.on('message', async (msg) => {
  try {
    if (msg.type === 'setRefPts') {
      cachedRefPts = msg.refPts;
      parentPort.postMessage({ type: 'result', reqId: msg.reqId, results: [] });
    } else if (msg.type === 'eval') {
      const results = await evaluateJobs(msg);
      parentPort.postMessage({ type: 'result', reqId: msg.reqId, results });
    } else if (msg.type === 'evalStabilized') {
      const results = await evaluateStabilizedJobs(msg);
      parentPort.postMessage({ type: 'result', reqId: msg.reqId, results });
    }
  } catch (err) {
    parentPort.postMessage({ type: 'error', reqId: msg.reqId, message: err?.stack || String(err) });
  }
});
