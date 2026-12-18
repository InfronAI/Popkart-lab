/**
 * True From-Scratch 10-Core Macro-Action Beam Search Worker for pure stock-1636 Light Knight Xun.
 *
 * ZERO dependency on WR00's keystream!
 * Expands 400+ frontier states in parallel across all 10 CPU cores using 20 KartSim-native
 * 8ms primitives (grip PWM, drift L/R/straight, L+R overlap counter-steer keeping oneSubstepDrift,
 * short drift taps, explicit nitro ignition, automatic W-tap short boost & dual-boost).
 */
import { parentPort, workerData } from 'node:worker_threads';
import { DrivingAction } from '../../../KartSim/client/src/input/driving-input.ts';
import { createWr1636Session, WR1636_VEHICLE_ID } from './wr1636-runtime.mjs';

const VEHICLE_ID = workerData?.vehicleId ?? WR1636_VEHICLE_ID;

let session = null;
async function ensureSession() {
  if (!session) {
    session = await createWr1636Session({
      vehicleId: VEHICLE_ID,
      laps: 2,
      startOffset: 0,
      recordReplay: false,
      recordEdges: false,
    });
  }
  return session;
}

const PRIMITIVES = [
  // Pure grip PWM (7)
  { id: 'STR',    L: 0, R: 0, D: 0, ov: 0 },
  { id: 'L_35',   L: 1, R: 0, D: 0, ov: 0, pwm: 0.35 },
  { id: 'L_70',   L: 1, R: 0, D: 0, ov: 0, pwm: 0.70 },
  { id: 'L_100',  L: 1, R: 0, D: 0, ov: 0, pwm: 1.00 },
  { id: 'R_35',   L: 0, R: 1, D: 0, ov: 0, pwm: 0.35 },
  { id: 'R_70',   L: 0, R: 1, D: 0, ov: 0, pwm: 0.70 },
  { id: 'R_100',  L: 0, R: 1, D: 0, ov: 0, pwm: 1.00 },
  // Drift holds (3)
  { id: 'DR_L',   L: 1, R: 0, D: 1, ov: 0 },
  { id: 'DR_R',   L: 0, R: 1, D: 1, ov: 0 },
  { id: 'DR_0',   L: 0, R: 0, D: 1, ov: 0 },
  // Overlap L+R counter-steer (4: drift & grip release)
  { id: 'DR_OL',  L: 1, R: 1, D: 1, ov: 1 }, // R then L -> rawSteer=+1 (Left)
  { id: 'DR_OR',  L: 1, R: 1, D: 1, ov: 2 }, // L then R -> rawSteer=-1 (Right)
  { id: 'GR_OL',  L: 1, R: 1, D: 0, ov: 1 },
  { id: 'GR_OR',  L: 1, R: 1, D: 0, ov: 2 },
  // Short drift taps (2)
  { id: 'DTAP_L', L: 1, R: 0, D: 2, ov: 0 },
  { id: 'DTAP_R', L: 0, R: 1, D: 2, ov: 0 },
  // Explicit nitro / EX ignition variants (5: lets tree choose EXACT nitro/EX fire tick!)
  { id: 'N_STR',  L: 0, R: 0, D: 0, ov: 0, nitro: 1 },
  { id: 'N_L',    L: 1, R: 0, D: 0, ov: 0, pwm: 1.0, nitro: 1 },
  { id: 'N_R',    L: 0, R: 1, D: 0, ov: 0, pwm: 1.0, nitro: 1 },
  { id: 'N_DRL',  L: 1, R: 0, D: 1, ov: 0, nitro: 1 },
  { id: 'EX_STR', L: 0, R: 0, D: 0, ov: 0, ex: 1 },
];

