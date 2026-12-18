import { parentPort, workerData } from 'node:worker_threads';
import { createWr1636Session } from './wr1636-runtime.mjs';

const WRAP = a => Math.atan2(Math.sin(a), Math.cos(a));

export function stepSynced(sess, a, prevArmed, refLookup) {
  let [sm, dr, tap, bo, ex] = a;
  const v = sess.vehicle;
  const rt = v.runtime;
  let armed = prevArmed;
  const dualMode = v.dualBoosterMode();
  if (dualMode === 1 && rt.dualBoosterState !== 6) {
    if (!armed) {
      bo = 1;
      armed = true;
    }
  } else if (dualMode !== 1) {
    armed = false;
  }
  if (!tap && rt.driftLifecycleB50 > 0 && (rt.physicsState === 0 || (rt.physicsState === 2 && rt.driftLifecycleB44 <= 0.04))) {
    tap = 1;
  }
  const slots = v.timeAttackSpeedSlots().filter(x => x >= 0).length;
  if (bo && rt.physicsState !== 0 && rt.physicsState !== 2 && dualMode !== 1) bo = 0;
  if (!bo && slots > 0 && rt.physicsState === 0) {
    const m = refLookup(sess.courseProgress(), v.body.position.x, v.body.position.z);
    if (m.pt.st === 3 || m.pt.st === 10) bo = 1;
  }
  if (ex) {
    const exInfo = v.timeAttackTachometerExceed();
    if (!(exInfo.usable && !exInfo.active)) ex = 0;
  }
  const r = sess.stepStructuredAction({ steerMode: sm, driftHeld: dr, shortBoostTap: tap, boostPulse: bo, exPulse: ex });
  return { r, executed: [sm, dr, tap, bo, ex], armed };
}

