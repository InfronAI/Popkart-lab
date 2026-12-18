#!/usr/bin/env node
/**
 * Convert scene_1636.json & wr00_ticks.json (plus optional donor snapshots) to zero-dependency
 * binary files for instant (<1ms) C++20 native loading.
 */
import fs from 'node:fs';
import path from 'node:path';

const DIR = path.resolve('experiments/highway/native');
const scene = JSON.parse(fs.readFileSync(path.join(DIR, 'scene_1636.json'), 'utf8'));
const st = scene.initState;
const tu = st.tuning;

// Write scene_meta.bin: simple sequential float32/int32 stream matching loader.hpp!
const parts = [];
const pushI32 = (...vals) => parts.push(Buffer.from(new Int32Array(vals).buffer));
const pushF32 = (...vals) => parts.push(Buffer.from(new Float32Array(vals).buffer));

pushF32(scene.trackLength);
pushI32(st.nowMs, st.grounded, st.contactWorking, st.animationSlot, st.speedSlots[0], st.speedSlots[1]);
pushF32(...st.pos, ...st.vel, ...st.angVel, ...st.right, ...st.forward, ...st.up);
pushF32(...st.wheelComp, ...st.wheelCompDelta, ...st.wheelAvgNormal);
pushI32(...st.wheelHit);
pushF32(...st.gravity, st.suspensionSpring, st.suspensionPositiveDamping, st.suspensionNegativeDamping, st.massGravityForce, st.chargerDurationScale);
pushF32(st.rawHeight, st.rawHalfWidth, st.rawHalfLength, st.scaleX, st.scaleY);
pushI32(st.chargerEnabled, st.visual.isTransformAutoCharge, st.visual.transformTime, st.visual.dualUse, ...st.animClipMax);
pushF32(st.visual.autoChargeLowSpeed);

// Exact tuning float32s & int32s
pushF32(
  tu.mass, tu.forwardAccel, tu.backwardAccel, tu.startForwardAccelSpeed, tu.driftEscapeForce,
  tu.dragFactor, tu.airFriction, tu.boostAccelFactor, tu.transAccelFactor, tu.driftBoostMulAccelFactor,
  tu.dualMulAccelFactor, tu.instAccelFactor, tu.instAccelGaugeLength, tu.instAccelGaugeMinUsable,
  tu.autoChargeLowSpeed, tu.chargeInstAccelGaugeByGrip, tu.chargeInstAccelGaugeByBoost,
  tu.chargeInstAccelGaugeByBoostAdded, tu.instAccelGaugeMinVelLoss, tu.instAccelGaugeMinVelBound,
  tu.chargeInstAccelGaugeByWall, tu.chargeInstAccelGaugeByWallAdded, tu.wallCollGaugeMaxVelLoss,
  tu.wallCollGaugeMinVelLoss, tu.wallCollGaugeMinVelBound, tu.dualBoosterTickMin, tu.dualBoosterTickMax,
  tu.dualTransLowSpeed, tu.driftMaxGauge, tu.driftGaugeFactor, tu.driftGaguePreservePercent,
  tu.chargeBoostBySpeed, tu.chargeBoostBySpeedAdded, tu.cornerDrawFactor, tu.driftSlipFactor,
  tu.driftTrigFactor, tu.driftTrigTime, tu.driftLeanFactor, tu.steerLeanFactor, tu.frontGripFactor,
  tu.rearGripFactor, tu.maxSteerDeg, tu.steerConstraint, tu.gripBrake, tu.slipBrake, tu.wheelPosition,
  tu.chargerSystemUseTime,
);
pushI32(
  tu.startBoosterTimeSpeed, tu.useTransformBooster, tu.instAccelGaugeCooldownTime,
  tu.wallCollGaugeCooldownTime, tu.normalBoosterTime, tu.teamBoosterTime, tu.dualBoosterEnabled,
  tu.driftBoostTick, tu.driftGaugeReset, tu.chargerSystemBoosterUseCount,
);

// Route points
pushI32(scene.routePts.length);
for (const rp of scene.routePts) pushF32(rp.s, rp.x, rp.y, rp.z, rp.fx, rp.fz);

// Ref checks
pushI32(scene.refChecks.length);
for (const c of scene.refChecks) {
  pushI32(c.tick, c.st, c.animSlot, c.sl, c.exOn, c.dr, c.oneSub, c.crashes, c.hc, c.lap, c.finished);
  pushF32(c.s, ...c.pos, ...c.vel, ...c.fwd, c.g, c.ex, c.b50, c.b44);
}

fs.writeFileSync(path.join(DIR, 'scene_meta.bin'), Buffer.concat(parts));

function exportTicksBin(inFile, outBin) {
  const doc = JSON.parse(fs.readFileSync(inFile, 'utf8'));
  const ticks = Array.isArray(doc) ? doc : doc.ticks.map(t => (t.edges || []).map(e => ({ action: e.action, down: e.down ? 1 : 0 })));
  const offArr = new Int32Array(ticks.length);
  const cntArr = new Int32Array(ticks.length);
  let total = 0;
  for (let i = 0; i < ticks.length; i++) { offArr[i] = total; cntArr[i] = ticks[i].length; total += ticks[i].length; }
  const evBuf = new Uint8Array(total * 2);
  let cur = 0;
  for (const t of ticks) {
    for (const e of t) { evBuf[cur++] = e.action; evBuf[cur++] = e.down ? 1 : 0; }
  }
  const hdr = new Int32Array([ticks.length, total]);
  fs.writeFileSync(outBin, Buffer.concat([Buffer.from(hdr.buffer), Buffer.from(offArr.buffer), Buffer.from(cntArr.buffer), Buffer.from(evBuf.buffer)]));
  return { ticks: ticks.length, events: total };
}

const r0 = exportTicksBin(path.join(DIR, 'wr00_ticks.json'), path.join(DIR, 'wr00_ticks.bin'));
const r1 = exportTicksBin('experiments/highway/references/world-records/1/snapshot_1m31s296_kart1636.json', path.join(DIR, 'wr01_ticks.bin'));
const r2 = exportTicksBin('experiments/highway/references/world-records/2/snapshot_1m31s328_kart1636.json', path.join(DIR, 'wr02_ticks.bin'));
const r3 = exportTicksBin('experiments/highway/references/world-records/3/snapshot_1m31s408_kart1636.json', path.join(DIR, 'wr03_ticks.bin'));
const r10 = exportTicksBin('experiments/highway/references/world-records/10/snapshot_clean_1m31s552_kart1636.json', path.join(DIR, 'wr10_ticks.bin'));
console.log('Exported binary meta & ticks:', { r0, r1, r2, r3, r10 });