function reconcileKeyEdges(curAcc, targetAcc) {
  const edges = [];
  if (!!curAcc.rawDriftHeld && !targetAcc.rawDriftHeld) edges.push({ action: DrivingAction.Drift, down: false });
  else if (!curAcc.rawDriftHeld && !!targetAcc.rawDriftHeld) edges.push({ action: DrivingAction.Drift, down: true });
  if (curAcc.forwardSource > 0 && !(targetAcc.forwardSource > 0)) edges.push({ action: DrivingAction.Forward, down: false });
  else if (!(curAcc.forwardSource > 0) && targetAcc.forwardSource > 0) edges.push({ action: DrivingAction.Forward, down: true });
  if (!!curAcc.leftHeld && !targetAcc.leftHeld) edges.push({ action: DrivingAction.SteerLeft, down: false });
  if (!!curAcc.rightHeld && !targetAcc.rightHeld) edges.push({ action: DrivingAction.SteerRight, down: false });
  if (targetAcc.leftHeld && targetAcc.rightHeld) {
    if ((targetAcc.rawSteer ?? 0) > 0) {
      if (!curAcc.rightHeld) edges.push({ action: DrivingAction.SteerRight, down: true });
      edges.push({ action: DrivingAction.SteerLeft, down: true });
    } else {
      if (!curAcc.leftHeld) edges.push({ action: DrivingAction.SteerLeft, down: true });
      edges.push({ action: DrivingAction.SteerRight, down: true });
    }
  } else {
    if (!curAcc.leftHeld && !!targetAcc.leftHeld) edges.push({ action: DrivingAction.SteerLeft, down: true });
    if (!curAcc.rightHeld && !!targetAcc.rightHeld) edges.push({ action: DrivingAction.SteerRight, down: true });
  }
  return edges;
}

