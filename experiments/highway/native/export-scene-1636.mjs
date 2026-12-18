#!/usr/bin/env node
/**
 * Export village_R01 static collision surface (2,997 triangles + 13,343 spatial cells),
 * 61 route sections, 1636 Light Knight Xun exact float32 tuning + post-settle initial state,
 * and WR00 (direct-90984) reference trace for bit-exact C++20 native simulation.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createWr1636Session, loadKart1636Asset, WR1636_VEHICLE_ID } from '../core/wr1636-runtime.mjs';
import { KartBodyAnimation, readKartSequence } from '../../../KartSim/client/src/generated/vehicle.js?race-air';

const OUT_DIR = path.resolve('experiments/highway/native');
fs.mkdirSync(OUT_DIR, { recursive: true });

const s = await createWr1636Session({ vehicleId: WR1636_VEHICLE_ID, laps: 2, startOffset: 0, recordReplay: false, recordEdges: false });
const asset = loadKart1636Asset();
const anim = new KartBodyAnimation(asset.clips.map(b => b && readKartSequence(b)), { nodes: new Map() });

const w = s.world;
const v = s.vehicle;
const t = v.tuning;
const rt = v.runtime;
const b = v.body;
const cs = v.collisionShape;

// Check exact spatial grid cell coordinate bounds
const cells = [];
let minCX = Infinity, maxCX = -Infinity, minCY = Infinity, maxCY = -Infinity;
let totalCellEntries = 0;
for (const [key, list] of w.surface.cells.entries()) {
  // key = cx * 67108864 + cy (note: cy can be negative! Recover exact signed (cx, cy))
  const cx = Math.round(key / 67108864);
  const cy = key - cx * 67108864;
  if (cx < minCX) minCX = cx; if (cx > maxCX) maxCX = cx;
  if (cy < minCY) minCY = cy; if (cy > maxCY) maxCY = cy;
  cells.push({ cx, cy, list });
  totalCellEntries += list.length;
}

// Route centerline dense polyline (for fast progress s + lap detection in C++)
const routePts = [];
for (let si = 0; si < w.sections.length; si++) {
  const sec = w.sections[si];
  const gapBefore = s.track.gapBefore[si];
  const baseDist = sec.startDistance ?? 0;
  for (let fi = 0; fi < sec.frames.length; fi++) {
    const f = sec.frames[fi];
    routePts.push({
      sec: si,
      s: (f.distance ?? (baseDist + fi)) + gapBefore,
      x: f.position.x,
      y: f.position.y,
      z: f.position.z,
      fx: f.forward?.x ?? 0,
      fy: f.forward?.y ?? 0,
      fz: f.forward?.z ?? 1,
    });
  }
}

// Compute dense exact WR00 trace for verification AND reference guidance!
const wr00Doc = JSON.parse(fs.readFileSync('results/wr-1636/record-1636-macro-v1.trajectory.json', 'utf8'));
const wr00Ticks = wr00Doc.ticks.map(x => (x.edges || []).map(e => ({ action: e.action, down: e.down ? 1 : 0 })));

// Capture exact post-settle state BEFORE stepping tick 0!
const initState = {
  nowMs: rt.currentUpdateMs,
  pos: [b.position.x, b.position.y, b.position.z],
  vel: [b.linearVelocity.x, b.linearVelocity.y, b.linearVelocity.z],
  angVel: [b.angularVelocity.x, b.angularVelocity.y, b.angularVelocity.z],
  right: [b.right.x, b.right.y, b.right.z],
  forward: [b.forward.x, b.forward.y, b.forward.z],
  up: [b.up.x, b.up.y, b.up.z],
  wheelComp: [...v.wheels.compression],
  wheelCompDelta: [...v.wheels.compressionDelta],
  wheelHit: v.wheels.hit.map(x => x ? 1 : 0),
  wheelAvgNormal: [v.wheels.averageNormal.x, v.wheels.averageNormal.y, v.wheels.averageNormal.z],
  grounded: v.wheels.grounded ? 1 : 0,
  contactWorking: rt.contactWorking ? 1 : 0,
  gravity: [rt.gravity.x, rt.gravity.y, rt.gravity.z],
  gravityDivisor: rt.gravityDivisor,
  suspensionSpring: rt.suspensionSpring,
  suspensionPositiveDamping: rt.suspensionPositiveDamping,
  suspensionNegativeDamping: rt.suspensionNegativeDamping,
  massGravityForce: rt.massGravityForce,
  liveForwardAccel: rt.liveForwardAccel,
  liveDragFactor: rt.liveDragFactor,
  driveScale: rt.driveScale,
  dragScale: rt.dragScale,
  catchupDragScale: rt.catchupDragScale,
  steeringExponentialScale: rt.steeringExponentialScale,
  catchupSteeringScale: rt.catchupSteeringScale,
  draftAccelerationScale: rt.draftAccelerationScale,
  chargerEnabled: rt.chargerEnabled ? 1 : 0,
  chargerDurationScale: rt.chargerDurationScale,
  speedSlots: [...rt.speedSlots],
  animationSlot: rt.animationSlot,
  rawHeight: cs.rawHeight,
  rawHalfWidth: cs.rawHalfWidth,
  rawHalfLength: cs.rawHalfLength,
  scaleX: cs.scaleX,
  scaleY: cs.scaleY,
  animClipMax: Array.from({ length: 7 }, (_, i) => anim.clips[i] ? anim.clips[i].maximum : -1),
  animHasClip: Array.from({ length: 7 }, (_, i) => anim.clips[i] ? 1 : 0),
  visual: {
    isTransformAutoCharge: asset.meta.bodyAnimation?.isTransformAutoCharge ? 1 : 0,
    autoChargeLowSpeed: asset.meta.bodyAnimation?.autoChargeLowSpeed ?? 0,
    transformTime: asset.meta.bodyAnimation?.transformTime ?? 0,
    dualUse: asset.dualUse ? 1 : 0,
  },
  tuning: {
    mass: t.mass,
    forwardAccel: t.forwardAccel,
    backwardAccel: t.backwardAccel,
    startForwardAccelSpeed: t.startForwardAccelSpeed,
    startBoosterTimeSpeed: t.startBoosterTimeSpeed,
    driftEscapeForce: t.driftEscapeForce,
    dragFactor: t.dragFactor,
    airFriction: t.airFriction,
    boostAccelFactor: t.boostAccelFactor,
    transAccelFactor: t.transAccelFactor,
    useTransformBooster: t.useTransformBooster ? 1 : 0,
    driftBoostMulAccelFactor: t.driftBoostMulAccelFactor,
    dualMulAccelFactor: t.dualMulAccelFactor,
    instAccelFactor: t.instAccelFactor,
    instAccelGaugeLength: t.instAccelGaugeLength,
    instAccelGaugeMinUsable: t.instAccelGaugeMinUsable,
    autoChargeLowSpeed: t.autoChargeLowSpeed,
    chargeInstAccelGaugeByGrip: t.chargeInstAccelGaugeByGrip,
    chargeInstAccelGaugeByBoost: t.chargeInstAccelGaugeByBoost,
    chargeInstAccelGaugeByBoostAdded: t.chargeInstAccelGaugeByBoostAdded,
    instAccelGaugeCooldownTime: t.instAccelGaugeCooldownTime,
    instAccelGaugeMinVelLoss: t.instAccelGaugeMinVelLoss,
    instAccelGaugeMinVelBound: t.instAccelGaugeMinVelBound,
    chargeInstAccelGaugeByWall: t.chargeInstAccelGaugeByWall,
    chargeInstAccelGaugeByWallAdded: t.chargeInstAccelGaugeByWallAdded,
    wallCollGaugeCooldownTime: t.wallCollGaugeCooldownTime,
    wallCollGaugeMaxVelLoss: t.wallCollGaugeMaxVelLoss,
    wallCollGaugeMinVelLoss: t.wallCollGaugeMinVelLoss,
    wallCollGaugeMinVelBound: t.wallCollGaugeMinVelBound,
    normalBoosterTime: t.normalBoosterTime,
    teamBoosterTime: t.teamBoosterTime,
    dualBoosterEnabled: t.dualBoosterEnabled ? 1 : 0,
    dualBoosterTickMin: t.dualBoosterTickMin,
    dualBoosterTickMax: t.dualBoosterTickMax,
    dualTransLowSpeed: t.dualTransLowSpeed,
    driftBoostTick: t.driftBoostTick,
    driftMaxGauge: t.driftMaxGauge,
    driftGaugeFactor: t.driftGaugeFactor,
    driftGaugeReset: t.driftGaugeReset ? 1 : 0,
    driftGaguePreservePercent: t.driftGaguePreservePercent,
    chargeBoostBySpeed: t.chargeBoostBySpeed,
    chargeBoostBySpeedAdded: t.chargeBoostBySpeedAdded,
    cornerDrawFactor: t.cornerDrawFactor,
    driftSlipFactor: t.driftSlipFactor,
    driftTrigFactor: t.driftTrigFactor,
    driftTrigTime: t.driftTrigTime,
    driftLeanFactor: t.driftLeanFactor,
    steerLeanFactor: t.steerLeanFactor,
    frontGripFactor: t.frontGripFactor,
    rearGripFactor: t.rearGripFactor,
    maxSteerDeg: t.maxSteerDeg,
    steerConstraint: t.steerConstraint,
    gripBrake: t.gripBrake,
    slipBrake: t.slipBrake,
    wheelPosition: t.wheelPosition,
    chargerSystemBoosterUseCount: t.chargerSystemBoosterUseCount,
    chargerSystemUseTime: t.chargerSystemUseTime,
  },
};

// Replay WR00 to collect exact ground-truth checkpoints for C++20 bit-exact verification!
const checkTicks = new Set([0, 1, 2, 5, 10, 20, 50, 100, 150, 185, 250, 500, 1000, 2000, 3000, 4000, 5000, 5771, 7000, 9000, 10575, 11372]);
const refChecks = [];
const refTrace = []; // dense {s, x, y, z, vx, vz, spd, st, sl} every tick for C++ guidance!
for (let ti = 0; ti < wr00Ticks.length; ti++) {
  const r = s.stepEdges(wr00Ticks[ti]);
  const p = s.courseProgress();
  const bb = v.body;
  refTrace.push([p, bb.position.x, bb.position.z, bb.linearVelocity.x, bb.linearVelocity.z, bb.forward.x, bb.forward.z, v.audioState(), v.state.nitro]);
  if (checkTicks.has(ti) || r.finished) {
    refChecks.push({
      tick: ti,
      s: p,
      pos: [bb.position.x, bb.position.y, bb.position.z],
      vel: [bb.linearVelocity.x, bb.linearVelocity.y, bb.linearVelocity.z],
      fwd: [bb.forward.x, bb.forward.y, bb.forward.z],
      st: v.audioState(),
      animSlot: rt.animationSlot,
      sl: v.state.nitro,
      g: v.state.boostGauge,
      ex: rt.instantGauge,
      exOn: rt.instantAccelerationActive ? 1 : 0,
      dr: v.state.drifting ? 1 : 0,
      oneSub: rt.oneSubstepDrift ? 1 : 0,
      b50: rt.driftLifecycleB50,
      b44: rt.driftLifecycleB44,
      crashes: rt.resultCrashCount,
      hc: r.hardCrashes,
      lap: r.lap,
      finished: r.finished ? 1 : 0,
    });
  }
  if (r.finished) break;
}

// Write compact binary file:
// Header + triangles (2997 * 12 floats: ax,ay,az,bx,by,bz,cx,cy,cz,nx,ny,nz)
// + dense grid index [minCX..maxCX] x [minCY..maxCY] -> (offset, count) + flat triIdx array!
const gridW = maxCX - minCX + 1;
const gridH = maxCY - minCY + 1;
const cellOffsets = new Int32Array(gridW * gridH);
const cellCounts = new Int32Array(gridW * gridH);
const flatTris = new Int32Array(totalCellEntries);
let cursor = 0;
for (const c of cells) {
  const gi = (c.cy - minCY) * gridW + (c.cx - minCX);
  cellOffsets[gi] = cursor;
  cellCounts[gi] = c.list.length;
  for (const tid of c.list) flatTris[cursor++] = tid;
}

const triBuf = new Float32Array(w.surface.triangles.length * 12);
for (let i = 0; i < w.surface.triangles.length; i++) {
  const tr = w.surface.triangles[i];
  const o = i * 12;
  triBuf[o + 0] = tr.a.x; triBuf[o + 1] = tr.a.y; triBuf[o + 2] = tr.a.z;
  triBuf[o + 3] = tr.b.x; triBuf[o + 4] = tr.b.y; triBuf[o + 5] = tr.b.z;
  triBuf[o + 6] = tr.c.x; triBuf[o + 7] = tr.c.y; triBuf[o + 8] = tr.c.z;
  triBuf[o + 9] = tr.normal.x; triBuf[o + 10] = tr.normal.y; triBuf[o + 11] = tr.normal.z;
}

// Write track geometry binary
const header = new Int32Array([w.surface.triangles.length, minCX, minCY, gridW, gridH, totalCellEntries]);
const geoPath = path.join(OUT_DIR, 'village_R01_geo.bin');
const fd = fs.openSync(geoPath, 'w');
fs.writeSync(fd, Buffer.from(header.buffer));
fs.writeSync(fd, Buffer.from(triBuf.buffer));
fs.writeSync(fd, Buffer.from(cellOffsets.buffer));
fs.writeSync(fd, Buffer.from(cellCounts.buffer));
fs.writeSync(fd, Buffer.from(flatTris.buffer));
fs.closeSync(fd);

// Write scene metadata + initState + route + refChecks + WR00 ticks JSON
fs.writeFileSync(path.join(OUT_DIR, 'scene_1636.json'), JSON.stringify({
  trackLength: s.track.length,
  totalGap: s.track.totalGap,
  initState,
  routePts,
  refChecks,
}));
fs.writeFileSync(path.join(OUT_DIR, 'wr00_ticks.json'), JSON.stringify(wr00Ticks));

// Also write binary WR00 trace (refTrace: N * 9 floats) for fast loading in C++ solver
const rtBuf = new Float32Array(refTrace.length * 9);
for (let i = 0; i < refTrace.length; i++) {
  for (let j = 0; j < 9; j++) rtBuf[i * 9 + j] = refTrace[i][j];
}
fs.writeFileSync(path.join(OUT_DIR, 'wr00_trace.bin'), Buffer.from(rtBuf.buffer));

console.log(`Exported native scene to ${OUT_DIR}:`);
console.log(`  triangles=${w.surface.triangles.length}, grid=${gridW}x${gridH} (${cells.length} active cells, ${totalCellEntries} entries) -> ${fs.statSync(geoPath).size} bytes`);
console.log(`  routePts=${routePts.length}, refChecks=${refChecks.length}, wr00Ticks=${wr00Ticks.length}`);
console.log(`  initState pos=[${initState.pos.map(x=>x.toFixed(4)).join(',')}] susp=(${initState.suspensionSpring}, ${initState.suspensionPositiveDamping}, ${initState.suspensionNegativeDamping}) animClipMax=[${initState.animClipMax.join(',')}] visual=${JSON.stringify(initState.visual)}`);
