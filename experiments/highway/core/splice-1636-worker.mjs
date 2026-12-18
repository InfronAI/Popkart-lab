import { parentPort, workerData } from 'node:worker_threads';
import { createWr1636Session, WR1636_VEHICLE_ID } from './wr1636-runtime.mjs';
import { DrivingAction } from '../../../KartSim/client/src/input/driving-input.ts';

const VEHICLE_ID = workerData?.vehicleId ?? WR1636_VEHICLE_ID;
const WRAP = a => Math.atan2(Math.sin(a), Math.cos(a));

let session = null;
async function ensureSession() {
  if (!session) {
    session = await createWr1636Session({ vehicleId: VEHICLE_ID, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false });
  }
  return session;
}

export function reconcileEdgesToTargetAcc(curAcc, targetAcc) {
  const edges = [];
  if (curAcc.forwardSource === 0 && targetAcc.forwardSource > 0) {
    edges.push({ action: DrivingAction.Forward, down: true });
  } else if (curAcc.forwardSource > 0 && targetAcc.forwardSource === 0) {
    edges.push({ action: DrivingAction.Forward, down: false });
  }
  const curL = curAcc.leftHeld, curR = curAcc.rightHeld, curRs = curAcc.rawSteer;
  const tgtL = targetAcc.leftHeld, tgtR = targetAcc.rightHeld, tgtRs = targetAcc.rawSteer;
  if (curL !== tgtL || curR !== tgtR || curRs !== tgtRs) {
    if (curL && !tgtL) edges.push({ action: DrivingAction.SteerLeft, down: false });
    if (curR && !tgtR) edges.push({ action: DrivingAction.SteerRight, down: false });
    if (tgtL && tgtR) {
      if (tgtRs >= 0) {
        if (!curR) edges.push({ action: DrivingAction.SteerRight, down: true });
        if (!curL || curRs <= 0 || !curR) edges.push({ action: DrivingAction.SteerLeft, down: true });
      } else {
        if (!curL) edges.push({ action: DrivingAction.SteerLeft, down: true });
        if (!curR || curRs >= 0 || !curL) edges.push({ action: DrivingAction.SteerRight, down: true });
      }
    } else if (tgtL && !curL) {
      edges.push({ action: DrivingAction.SteerLeft, down: true });
    } else if (tgtR && !curR) {
      edges.push({ action: DrivingAction.SteerRight, down: true });
    }
  }
  if (curAcc.rawDriftHeld !== targetAcc.rawDriftHeld) {
    edges.push({ action: DrivingAction.Drift, down: !!targetAcc.rawDriftHeld });
  }
  return edges;
}

function activeNitroFracOf(v) {
  const rt = v.runtime;
  const st = rt.physicsState;
  return (st === 3 || st === 10) ? Math.min(1.0, (rt.stateRemainingMs || 0) / 2900) : 0;
}

function resourceOf(v) {
  const sl = v.timeAttackSpeedSlots().filter(x => x >= 0).length;
  const g = v.mainGaugeRatio();
  const act = activeNitroFracOf(v);
  const exR = v.timeAttackTachometerGauges().instantRatio;
  return { sl, g, act, nTot: sl + g * 0.8 + act, exR };
}

function stateSnapshot(s) {
  const v = s.vehicle, b = v.body, rt = v.runtime;
  const vx = b.linearVelocity.x, vz = b.linearVelocity.z;
  const spd = Math.hypot(vx, vz) * 3.6;
  const vF = vx * b.forward.x + vz * b.forward.z;
  const vL = vx * b.right.x + vz * b.right.z;
  const slipDeg = spd > 5 ? Math.atan2(vL, vF) * 180 / Math.PI : 0;
  const vHdg = spd > 5 ? Math.atan2(vx, vz) : Math.atan2(b.forward.x, b.forward.z);
  const res = resourceOf(v);
  return {
    prog: s.courseProgress(),
    x: b.position.x,
    z: b.position.z,
    spd,
    slipDeg,
    vHdg,
    st: rt.physicsState,
    ...res,
    exAct: rt.instantAccelerationActive ? 1 : 0,
    grz: s.summary().chargerGrazes,
  };
}

function applyEdgePatches(baseSlice, startTick, patches) {
  const out = baseSlice.map(ev => ev.map(x => ({ action: x.action, down: x.down })));
  for (const [t, ev] of patches) {
    const idx = t - startTick;
    if (idx >= 0 && idx < out.length) {
      out[idx] = ev.map(x => ({ action: x.action, down: x.down }));
    }
  }
  return out;
}