function rolloutPrim(s, ckpt, prim, chunkTicks, targetS, isFinish, trackLen2, refSlice = null, refPreAcc = null) {
  s.restoreCheckpoint(ckpt);
  const cr0 = ckpt.hardCrashes;
  const ar0 = ckpt.autoResets ?? 0;
  const edgesList = [];
  let prevP = s.courseProgress();
  let reached = false, exactMs = Infinity, finishMs = Infinity;

  for (let k = 0; k < chunkTicks; k++) {
    let ev = [];
    if (prim.followRef && refSlice) {
      ev = k < refSlice.length ? refSlice[k].map(e => ({ action: e.action, down: e.down })) : [];
      if (k === 0 && refPreAcc) {
        const rec = reconcileKeyEdges({
          leftHeld: !!s.acc.leftHeld, rightHeld: !!s.acc.rightHeld,
          rawSteer: s.acc.rawSteer, rawDriftHeld: !!s.acc.rawDriftHeld, forwardSource: s.acc.forwardSource,
        }, refPreAcc);
        if (rec.length) ev = rec.concat(ev);
      }
    } else {
      if (s.acc.forwardSource === 0) ev.push({ action: DrivingAction.Forward, down: true });

      let wantL = false, wantR = false, wantD = false;
      if (prim.pwm !== undefined) {
        const on = ((k * prim.pwm) % 1) < prim.pwm;
        wantL = !!prim.L && on;
        wantR = !!prim.R && on;
      } else if (prim.D === 2) {
        wantD = k < 2;
        wantL = !!prim.L && k < 3;
        wantR = !!prim.R && k < 3;
      } else {
        wantL = !!prim.L;
        wantR = !!prim.R;
        wantD = !!prim.D;
      }

      if (!!s.acc.rawDriftHeld !== wantD) ev.push({ action: DrivingAction.Drift, down: wantD });

      if (prim.ov === 1) {
        if (!s.acc.rightHeld) ev.push({ action: DrivingAction.SteerRight, down: true });
        if (!s.acc.leftHeld || s.acc.rawSteer <= 0) ev.push({ action: DrivingAction.SteerLeft, down: true });
      } else if (prim.ov === 2) {
        if (!s.acc.leftHeld) ev.push({ action: DrivingAction.SteerLeft, down: true });
        if (!s.acc.rightHeld || s.acc.rawSteer >= 0) ev.push({ action: DrivingAction.SteerRight, down: true });
      } else {
        if (!!s.acc.leftHeld !== wantL) ev.push({ action: DrivingAction.SteerLeft, down: wantL });
        if (!!s.acc.rightHeld !== wantR) ev.push({ action: DrivingAction.SteerRight, down: wantR });
      }

      // Auto short-boost W-tap chaining whenever b50 opens AND not in nitro/dual (st===0 OR st===2!)
      const rt = s.vehicle.runtime;
      const st = s.vehicle.audioState();
      if (rt.driftLifecycleB50 > 0 && (st === 0 || st === 2)) {
        ev.push({ action: DrivingAction.Forward, down: false }, { action: DrivingAction.Forward, down: true });
      }
      // Auto dual-boost when dm===1!
      const dm = s.vehicle.dualBoosterMode();
      if (dm === 1 || dm === 2) {
        ev.push({ action: DrivingAction.UseItemOrBooster, down: true }, { action: DrivingAction.UseItemOrBooster, down: false });
      } else if (prim.nitro && k === 0 && s.vehicle.state.nitro > 0 && st !== 3 && st !== 10) {
        ev.push({ action: DrivingAction.UseItemOrBooster, down: true }, { action: DrivingAction.UseItemOrBooster, down: false });
      }
      if (prim.ex && k === 0 && s.vehicle.timeAttackTachometerExceed().usable && !rt.instantAccelerationActive) {
        ev.push({ action: DrivingAction.GaugeState, down: true }, { action: DrivingAction.GaugeState, down: false });
      }
    }

    edgesList.push(ev);
    const r = s.stepEdges(ev);
    if (r.hardCrashes > cr0 || (s.summary().autoResets ?? 0) > ar0) return null;
    const p = s.courseProgress();
    if (isFinish && r.finished) {
      reached = true;
      finishMs = r.elapsedMs;
      exactMs = r.elapsedMs - ((p - trackLen2) / Math.max(0.01, p - prevP)) * 8;
      break;
    }
    if (!isFinish && p >= targetS) {
      reached = true;
      const frac = (targetS - prevP) / Math.max(1e-5, p - prevP);
      exactMs = (r.elapsedMs - 8) + Math.max(0, Math.min(1, frac)) * 8;
      finishMs = r.elapsedMs;
      break;
    }
    prevP = p;
  }

  const b = s.vehicle.body;
  const vel = b.linearVelocity;
  const spd = Math.hypot(vel.x, vel.z);
  const spdKmh = spd * 3.6;
  const vFwd = vel.x * b.forward.x + vel.z * b.forward.z;
  const vLat = vel.x * b.right.x + vel.z * b.right.z;
  const slipDeg = Math.atan2(vLat, Math.max(1, vFwd)) * 180 / Math.PI;
  const vst = s.vehicle.state;
  const p = s.courseProgress();
  return {
    reached,
    exactMs,
    finishMs,
    s: p,
    spdKmh,
    slipDeg,
    vx: spd > 0.1 ? vel.x / spd : b.forward.x,
    vz: spd > 0.1 ? vel.z / spd : b.forward.z,
    fx: b.forward.x,
    fz: b.forward.z,
    x: b.position.x,
    z: b.position.z,
    hdg: vst.heading,
    dr: vst.drifting ? 1 : 0,
    sl: vst.nitro,
    gauge: vst.boostGauge,
    st: s.vehicle.audioState(),
    ex: s.vehicle.timeAttackTachometerGauges().instantRatio,
    edgesList,
    ckpt: reached ? null : s.captureCheckpoint(),
  };
}

