#!/usr/bin/env node
/**
 * Independent Official Node.js KartSim Verifier & Artifact Publisher for C++20 native breakthroughs.
 *
 * Replays any C++20 `.trajectory.json` through unmodified official `replayWr1636EdgeTicks`,
 * verifies completed=true, hardCrashes=0, autoResets=0, 0.000000m 2nd-pass parity,
 * and kartweb.app compatibility (`auditKartwebCompatibility`), then writes
 * `<outPrefix>.{json,trajectory.json,replay.json,ksv}`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { replayWr1636EdgeTicks, WR1636_VEHICLE_ID } from '../core/wr1636-runtime.mjs';
import { auditKartwebCompatibility, canonicalizeEdgeTicks, KARTWEB_MAX_EDGES_PER_TICK } from '../../../apps/training-lab/src/kartweb-export.mjs';

function fmtMs(ms) {
  const m = Math.floor(ms / 60000);
  const s = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
  return `${m}:${s}`;
}

async function main() {
  const inFile = process.argv[2];
  const outPrefix = process.argv[3];
  const label = process.argv[4] || 'C++20 Native 8ms';
  if (!inFile) {
    console.error('Usage: node --import ./apps/training-lab/src/bootstrap.mjs experiments/highway/native/verify-and-save-1636.mjs <in.trajectory.json> [outPrefix] [label]');
    process.exit(1);
  }
  const doc = JSON.parse(fs.readFileSync(inFile, 'utf8'));
  const rawEdgeTicksInput = doc.ticks.map((t, idx) => ({
    tick: t.tick ?? idx,
    edges: (t.edges || []).map(e => ({ action: e.action, down: !!e.down })),
  }));
  const edgeTicksInput = canonicalizeEdgeTicks(rawEdgeTicksInput);
  const maxEdgesRaw = rawEdgeTicksInput.reduce((m, r) => Math.max(m, r.edges.length), 0);
  const maxEdgesClean = edgeTicksInput.reduce((m, r) => Math.max(m, r.edges.length), 0);
  if (maxEdgesClean > KARTWEB_MAX_EDGES_PER_TICK) {
    throw new Error(`Edge count ${maxEdgesClean} exceeds kartweb.app limit (${KARTWEB_MAX_EDGES_PER_TICK})`);
  }
  console.log(`  Edges:      canonicalized max/tick ${maxEdgesRaw} -> ${maxEdgesClean} (kartweb limit <= ${KARTWEB_MAX_EDGES_PER_TICK})`);

  const verified = await replayWr1636EdgeTicks(edgeTicksInput, {
    vehicleId: WR1636_VEHICLE_ID,
    laps: 2,
    startOffset: 0,
    recordReplay: true,
    recordEdges: true,
    stopOnFinish: true,
  });
  const sum = verified.summary();
  console.log('=== Official Node.js KartSim Independent Verification ===');
  console.log(`  Input:      ${inFile} (C++20 claimed exact=${doc.exactFinishMs ?? 'n/a'}ms, fin=${doc.finishMs ?? 'n/a'})`);
  console.log(`  Completed:  ${sum.completed}`);
  console.log(`  Finish:     ${fmtMs(sum.finishMs)} (${sum.finishMs}ms | L1=${fmtMs(sum.lap1Ms)} / L2=${fmtMs(sum.lap2Ms)})`);
  console.log(`  Crashes:    hardCrashes=${sum.hardCrashes}, autoResets=${sum.autoResets ?? 0}, rawWallContacts=${sum.rawWallContacts}`);
  console.log(`  MaxSpeed:   ${(sum.maxSpeedKmh ?? 0).toFixed(1)} km/h`);

  if (!sum.completed || sum.hardCrashes > 0 || (sum.autoResets ?? 0) > 0) {
    throw new Error(`Verification FAILED: completed=${sum.completed} hc=${sum.hardCrashes} ar=${sum.autoResets}`);
  }

  const recorded = verified.getRecordedEdgeTicks();
  // summary() reports timing and contacts. Snapshot the actual body before replaying.
  const { x, y, z } = verified.vehicle.body.position;
  const re2 = await replayWr1636EdgeTicks(recorded, {
    vehicleId: WR1636_VEHICLE_ID,
    laps: 2,
    startOffset: 0,
    recordReplay: false,
    recordEdges: false,
    stopOnFinish: true,
  });
  const sum2 = re2.summary();
  const end = re2.vehicle.body.position;
  const posDiff = Math.hypot(end.x - x, end.y - y, end.z - z);
  console.log(`  2nd-Pass:   finishMs=${sum2.finishMs} (match=${sum2.finishMs === sum.finishMs}), endPosDiff=${posDiff.toFixed(6)}m`);
  for (const field of ['completed', 'finishMs', 'lap1Ms', 'hardCrashes', 'autoResets', 'rawWallContacts', 'chargerGrazes']) {
    if (sum2[field] !== sum[field]) {
      throw new Error(`Parity mismatch: ${field} ${sum2[field]} vs ${sum[field]}`);
    }
  }
  if (!Number.isFinite(posDiff) || posDiff > 1e-6) {
    throw new Error(`Parity mismatch: endPosDiff=${posDiff}`);
  }

  const replayJson = verified.buildWebReplayJson({
    label: `1636 ${label} (${fmtMs(sum.finishMs)})`,
  });
  const audit = auditKartwebCompatibility(replayJson);
  console.log(`  kartweb.app: eligible=${audit.eligible} level=${audit.level} | ${audit.headline}`);
  if (!audit.eligible) {
    throw new Error(`kartweb.app audit FAILED: ${audit.headline}`);
  }

  if (outPrefix) {
    fs.mkdirSync(path.dirname(outPrefix), { recursive: true });
    const trajDoc = {
      format: 'kartweb-trajectory-v1',
      vehicleId: WR1636_VEHICLE_ID,
      trackId: 'village_R01',
      laps: 2,
      speed: 7,
      dualBoostAuto: false,
      startOffset: 0,
      tickMs: 8,
      totalTicks: recorded.length,
      finishMs: sum.finishMs,
      exactFinishMs: doc.exactFinishMs ?? sum.finishMs,
      ticks: recorded.map(r => ({ tick: r.tick, timeMs: r.tick * 8, edges: r.edges })),
    };
    fs.writeFileSync(`${outPrefix}.trajectory.json`, JSON.stringify(trajDoc));
    fs.writeFileSync(`${outPrefix}.replay.json`, JSON.stringify(replayJson));
    fs.writeFileSync(`${outPrefix}.ksv`, verified.exportKsvBuffer({ playerName: `AI-1636-${sum.finishMs}` }));
    fs.writeFileSync(`${outPrefix}.json`, JSON.stringify({
      rank: 0,
      vehicleId: WR1636_VEHICLE_ID,
      vehicleName: 'Light Knight Xun',
      physicsProfile: 'stock-1636',
      source: 'cpp20-native-8ms',
      summary: {
        ...sum,
        exactFinishMs: +(doc.exactFinishMs ?? sum.finishMs),
        deltaVsWr00Ms: +((doc.exactFinishMs ?? sum.finishMs) - 90983.610).toFixed(3),
        parityEndPosDiffM: posDiff,
        kartwebEligible: audit.eligible,
      },
    }, null, 2));
    console.log(`\n💾 PUBLISHED VERIFIED 1636 ARTIFACTS: ${outPrefix}.{json,trajectory.json,replay.json,ksv}`);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