if (parentPort) {
  let cachedBaseTicks = null;
  let cachedRefStates = null;
  let cachedRefAccs = null;

  function makeStructuredEdges(acc, sm, dr, tap, bo, ex) {
    const targetL = sm === 1 || sm === 3 || sm === 4;
    const targetR = sm === 2 || sm === 3 || sm === 4;
    const targetRs = sm === 0 ? 0 : (sm === 1 || sm === 3) ? 1 : -1;
    const targetDrift = !!dr;
    const edges = [];
    if (tap) {
      if (acc.forwardSource > 0) edges.push({ action: DrivingAction.Forward, down: false });
      edges.push({ action: DrivingAction.Forward, down: true });
    } else if (acc.forwardSource === 0) {
      edges.push({ action: DrivingAction.Forward, down: true });
    }
    if (acc.leftHeld !== targetL || acc.rightHeld !== targetR || acc.rawSteer !== targetRs) {
      if (acc.leftHeld && !targetL) edges.push({ action: DrivingAction.SteerLeft, down: false });
      if (acc.rightHeld && !targetR) edges.push({ action: DrivingAction.SteerRight, down: false });
      if (targetL && targetR) {
        if (targetRs > 0) {
          if (!acc.rightHeld) edges.push({ action: DrivingAction.SteerRight, down: true });
          if (!acc.leftHeld || acc.rawSteer <= 0 || !acc.rightHeld) edges.push({ action: DrivingAction.SteerLeft, down: true });
        } else {
          if (!acc.leftHeld) edges.push({ action: DrivingAction.SteerLeft, down: true });
          if (!acc.rightHeld || acc.rawSteer >= 0 || !acc.leftHeld) edges.push({ action: DrivingAction.SteerRight, down: true });
        }
      } else if (targetL && !acc.leftHeld) {
        edges.push({ action: DrivingAction.SteerLeft, down: true });
      } else if (targetR && !acc.rightHeld) {
        edges.push({ action: DrivingAction.SteerRight, down: true });
      }
    }
    if (acc.rawDriftHeld !== targetDrift) {
      edges.push({ action: DrivingAction.Drift, down: targetDrift });
    }
    if (bo) {
      edges.push({ action: DrivingAction.UseItemOrBooster, down: true }, { action: DrivingAction.UseItemOrBooster, down: false });
    }
    if (ex) {
      edges.push({ action: DrivingAction.GaugeState, down: true }, { action: DrivingAction.GaugeState, down: false });
    }
    return edges;
  }

  function findSpatialRefIdx(prog, x, z, hintIdx) {
    const lo = Math.max(0, hintIdx - 40);
    const hi = Math.min(cachedRefStates.length - 1, hintIdx + 50);
    let best = Math.min(cachedRefStates.length - 1, Math.max(0, hintIdx));
    let bestSc = Infinity;
    for (let i = lo; i <= hi; i++) {
      const rs = cachedRefStates[i];
      const sc = Math.abs(rs.prog - prog) * 1.8 + Math.hypot(rs.x - x, rs.z - z) * 0.6;
      if (sc < bestSc) { bestSc = sc; best = i; }
    }
    return best;
  }

  function repairLocalCrash(s, snapCkpt, refStartTick, horizonTicks = 96, beamWidth = 14) {
    const stepTicks = 4;
    const steps = Math.round(horizonTicks / stepTicks);
    const MICRO = [[0,0],[1,0],[2,0],[3,0],[4,0],[1,1],[2,1],[3,1],[4,1]];
    const cr0 = snapCkpt.hardCrashes;
    const ar0 = snapCkpt.autoResets ?? 0;
    const trackLen2 = s.track.length * 2;
    let nodes = [{ parent: null, execEdges: [], ckpt: snapCkpt, cost: 0, finished: false, finishMs: null, exactFinishMs: null }];
    let bestFinished = null;

    for (let stp = 0; stp < steps; stp++) {
      const next = [];
      const refBase = refStartTick + stp * stepTicks;
      const tgtIdx = Math.min(cachedRefStates.length - 1, refBase + stepTicks);
      const tgt = cachedRefStates[tgtIdx];
      for (let ni = 0; ni < nodes.length; ni++) {
        const par = nodes[ni];
        for (let mode = -1; mode < MICRO.length; mode++) {
          s.restoreCheckpoint(par.ckpt);
          const execEdges = [];
          let ok = true, finished = false, finishMs = null, exactFinishMs = null;
          let prevArmed = false;
          let prevP = s.courseProgress();
          for (let k = 0; k < stepTicks; k++) {
            const v = s.vehicle, rt = v.runtime;
            let ev;
            if (mode === -1) {
              const rIdx = Math.min(cachedBaseTicks.length - 1, refBase + k);
              ev = (cachedBaseTicks[rIdx] || []).map(x => ({ action: x.action, down: x.down }));
              if (v.dualBoosterMode() === 1 && rt.dualBoosterState !== 6) {
                if (!prevArmed) {
                  if (!ev.some(e => e.action === 5 && e.down)) ev.push({ action: 5, down: true }, { action: 5, down: false });
                  prevArmed = true;
                }
              } else if (v.dualBoosterMode() !== 1) prevArmed = false;
            } else {
              const [sm, dr] = MICRO[mode];
              let tap = 0, bo = 0;
              if (v.dualBoosterMode() === 1 && rt.dualBoosterState !== 6) {
                if (!prevArmed) { bo = 1; prevArmed = true; }
              } else if (v.dualBoosterMode() !== 1) prevArmed = false;
              if (rt.driftLifecycleB50 > 0 && (rt.physicsState === 0 || (rt.physicsState === 2 && rt.driftLifecycleB44 <= 0.04))) tap = 1;
              ev = makeStructuredEdges(s.acc, sm, dr, tap, bo, 0);
            }
            const r = s.stepEdges(ev);
            execEdges.push(ev);
            if (r.hardCrashes > cr0 || s.summary().autoResets > ar0) { ok = false; break; }
            const p = s.courseProgress();
            if (r.finished) {
              finished = true;
              finishMs = r.elapsedMs;
              exactFinishMs = r.elapsedMs - ((p - trackLen2) / Math.max(0.01, p - prevP)) * 8;
              break;
            }
            prevP = p;
          }
          if (!ok) continue;
          if (finished) {
            const fNode = { parent: par, execEdges, finished: true, finishMs, exactFinishMs };
            if (!bestFinished || exactFinishMs < bestFinished.exactFinishMs) bestFinished = fNode;
            continue;
          }
          const sn = stateSnapshot(s);
          const dist = Math.hypot(sn.x - tgt.x, sn.z - tgt.z);
          const dH = Math.abs(WRAP(sn.vHdg - tgt.vHdg));
          const cost = dist * 4.2 + dH * 36.0 + Math.abs(sn.slipDeg - tgt.slipDeg) * 0.12 + Math.abs(sn.spd - tgt.spd) * 0.06 + Math.max(0, tgt.prog - sn.prog) * 2.2 - Math.min(2.0, Math.max(0, sn.prog - tgt.prog)) * 0.7;
          next.push({ parent: par, execEdges, ckpt: s.captureCheckpoint(), cost, prog: sn.prog, x: sn.x, z: sn.z, dist, dH });
        }
      }
      if (bestFinished) break;
      if (!next.length) return null;
      next.sort((a, b) => a.cost - b.cost);
      const picked = [];
      const seen = new Set();
      for (const c of next) {
        if (picked.length >= beamWidth) break;
        const key = `${Math.round(c.prog * 2)}_${Math.round(c.dist * 3)}_${Math.round(c.dH * 20)}`;
        if (seen.has(key) && picked.length >= Math.floor(beamWidth / 2)) continue;
        seen.add(key);
        picked.push(c);
      }
      nodes = picked;
    }

    const unwind = n => {
      const ch = [];
      let cur = n;
      while (cur && cur.parent) { ch.push(cur.execEdges); cur = cur.parent; }
      ch.reverse();
      return ch.flat();
    };
    if (bestFinished) return { finished: true, finishMs: bestFinished.finishMs, exactFinishMs: bestFinished.exactFinishMs, edges: unwind(bestFinished) };
    if (!nodes.length) return null;
    nodes.sort((a, b) => a.cost - b.cost);
    const win = nodes[0];
    const matchIdx = findSpatialRefIdx(win.prog, win.x, win.z, refStartTick + horizonTicks);
    return { finished: false, ckpt: win.ckpt, edges: unwind(win), resumeTick: cachedRefStates[matchIdx].tick };
  }

  parentPort.on('message', async msg => {
    try {
      const s = await ensureSession();

      if (msg.type === 'setBase') {
        cachedBaseTicks = msg.baseTicks;
        cachedRefStates = msg.refStates;
        cachedRefAccs = msg.refAccs;
        parentPort.postMessage({ reqId: msg.reqId, ok: true });
        return;
      }

      if (msg.type === 'scanEdgeMutations') {
        const { reqId, ckpt0, startTick, endTick, refEnd, jobs, endgame } = msg;
        const baseSlice = cachedBaseTicks.slice(startTick, endTick);
        const cr0 = ckpt0.hardCrashes;
        const ar0 = ckpt0.autoResets ?? 0;
        const winners = [];

        for (let j = 0; j < jobs.length; j++) {
          const job = jobs[j];
          const slice = applyEdgePatches(baseSlice, startTick, job.patches);
          s.restoreCheckpoint(ckpt0);
          let ok = true;
          let finished = false;
          let finishMs = null;
          let exactFinishMs = null;
          const trackLen2 = s.track.length * 2;
          let prevP = s.courseProgress();
          for (let k = 0; k < slice.length; k++) {
            const r = s.stepEdges(slice[k]);
            if (r.hardCrashes > cr0 || s.summary().autoResets > ar0) {
              ok = false;
              break;
            }
            const p = s.courseProgress();
            if (r.finished) {
              finished = true;
              finishMs = r.elapsedMs;
              exactFinishMs = r.elapsedMs - ((p - trackLen2) / Math.max(0.01, p - prevP)) * 8;
              break;
            }
            prevP = p;
          }
          if (!ok) continue;

          if (finished) {
            winners.push({
              jobIdx: job.id,
              patches: job.patches,
              finished: true,
              finishMs,
              exactFinishMs,
              score: 1e7 - exactFinishMs * 100,
              dp: 100,
            });
            continue;
          }

          const st = stateSnapshot(s);
          const dp = st.prog - refEnd.prog;
          const dSpd = st.spd - refEnd.spd;
          const dN = st.nTot - refEnd.nTot;
          const dEx = (st.exR + (st.exAct ? 0.15 : 0)) - (refEnd.exR + (refEnd.exAct ? 0.15 : 0));

          // Conserve nitro & EX unless endgame!
          if (!endgame) {
            if (dN < -0.45 || dEx < -0.07) continue;
          }
          const localScore = dp + dSpd * 0.055 + (endgame ? 0 : (dN * 2.2 + dEx * 12.5)) + (st.st === 10 ? 0.25 : st.st === 2 ? 0.12 : 0) - (refEnd.st === 10 ? 0.25 : refEnd.st === 2 ? 0.12 : 0);
          if (localScore > 0.08 && dp > -0.20) {
            winners.push({
              jobIdx: job.id,
              patches: job.patches,
              finished: false,
              localScore,
              dp,
              dSpd,
              dN,
              dEx,
              prog: st.prog,
              x: st.x,
              z: st.z,
              spd: st.spd,
              ckpt: s.captureCheckpoint(),
            });
          }
        }
        winners.sort((a, b) => (b.localScore ?? b.score) - (a.localScore ?? a.score));
        parentPort.postMessage({ reqId, results: winners.slice(0, 16) });
        return;
      }

      if (msg.type === 'expandWindowBeam') {
        const { reqId, items, stepTicks, endTick, refStatesSlice, endgame } = msg;
        const MICRO = [[0,0],[1,0],[2,0],[3,0],[4,0],[1,1],[2,1],[3,1],[4,1]];
        const out = [];

        for (let idx = 0; idx < items.length; idx++) {
          const item = items[idx];
          const { parentIdx, ckpt, tick0, isRef } = item;
          const cr0 = ckpt.hardCrashes;
          const ar0 = ckpt.autoResets ?? 0;
          const len = Math.min(stepTicks, endTick - tick0);
          if (len <= 0) continue;

          s.restoreCheckpoint(ckpt);
          const v0 = s.vehicle, rt0 = v0.runtime;
          const canBoost0 = v0.timeAttackSpeedSlots().filter(x => x >= 0).length > 0 && (rt0.physicsState === 0 || rt0.physicsState === 2);
          const exInfo0 = v0.timeAttackTachometerExceed();
          const canEx0 = !!(exInfo0.usable && !exInfo0.active);
          const hasB50 = rt0.driftLifecycleB50 > 0;
          const inDrift = rt0.driftState > 0;

          const refEndPt = refStatesSlice[Math.min(refStatesSlice.length - 1, tick0 + len - refStatesSlice[0].tick)] || refStatesSlice[refStatesSlice.length - 1];

          // Candidate 0: exact reference edge slice (guaranteed survival for isRef!)
          const runCandidate = (mode, payload) => {
            s.restoreCheckpoint(ckpt);
            const execEdges = [];
            let finished = false, finishMs = null, exactFinishMs = null;
            let prevArmed = false;
            const trackLen2 = s.track.length * 2;
            let prevP = s.courseProgress();

            for (let k = 0; k < len; k++) {
              const t = tick0 + k;
              const v = s.vehicle, rt = v.runtime;
              let r, edgesUsed;

              if (mode === 'rawRef') {
                edgesUsed = cachedBaseTicks[t] || [];
                r = s.stepEdges(edgesUsed);
              } else if (mode === 'rawRefSynced') {
                edgesUsed = (cachedBaseTicks[t] || []).map(x => ({ action: x.action, down: x.down }));
                if (v.dualBoosterMode() === 1 && rt.dualBoosterState !== 6) {
                  if (!prevArmed) {
                    if (!edgesUsed.some(e => e.action === 5 && e.down)) edgesUsed.push({ action: 5, down: true }, { action: 5, down: false });
                    prevArmed = true;
                  }
                } else if (v.dualBoosterMode() !== 1) prevArmed = false;
                if (rt.driftLifecycleB50 > 0 && (rt.physicsState === 0 || (rt.physicsState === 2 && rt.driftLifecycleB44 <= 0.04))) {
                  if (!edgesUsed.some(e => e.action === 2 && !e.down)) edgesUsed.push({ action: 2, down: false }, { action: 2, down: true });
                }
                r = s.stepEdges(edgesUsed);
              } else if (mode === 'retap') {
                edgesUsed = k === 0
                  ? [{ action: 4, down: false }, { action: 4, down: true }]
                  : (cachedBaseTicks[t] || []);
                r = s.stepEdges(edgesUsed);
              } else {
                const { sm, dr, tap0, bo0, ex0 } = payload;
                let tap = k === 0 ? tap0 : 0;
                let bo = k === 0 ? bo0 : 0;
                let ex = k === 0 ? ex0 : 0;
                if (v.dualBoosterMode() === 1 && rt.dualBoosterState !== 6) {
                  if (!prevArmed) { bo = 1; prevArmed = true; }
                } else if (v.dualBoosterMode() !== 1) prevArmed = false;
                if (!tap && rt.driftLifecycleB50 > 0 && (rt.physicsState === 0 || (rt.physicsState === 2 && rt.driftLifecycleB44 <= 0.04))) {
                  tap = 1;
                }
                if (ex) {
                  const ei = v.timeAttackTachometerExceed();
                  if (!(ei.usable && !ei.active)) ex = 0;
                }
                // Record exact edges emitted by stepStructuredAction via a tiny wrapper?
                // Even cleaner: call s.stepStructuredAction and capture edges? Wait: recordEdges is false!
                // So let's compute edges via structuredActionToEdges? Wait: s.stepStructuredAction doesn't return edges.
                // Let's emit exact edges directly from s.acc!
                const acc = s.acc;
                const targetL = sm === 1 || sm === 3 || sm === 4;
                const targetR = sm === 2 || sm === 3 || sm === 4;
                const targetRs = sm === 0 ? 0 : (sm === 1 || sm === 3) ? 1 : -1;
                const targetDrift = !!dr;
                edgesUsed = [];
                if (tap) {
                  if (acc.forwardSource > 0) edgesUsed.push({ action: DrivingAction.Forward, down: false });
                  edgesUsed.push({ action: DrivingAction.Forward, down: true });
                } else if (acc.forwardSource === 0) {
                  edgesUsed.push({ action: DrivingAction.Forward, down: true });
                }
                if (acc.leftHeld !== targetL || acc.rightHeld !== targetR || acc.rawSteer !== targetRs) {
                  if (acc.leftHeld && !targetL) edgesUsed.push({ action: DrivingAction.SteerLeft, down: false });
                  if (acc.rightHeld && !targetR) edgesUsed.push({ action: DrivingAction.SteerRight, down: false });
                  if (targetL && targetR) {
                    if (targetRs > 0) {
                      if (!acc.rightHeld) edgesUsed.push({ action: DrivingAction.SteerRight, down: true });
                      if (!acc.leftHeld || acc.rawSteer <= 0 || !acc.rightHeld) edgesUsed.push({ action: DrivingAction.SteerLeft, down: true });
                    } else {
                      if (!acc.leftHeld) edgesUsed.push({ action: DrivingAction.SteerLeft, down: true });
                      if (!acc.rightHeld || acc.rawSteer >= 0 || !acc.leftHeld) edgesUsed.push({ action: DrivingAction.SteerRight, down: true });
                    }
                  } else if (targetL && !acc.leftHeld) {
                    edgesUsed.push({ action: DrivingAction.SteerLeft, down: true });
                  } else if (targetR && !acc.rightHeld) {
                    edgesUsed.push({ action: DrivingAction.SteerRight, down: true });
                  }
                }
                if (acc.rawDriftHeld !== targetDrift) {
                  edgesUsed.push({ action: DrivingAction.Drift, down: targetDrift });
                }
                if (bo) {
                  edgesUsed.push({ action: DrivingAction.UseItemOrBooster, down: true }, { action: DrivingAction.UseItemOrBooster, down: false });
                }
                if (ex) {
                  edgesUsed.push({ action: DrivingAction.GaugeState, down: true }, { action: DrivingAction.GaugeState, down: false });
                }
                r = s.stepEdges(edgesUsed);
              }
              execEdges.push(edgesUsed);
              if (r.hardCrashes > cr0 || s.summary().autoResets > ar0) return;
              const p = s.courseProgress();
              if (r.finished) {
                finished = true;
                finishMs = r.elapsedMs;
                exactFinishMs = r.elapsedMs - ((p - trackLen2) / Math.max(0.01, p - prevP)) * 8;
                break;
              }
              prevP = p;
            }

            const st = stateSnapshot(s);
            const distToRef = Math.hypot(st.x - refEndPt.x, st.z - refEndPt.z);
            if (!isRef && distToRef > 5.5) return;
            const dN = st.nTot - refEndPt.nTot;
            const dEx = (st.exR + (st.exAct ? 0.15 : 0)) - (refEndPt.exR + (refEndPt.exAct ? 0.15 : 0));
            const score = finished
              ? (1e7 - exactFinishMs * 100)
              : (st.prog + st.spd * 0.065 + (endgame ? 0 : (st.nTot * 2.5 + st.exR * 12.5)) + (st.exAct ? 2.0 : 0) + (st.st === 2 ? 0.65 : st.st === 10 ? 0.58 : st.st === 3 ? 0.25 : 0) + (s.vehicle.runtime.oneSubstepDrift ? 0.22 : 0) + st.grz * 0.45);
            out.push({
              parentIdx,
              isRef: mode === 'rawRef' && isRef,
              execEdges,
              tick: tick0 + execEdges.length,
              finished,
              finishMs,
              exactFinishMs,
              prog: st.prog,
              x: st.x,
              z: st.z,
              spd: st.spd,
              nTot: st.nTot,
              exR: st.exR,
              exAct: st.exAct,
              st: st.st,
              dN,
              dEx,
              distToRef,
              score,
              ckpt: s.captureCheckpoint(),
            });
          };

          runCandidate('rawRef', null);
          runCandidate('rawRefSynced', null);
          if (inDrift) runCandidate('retap', null);
          for (let m = 0; m < MICRO.length; m++) {
            const [sm, dr] = MICRO[m];
            runCandidate('micro', { sm, dr, tap0: 0, bo0: 0, ex0: 0 });
          }
          if (hasB50) {
            for (const [sm, dr] of [[0,0],[1,0],[2,0],[3,0],[4,0]]) {
              runCandidate('micro', { sm, dr, tap0: 1, bo0: 0, ex0: 0 });
            }
          }
          if (canBoost0) {
            for (const [sm, dr] of [[0,0],[3,0],[4,0]]) {
              runCandidate('micro', { sm, dr, tap0: 0, bo0: 1, ex0: 0 });
            }
          }
          if (canEx0) {
            for (const [sm, dr] of [[0,0],[1,0],[2,0],[3,0],[4,0]]) {
              runCandidate('micro', { sm, dr, tap0: 0, bo0: 0, ex0: 1 });
            }
          }
        }
        parentPort.postMessage({ reqId, out });
        return;
      }

      if (msg.type === 'expandBridgeBeam') {
        // Closed-loop reconvergence bridge: steer state (x, z, vHdg, slip, spd) onto target refStates[tJoin]!
        const { reqId, items, stepTicks, refTickOffset, endBridgeStep } = msg;
        const MICRO = [[0,0],[1,0],[2,0],[3,0],[4,0],[1,1],[2,1],[3,1],[4,1]];
        const out = [];

        for (let idx = 0; idx < items.length; idx++) {
          const item = items[idx];
          const { parentIdx, ckpt, stepIndex } = item;
          const cr0 = ckpt.hardCrashes;
          const ar0 = ckpt.autoResets ?? 0;
          const refBaseTick = refTickOffset + stepIndex * stepTicks;
          const tgtTick = Math.min(cachedRefStates.length - 1, refBaseTick + stepTicks);
          const tgt = cachedRefStates[tgtTick];

          const tryMode = (isRaw, sm, dr, tap0, bo0) => {
            s.restoreCheckpoint(ckpt);
            const execEdges = [];
            let finished = false, finishMs = null;
            let prevArmed = false;

            for (let k = 0; k < stepTicks; k++) {
              const rtTick = Math.min(cachedBaseTicks.length - 1, refBaseTick + k);
              const v = s.vehicle, rt = v.runtime;
              let edgesUsed;
              if (isRaw) {
                edgesUsed = (cachedBaseTicks[rtTick] || []).map(x => ({ action: x.action, down: x.down }));
                if (v.dualBoosterMode() === 1 && rt.dualBoosterState !== 6) {
                  if (!prevArmed) {
                    if (!edgesUsed.some(e => e.action === 5 && e.down)) edgesUsed.push({ action: 5, down: true }, { action: 5, down: false });
                    prevArmed = true;
                  }
                } else if (v.dualBoosterMode() !== 1) prevArmed = false;
              } else {
                let tap = k === 0 ? tap0 : 0;
                let bo = k === 0 ? bo0 : 0;
                if (v.dualBoosterMode() === 1 && rt.dualBoosterState !== 6) {
                  if (!prevArmed) { bo = 1; prevArmed = true; }
                } else if (v.dualBoosterMode() !== 1) prevArmed = false;
                if (!tap && rt.driftLifecycleB50 > 0 && (rt.physicsState === 0 || (rt.physicsState === 2 && rt.driftLifecycleB44 <= 0.04))) {
                  tap = 1;
                }
                const acc = s.acc;
                const targetL = sm === 1 || sm === 3 || sm === 4;
                const targetR = sm === 2 || sm === 3 || sm === 4;
                const targetRs = sm === 0 ? 0 : (sm === 1 || sm === 3) ? 1 : -1;
                const targetDrift = !!dr;
                edgesUsed = [];
                if (tap) {
                  if (acc.forwardSource > 0) edgesUsed.push({ action: DrivingAction.Forward, down: false });
                  edgesUsed.push({ action: DrivingAction.Forward, down: true });
                } else if (acc.forwardSource === 0) {
                  edgesUsed.push({ action: DrivingAction.Forward, down: true });
                }
                if (acc.leftHeld !== targetL || acc.rightHeld !== targetR || acc.rawSteer !== targetRs) {
                  if (acc.leftHeld && !targetL) edgesUsed.push({ action: DrivingAction.SteerLeft, down: false });
                  if (acc.rightHeld && !targetR) edgesUsed.push({ action: DrivingAction.SteerRight, down: false });
                  if (targetL && targetR) {
                    if (targetRs > 0) {
                      if (!acc.rightHeld) edgesUsed.push({ action: DrivingAction.SteerRight, down: true });
                      if (!acc.leftHeld || acc.rawSteer <= 0 || !acc.rightHeld) edgesUsed.push({ action: DrivingAction.SteerLeft, down: true });
                    } else {
                      if (!acc.leftHeld) edgesUsed.push({ action: DrivingAction.SteerLeft, down: true });
                      if (!acc.rightHeld || acc.rawSteer >= 0 || !acc.leftHeld) edgesUsed.push({ action: DrivingAction.SteerRight, down: true });
                    }
                  } else if (targetL && !acc.leftHeld) {
                    edgesUsed.push({ action: DrivingAction.SteerLeft, down: true });
                  } else if (targetR && !acc.rightHeld) {
                    edgesUsed.push({ action: DrivingAction.SteerRight, down: true });
                  }
                }
                if (acc.rawDriftHeld !== targetDrift) {
                  edgesUsed.push({ action: DrivingAction.Drift, down: targetDrift });
                }
                if (bo) {
                  edgesUsed.push({ action: DrivingAction.UseItemOrBooster, down: true }, { action: DrivingAction.UseItemOrBooster, down: false });
                }
              }
              const r = s.stepEdges(edgesUsed);
              execEdges.push(edgesUsed);
              if (r.hardCrashes > cr0 || s.summary().autoResets > ar0) return;
              if (r.finished) { finished = true; finishMs = r.elapsedMs; break; }
            }

            const st = stateSnapshot(s);
            const dist = Math.hypot(st.x - tgt.x, st.z - tgt.z);
            const dH = Math.abs(WRAP(st.vHdg - tgt.vHdg));
            const dSlip = Math.abs(st.slipDeg - tgt.slipDeg);
            const dSpd = Math.abs(st.spd - tgt.spd);
            const dProg = st.prog - tgt.prog;
            // Want to match target geometry closely while keeping any extra forward progress!
            const matchCost = dist * 4.5 + dH * 38.0 + dSlip * 0.12 + dSpd * 0.06 + Math.max(0, -dProg) * 2.5 - Math.min(2.0, Math.max(0, dProg)) * 0.6;
            out.push({
              parentIdx,
              execEdges,
              finished,
              finishMs,
              dist,
              dH,
              prog: st.prog,
              spd: st.spd,
              matchCost,
              ckpt: s.captureCheckpoint(),
            });
          };

          tryMode(true, 0, 0, 0, 0);
          for (let m = 0; m < MICRO.length; m++) {
            tryMode(false, MICRO[m][0], MICRO[m][1], 0, 0);
          }
          // If this is near end, also test clean boost/tap alignment
          if (endBridgeStep) {
            s.restoreCheckpoint(ckpt);
            if (s.vehicle.runtime.driftLifecycleB50 > 0) tryMode(false, 0, 0, 1, 0);
          }
        }
        parentPort.postMessage({ reqId, out });
        return;
      }

      if (msg.type === 'verifyFullSplices') {
        const { reqId, spliceJobs, bestFinishMs, bestExactMs, maxRepairs = 4 } = msg;
        const verified = [];
        const trackLen2 = s.track.length * 2;
        for (const job of spliceJobs) {
          const { id, ckpt, tailStartTick, targetAcc } = job;
          s.restoreCheckpoint(ckpt);
          const cr0 = ckpt.hardCrashes;
          const ar0 = ckpt.autoResets ?? 0;
          const reconcile0 = reconcileEdgesToTargetAcc(s.acc, targetAcc);
          const tailEdges = [];
          const ring = []; // [{ outLen, refTick, ckpt }]
          let t = tailStartTick;
          let pendingReconcile = reconcile0;
          let repairs = 0;
          let ok = true;
          let finished = false;
          let finishMs = null;
          let exactFinishMs = null;
          let prevP = s.courseProgress();

          while (t < cachedBaseTicks.length + 120) {
            if (tailEdges.length % 16 === 0) {
              ring.push({ outLen: tailEdges.length, refTick: t, ckpt: s.captureCheckpoint() });
              if (ring.length > 10) ring.shift();
            }
            const baseEv = t < cachedBaseTicks.length ? cachedBaseTicks[t] : [];
            const ev = pendingReconcile && pendingReconcile.length ? pendingReconcile.concat(baseEv) : baseEv;
            pendingReconcile = null;
            const r = s.stepEdges(ev);
            if (r.hardCrashes > cr0 || s.summary().autoResets > ar0) {
              if (repairs >= maxRepairs || ring.length < 2) { ok = false; break; }
              repairs++;
              const snapIdx = Math.max(0, ring.length - 4);
              const snap = ring[snapIdx];
              ring.length = snapIdx;
              const rep = repairLocalCrash(s, snap.ckpt, snap.refTick, 96, 14);
              if (!rep) { ok = false; break; }
              tailEdges.length = snap.outLen;
              for (const re of rep.edges) tailEdges.push(re);
              if (rep.finished) {
                finished = true;
                finishMs = rep.finishMs;
                exactFinishMs = rep.exactFinishMs;
                break;
              }
              s.restoreCheckpoint(rep.ckpt);
              t = Math.min(cachedBaseTicks.length - 1, rep.resumeTick);
              pendingReconcile = cachedRefAccs[t] ? reconcileEdgesToTargetAcc(s.acc, cachedRefAccs[t]) : null;
              prevP = s.courseProgress();
              continue;
            }
            tailEdges.push(ev);
            const p = s.courseProgress();
            if (r.finished) {
              finished = true;
              finishMs = r.elapsedMs;
              exactFinishMs = r.elapsedMs - ((p - trackLen2) / Math.max(0.01, p - prevP)) * 8;
              break;
            }
            prevP = p;
            if (r.elapsedMs > bestFinishMs + 8) { ok = false; break; }
            t++;
          }
          if (ok && finished && finishMs <= bestFinishMs && exactFinishMs < bestExactMs - 0.08) {
            verified.push({ id, finishMs, exactFinishMs, tailStartTick, repairs, fullTailEdges: tailEdges });
          }
        }
        parentPort.postMessage({ reqId, verified });
      }
    } catch (err) {
      parentPort.postMessage({ reqId: msg.reqId, error: err.stack || err.message });
    }
  });
}