if (parentPort) {
  let roadGuide = [];
  let refTicksAll = null;
  let refStations = null;
  let refAccs = null;
  let donors = [];

  function guideAt(st) {
    if (!roadGuide.length) return null;
    let lo = 0, hi = roadGuide.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (roadGuide[mid].s < st) lo = mid + 1;
      else hi = mid;
    }
    return roadGuide[lo];
  }

  function tickAtStation(stations, st) {
    if (!stations?.length) return -1;
    let lo = 0, hi = stations.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (stations[mid] < st) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  parentPort.on('message', async msg => {
    try {
      const s = await ensureSession();
      const trackLen2 = s.track.length * 2;

      if (msg.type === 'setGuide') {
        roadGuide = msg.roadGuide;
        refTicksAll = msg.refTicksAll || null;
        refStations = msg.refStations || null;
        refAccs = msg.refAccs || null;
        donors = msg.donors || [];
        parentPort.postMessage({ reqId: msg.reqId, ok: true });
        return;
      }

      if (msg.type === 'expand') {
        const { reqId, nodes, chunkTicks, targetS, isFinish, refOff } = msg;
        const expanded = [];
        let evals = 0;
        const primList = [];
        if (refTicksAll) primList.push({ id: 'REF', followRef: true, donorIdx: -1 });
        for (let di = 0; di < donors.length; di++) {
          primList.push({ id: donors[di].id, followRef: true, donorIdx: di });
        }
        for (const p of PRIMITIVES) primList.push(p);

        for (const node of nodes) {
          for (const prim of primList) {
            // Skip unusable nitro / EX primitives
            if (prim.nitro && (node.sl <= 0 || node.st === 3 || node.st === 10)) continue;
            if (prim.ex && (node.ex ?? 0) < 0.25) continue;
            let refSlice = null, refPreAcc = null;
            if (prim.followRef) {
              if (prim.donorIdx === -1 && refTicksAll) {
                if (node.isRef) {
                  refSlice = refTicksAll.slice(refOff, refOff + chunkTicks);
                } else {
                  const tMatch = tickAtStation(refStations, node.s);
                  if (tMatch < 0 || tMatch >= refTicksAll.length) continue;
                  refSlice = refTicksAll.slice(tMatch, tMatch + chunkTicks);
                  refPreAcc = tMatch > 0 ? refAccs[tMatch - 1] : null;
                }
              } else if (prim.donorIdx >= 0) {
                const d = donors[prim.donorIdx];
                const tMatch = tickAtStation(d.stations, node.s);
                if (tMatch < 0 || tMatch >= d.ticks.length) continue;
                refSlice = d.ticks.slice(tMatch, tMatch + chunkTicks);
                refPreAcc = tMatch > 0 ? d.accs[tMatch - 1] : null;
              }
            }
            evals++;
            const res = rolloutPrim(s, node.ckpt, prim, chunkTicks, targetS, isFinish, trackLen2, refSlice, refPreAcc);
            if (!res) continue;

            // Road-geometry lookahead (ZERO WR00 imitation — purely road centerline & tangent!)
            const gNow = guideAt(res.s);
            const gA1 = guideAt(Math.min(targetS, res.s + 35));
            const gA2 = guideAt(Math.min(targetS, res.s + 100));
            let lat = 0, hdgBin = 0, geom = 0, al2 = 1;
            if (gNow && gA1 && gA2) {
              const rx = -gNow.tz, rz = gNow.tx;
              lat = (res.x - gNow.x) * rx + (res.z - gNow.z) * rz;
              const alNow = res.vx * gNow.tx + res.vz * gNow.tz;
              const al1 = res.vx * gA1.tx + res.vz * gA1.tz;
              // Reward BOTH velocity alignment AND nose (body.forward) pre-rotation toward the 100m-ahead exit!
              const nose2 = res.fx * gA2.tx + res.fz * gA2.tz;
              al2 = res.vx * gA2.tx + res.vz * gA2.tz;
              const cross = res.fx * gA2.tz - res.fz * gA2.tx;
              hdgBin = cross < -0.35 ? -2 : cross < -0.10 ? -1 : cross > 0.35 ? 2 : cross > 0.10 ? 1 : 0;
              geom = alNow * 2 + al1 * 10 + al2 * 10 + nose2 * 14;
              if (Math.abs(lat) > 9.0) geom -= (Math.abs(lat) - 9.0) * 3.0;
            }
            // Cap surplus nitro value near end of Lap 2 (WR00 already overflows nitro & finishes with sl=1!)
            const remM = Math.max(0, targetS - res.s);
            const usefulNitro = Math.min(res.sl + res.gauge, Math.max(0.5, remM / 420));
            const usefulEx = Math.min(res.ex, remM / 800);
            const score = (res.s - node.s0) * 1.45 + res.spdKmh * 0.045 + geom + usefulNitro * 2.5 + usefulEx * 10;
            expanded.push({
              nodeIdx: node.nodeIdx,
              primId: prim.id,
              score,
              lat,
              hdgBin,
              al2,
              ...res,
            });
          }
        }
        parentPort.postMessage({ reqId, ok: true, evals, expanded });
        return;
      }
    } catch (err) {
      parentPort.postMessage({ reqId: msg.reqId, ok: false, error: err.stack || err.message });
    }
  });
}