if (parentPort && workerData) {
  const { vehicleId, fromVehicleId, alpha, refPts, refActions } = workerData;
  const homotopy = (alpha != null && alpha < 1 && fromVehicleId && fromVehicleId !== vehicleId)
    ? { fromVehicleId, alpha }
    : null;

  const session = await createWr1636Session({
    vehicleId,
    recordReplay: false,
    recordEdges: false,
    homotopy,
  });

  function refAtProg(prog, x, z) {
    let lo = 0;
    let hi = refPts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (refPts[mid].prog < prog) lo = mid + 1;
      else hi = mid;
    }
    let bestD2 = Infinity;
    let bestPt = refPts[lo];
    const wLo = Math.max(0, lo - 32);
    const wHi = Math.min(refPts.length - 1, lo + 32);
    for (let i = wLo; i <= wHi; i++) {
      const pt = refPts[i];
      if (Math.abs(pt.prog - prog) > 35) continue;
      const dx = pt.x - x;
      const dz = pt.z - z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestPt = pt;
      }
    }
    if (!Number.isFinite(bestD2)) {
      const dx = refPts[lo].x - x;
      const dz = refPts[lo].z - z;
      bestD2 = dx * dx + dz * dz;
      bestPt = refPts[lo];
    }
    return { dist: Math.sqrt(bestD2), pt: bestPt };
  }

  function nitroTotalOf(vehicle) {
    const rt = vehicle.runtime;
    const slots = vehicle.timeAttackSpeedSlots().filter(x => x >= 0).length;
    const maxG = Math.max(1, vehicle.tuning?.driftMaxGauge || 3740);
    const gFrac = Math.max(0, Math.min(1, (rt.driftGauge || 0) / maxG));
    const activeFrac = (rt.physicsState === 3 || rt.physicsState === 10)
      ? Math.max(0, Math.min(1, (rt.stateRemainingMs || 0) / 2900))
      : 0;
    return slots + gFrac + activeFrac;
  }

  function evalActionSlice(ckpt, initArmed, slice, startProg) {
    session.restoreCheckpoint(ckpt);
    const cr0 = ckpt.hardCrashes;
    const ar0 = ckpt.autoResets ?? 0;
    let armed = initArmed;
    let sumD = 0;
    let maxD = 0;
    let sumSlip = 0;
    let sumSpdDef = 0;
    let sumNitroDef = 0;
    let n = 0;
    const len = slice.length;

    for (let i = 0; i < len; i++) {
      const { r, armed: na } = stepSynced(session, slice[i], armed, refAtProg);
      armed = na;
      if (r.hardCrashes > cr0 || session.summary().autoResets > ar0) return null;
      if (r.finished) {
        return {
          finished: true,
          finishMs: r.elapsedMs,
          cost: -1e6 + r.elapsedMs,
          maxD,
          endDist: 0,
          prog: session.courseProgress(),
          dH: 0,
        };
      }
      if ((i & 7) === 7 || i === len - 1) {
        const b = session.vehicle.body;
        const p = session.courseProgress();
        const m = refAtProg(p, b.position.x, b.position.z);
        const spd = Math.hypot(b.linearVelocity.x, b.linearVelocity.z) * 3.6;
        const vF = b.linearVelocity.x * b.forward.x + b.linearVelocity.z * b.forward.z;
        const vL = b.linearVelocity.x * b.right.x + b.linearVelocity.z * b.right.z;
        const slip = spd > 5 ? Math.atan2(vL, vF) * 180 / Math.PI : 0;
        const nTot = nitroTotalOf(session.vehicle);
        sumD += m.dist;
        if (m.dist > maxD) maxD = m.dist;
        sumSlip += Math.abs(slip - m.pt.slipDeg);
        sumSpdDef += Math.max(0, m.pt.spd - spd);
        sumNitroDef += Math.max(0, m.pt.nTot - nTot);
        n++;
      }
    }

    const b = session.vehicle.body;
    const p = session.courseProgress();
    const m = refAtProg(p, b.position.x, b.position.z);
    const spd = Math.hypot(b.linearVelocity.x, b.linearVelocity.z) * 3.6;
    const vH = spd > 5 ? Math.atan2(b.linearVelocity.x, b.linearVelocity.z) : Math.atan2(b.forward.x, b.forward.z);
    const dH = Math.abs(WRAP(vH - m.pt.vHdg));
    const endNDef = Math.max(0, m.pt.nTot - nitroTotalOf(session.vehicle));
    const dp = p - startProg;

    const cost =
      (sumD / Math.max(1, n)) * 2.4 +
      maxD * 1.2 +
      m.dist * 2.8 +
      dH * 22.0 +
      (sumSlip / Math.max(1, n)) * 0.12 +
      (sumSpdDef / Math.max(1, n)) * 0.28 +
      Math.max(0, m.pt.spd - spd) * 0.18 +
      (sumNitroDef / Math.max(1, n)) * 6.0 +
      endNDef * 8.0 -
      dp * 0.14;

    return {
      finished: false,
      cost,
      maxD,
      endDist: m.dist,
      dH,
      prog: p,
      spd,
      endRefTick: m.pt.tick,
    };
  }

  function applyJob(baseSlice, job) {
    const out = baseSlice.slice();
    if (job.type === 'raw') return out;
    if (job.type === 'patch') {
      const end = Math.min(out.length, job.off + job.len);
      for (let k = job.off; k < end; k++) {
        const a = out[k];
        out[k] = [job.sm, job.dr, a[2], a[3], a[4]];
      }
      return out;
    }
    if (job.type === 'patch2') {
      const e1 = Math.min(out.length, job.off1 + job.len1);
      for (let k = job.off1; k < e1; k++) {
        const a = out[k];
        out[k] = [job.sm1, job.dr1, a[2], a[3], a[4]];
      }
      const e2 = Math.min(out.length, job.off2 + job.len2);
      for (let k = job.off2; k < e2; k++) {
        const a = out[k];
        out[k] = [job.sm2, job.dr2, a[2], a[3], a[4]];
      }
      return out;
    }
    return out;
  }

  parentPort.on('message', msg => {
    if (msg.type === 'evalBatch') {
      const { id, ckpt, initArmed, startProg, baseSlices, jobs } = msg;
      let best = null;
      let bestJob = null;
      let bestCost = Infinity;
      for (let j = 0; j < jobs.length; j++) {
        const job = jobs[j];
        const slice = applyJob(baseSlices[job.baseIdx], job);
        const res = evalActionSlice(ckpt, initArmed, slice, startProg);
        if (res && res.cost < bestCost) {
          bestCost = res.cost;
          best = res;
          bestJob = job;
        }
      }
      parentPort.postMessage({ id, best, bestJob });
    } else if (msg.type === 'expandBeam') {
      const { id, items, stepTicks } = msg;
      const out = [];
      for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx];
        const { parentIdx, ckpt, armed: armed0, refTick0 } = item;
        const cr0 = ckpt.hardCrashes;
        const ar0 = ckpt.autoResets ?? 0;

        const cands = [{ kind: 'ref', sm: -1, dr: -1, bo: -1 }];
        for (const [sm, dr] of [[0,0],[1,0],[2,0],[3,0],[4,0],[1,1],[2,1],[3,1],[4,1]]) {
          cands.push({ kind: 'const', sm, dr, bo: -1 });
        }
        cands.push({ kind: 'boost', sm: 0, dr: 0, bo: 1 });
        cands.push({ kind: 'boost', sm: 1, dr: 0, bo: 1 });
        cands.push({ kind: 'boost', sm: 2, dr: 0, bo: 1 });

        for (const c of cands) {
          session.restoreCheckpoint(ckpt);
          let armed = armed0;
          let ok = true;
          let finished = false;
          let finishMs = null;
          const execActs = [];
          for (let k = 0; k < stepTicks; k++) {
            const refA = refActions[Math.min(refActions.length - 1, refTick0 + k)] || [0, 0, 0, 0, 0];
            const act = c.kind === 'ref'
              ? refA
              : [c.sm, c.dr, refA[2], c.bo >= 0 && k === 0 ? c.bo : refA[3], refA[4]];
            const { r, executed, armed: na } = stepSynced(session, act, armed, refAtProg);
            armed = na;
            execActs.push(executed);
            if (r.hardCrashes > cr0 || session.summary().autoResets > ar0) {
              ok = false;
              break;
            }
            if (r.finished) {
              finished = true;
              finishMs = r.elapsedMs;
              break;
            }
          }
          if (!ok) continue;
          const b = session.vehicle.body;
          const p = session.courseProgress();
          const m = refAtProg(p, b.position.x, b.position.z);
          const spd = Math.hypot(b.linearVelocity.x, b.linearVelocity.z) * 3.6;
          const vH = spd > 5 ? Math.atan2(b.linearVelocity.x, b.linearVelocity.z) : Math.atan2(b.forward.x, b.forward.z);
          const dH = Math.abs(WRAP(vH - m.pt.vHdg));
          const nTot = nitroTotalOf(session.vehicle);
          const score = finished
            ? (1e7 - finishMs)
            : (
                p * 1.4 -
                m.dist * 4.5 -
                dH * 28.0 -
                Math.max(0, m.pt.spd - spd) * 0.25 -
                Math.max(0, m.pt.nTot - nTot) * 10.0 +
                spd * 0.06
              );
          out.push({
            parentIdx,
            execActs,
            armed,
            ckpt: session.captureCheckpoint(),
            prog: p,
            dist: m.dist,
            dH,
            spd,
            refTick: m.pt.tick,
            score,
            finished,
            finishMs,
          });
        }
      }
      parentPort.postMessage({ id, out });
    }
  });
}
