import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  extractStructuredActionsFromSnapshot,
  replayWr1636EdgeTicks,
  replayWr1636StructuredActions,
  WR1636_VEHICLE_ID,
  WR1636_TICK_MS,
} from '../core/wr1636-runtime.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REFS_DIR = path.resolve(__dirname, '../references/world-records');
const DEFAULT_OUT = path.resolve(process.cwd(), 'results/wr-1636');

function formatTime(ms) {
  if (!Number.isFinite(ms)) return 'DNF';
  const m = Math.floor(ms / 60000);
  const s = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
  return `${m}:${s}`;
}

function slugTime(ms) {
  const m = Math.floor(ms / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const rem = Math.round(ms % 1000);
  return `${m}m${String(s).padStart(2, '0')}s${String(rem).padStart(3, '0')}`;
}

async function main() {
  const outDir = process.argv[2] ? path.resolve(process.cwd(), process.argv[2]) : DEFAULT_OUT;
  fs.mkdirSync(outDir, { recursive: true });

  const manifest = {
    generatedAt: new Date().toISOString(),
    vehicleId: WR1636_VEHICLE_ID,
    vehicleName: 'Light Knight Xun',
    trackId: 'village_R01',
    physicsProfile: 'stock-1636',
    tickMs: WR1636_TICK_MS,
    teachers: [],
  };

  for (let i = 1; i <= 10; i++) {
    const dir = path.join(REFS_DIR, String(i));
    const files = fs.readdirSync(dir);
    const snapFile = files.find(f => f.endsWith('.json'));
    const ksvFile = files.find(f => f.endsWith('.ksv'));
    if (!snapFile) continue;

    const snap = JSON.parse(fs.readFileSync(path.join(dir, snapFile), 'utf8'));
    const actions = extractStructuredActionsFromSnapshot(snap);
    const saveFullReplay = i === 1 || i === 2 || i === 10;

    // 1. Replay raw snapshot edges
    const sRaw = await replayWr1636EdgeTicks(snap.ticks, { recordReplay: false, stopOnFinish: false });
    // 2. Independently replay canonical structured actions
    const sStruct = await replayWr1636StructuredActions(actions, { recordReplay: saveFullReplay, stopOnFinish: false });

    const endPosDiffM = Math.hypot(
      sRaw.vehicle.body.position.x - sStruct.vehicle.body.position.x,
      sRaw.vehicle.body.position.y - sStruct.vehicle.body.position.y,
      sRaw.vehicle.body.position.z - sStruct.vehicle.body.position.z,
    );
    if (endPosDiffM > 1e-6) {
      throw new Error(`WR #${i} structured action parity mismatch: ${endPosDiffM}m`);
    }

    const sum = sStruct.summary();
    const id = `wr${String(i).padStart(2, '0')}-${slugTime(sum.finishMs)}-stock1636`;
    const jsonPath = path.join(outDir, `${id}.json`);
    const replayPath = saveFullReplay ? path.join(outDir, `${id}.replay.json`) : null;
    const ksvPath = saveFullReplay ? path.join(outDir, `${id}.ksv`) : null;

    // Compact packed structured actions: [steerMode, driftHeld, shortBoostTap, boostPulse, exPulse]
    const packedActions = actions.map(a => [a.steerMode, a.driftHeld, a.shortBoostTap, a.boostPulse, a.exPulse]);

    const record = {
      id,
      rank: i,
      sourceSnapshot: `experiments/highway/references/world-records/${i}/${snapFile}`,
      sourceKsv: ksvFile ? `experiments/highway/references/world-records/${i}/${ksvFile}` : null,
      vehicleId: WR1636_VEHICLE_ID,
      vehicleName: 'Light Knight Xun',
      trackId: 'village_R01',
      physicsProfile: 'stock-1636',
      tickMs: WR1636_TICK_MS,
      summary: {
        ...sum,
        finishTime: formatTime(sum.finishMs),
        parityEndPosDiffM: +endPosDiffM.toFixed(6),
        sourceExpectedFinishMs: snap.summary?.finishMs ?? null,
      },
      actionFormat: ['steerMode(0..4)', 'driftHeld(0..1)', 'shortBoostTap(0..1)', 'boostPulse(0..1)', 'exPulse(0..1)'],
      totalTicks: packedActions.length,
      packedActions,
    };

    fs.writeFileSync(jsonPath, JSON.stringify(record));

    if (saveFullReplay) {
      const replayJson = sStruct.buildWebReplayJson({
        id,
        label: `1636 World Record Golden Teacher #.${i} (${formatTime(sum.finishMs)})`,
        kind: 'wr1636-golden',
        sourceSnapshot: record.sourceSnapshot,
        parityEndPosDiffM: +endPosDiffM.toFixed(6),
      });
      fs.writeFileSync(replayPath, JSON.stringify(replayJson));
      const ksvBuf = sStruct.exportKsvBuffer();
      fs.writeFileSync(ksvPath, ksvBuf);
    }

    manifest.teachers.push({
      id,
      rank: i,
      finishMs: sum.finishMs,
      finishTime: formatTime(sum.finishMs),
      lap1Ms: sum.lap1Ms,
      lap2Ms: sum.lap2Ms,
      hardCrashes: sum.hardCrashes,
      chargerGrazes: sum.chargerGrazes,
      rawWallContacts: sum.rawWallContacts,
      maxSpeedKmh: sum.maxSpeedKmh,
      parityEndPosDiffM: +endPosDiffM.toFixed(6),
      jsonFile: `${id}.json`,
      replayFile: saveFullReplay ? `${id}.replay.json` : null,
      ksvFile: saveFullReplay ? `${id}.ksv` : null,
    });

    console.log(
      `[OK] ${id} | ${formatTime(sum.finishMs)} (L1 ${formatTime(sum.lap1Ms)} / L2 ${formatTime(sum.lap2Ms)})`
      + ` | hardCr=${sum.hardCrashes} grz=${sum.chargerGrazes} | maxV=${sum.maxSpeedKmh}`
      + ` | parity=${endPosDiffM.toFixed(6)}m${saveFullReplay ? ' [+replay+ksv]' : ''}`,
    );
  }

  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`\nWrote ${manifest.teachers.length} verified 1636 golden teachers to ${outDir}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
