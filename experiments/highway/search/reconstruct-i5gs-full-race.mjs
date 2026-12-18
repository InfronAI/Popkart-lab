import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createFastSim, buildReferenceProfile } from '../core/i5gs-teacher-solver.mjs';

const LAP = 3771.540423281951;

const OPENING_STAGES = [
  { id: 'lap1-0200', station: 200, trimHint: 0, posWeight: 10, requireStock: 1, stockWeight: 520 },
  { id: 'lap1-0405', station: 405, trimHint: 28, posWeight: 12, requireStock: 1, stockWeight: 520 },
  { id: 'lap1-0730', station: 730, trimHint: 36, posWeight: 14, requireStock: 1, stockWeight: 560 },
  { id: 'lap1-0980', station: 980, trimHint: 36, posWeight: 14, requireStock: 1, stockWeight: 600 },
  { id: 'lap1-1205', station: 1205, trimHint: 36, posWeight: 15, requireStock: 1, stockWeight: 600 },
];

const DEFAULT_STAGES = [
  // Lap 1 refined from Bend 4 (1205m, 96.32%) through Lap 1 Finish (3771.5m) with continuous bridge nitro banking!
  { id: 'lap1-1400', station: 1400, trimHint: 38, posWeight: 17, requireStock: 1, stockWeight: 600 },
  { id: 'lap1-1725', station: 1725, trimHint: 42, posWeight: 15, requireStock: 1, stockWeight: 650 },
  { id: 'lap1-2090', station: 2090, trimHint: 36, posWeight: 14, requireStock: 2, stockWeight: 1200, slipWeight: 1.5, beamBoost: 12 },
  { id: 'lap1-2430', station: 2430, trimHint: 14, minTrim: 4, maxTrim: 24, posWeight: 14, requireStock: 0, stockWeight: 520 },
  { id: 'lap1-2750', station: 2750, trimHint: 36, posWeight: 14, requireStock: 1, stockWeight: 680 },
  { id: 'lap1-3050', station: 3050, trimHint: 36, posWeight: 15, requireStock: 1, stockWeight: 680 },
  { id: 'lap1-3380', station: 3380, trimHint: 52, posWeight: 14, requireStock: 1, stockWeight: 550, maxSlip: 96, slipWeight: 2.2, lagWeight: 1.1, lookahead: 10, beamBoost: 10 },
  { id: 'lap1-finish', station: Math.round(LAP * 10) / 10, trimHint: 36, posWeight: 14, requireStock: 1, stockWeight: 600 },

  // Lap 2 full lap (3771.5m -> 7543.1m Finish!) with continuous bridge nitro banking & hairpin tuning
  { id: 'lap2-4177', station: Math.round(LAP + 405), trimHint: 32, posWeight: 14, requireStock: 1, stockWeight: 600 },
  { id: 'lap2-4502', station: Math.round(LAP + 730), trimHint: 36, posWeight: 14, requireStock: 0, stockWeight: 520 },
  { id: 'lap2-4752', station: Math.round(LAP + 980), trimHint: 48, minTrim: 38, maxTrim: 80, posWeight: 14, requireStock: 1, stockWeight: 600, slipWeight: 1.6, lookahead: 8, beamBoost: 8 },
  { id: 'lap2-5172', station: Math.round(LAP + 1400), trimHint: 42, posWeight: 16, requireStock: 1, stockWeight: 600, slipWeight: 1.3, beamBoost: 8 },
  { id: 'lap2-5497', station: Math.round(LAP + 1725), trimHint: 45, posWeight: 15, requireStock: 1, stockWeight: 650 },
  { id: 'lap2-5862', station: Math.round(LAP + 2090), trimHint: 36, posWeight: 14, requireStock: 2, stockWeight: 1200, slipWeight: 1.5, beamBoost: 12 },
  { id: 'lap2-6202', station: Math.round(LAP + 2430), trimHint: 14, minTrim: 4, maxTrim: 24, posWeight: 14, requireStock: 0, stockWeight: 520 },
  { id: 'lap2-6522', station: Math.round(LAP + 2750), trimHint: 36, posWeight: 14, requireStock: 1, stockWeight: 680 },
  { id: 'lap2-6822', station: Math.round(LAP + 3050), trimHint: 36, posWeight: 15, requireStock: 1, stockWeight: 680 },
  { id: 'lap2-7152', station: Math.round(LAP + 3380), trimHint: 52, posWeight: 14, requireStock: 1, stockWeight: 550, maxSlip: 96, slipWeight: 2.2, lagWeight: 1.1, lookahead: 10, beamBoost: 10 },
  { id: 'full-2laps-finish', station: Math.round(LAP * 2 * 10) / 10, trimHint: 36, posWeight: 14, requireStock: 0, stockWeight: 520 },
];

function parseArgs(argv) {
  const opts = {
    vehicleId: 1587,
    refSource: 'i5gs',
    dualAuto: true,
    seed: 'results/i5gs/teacher-v2/bend1234-pet800.json',
    outDir: 'results/i5gs/teacher-v2',
    profile: 'pet800',
    beam: 44,
    step: 6,
    polish: 6,
    workers: 8,
    maxSlip: 84,
    untilStation: Infinity,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const v = argv[++i];
    if (a === '--seed') opts.seed = v;
    else if (a === '--vehicle') opts.vehicleId = Number(v);
    else if (a === '--ref') opts.refSource = v;
    else if (a === '--dual-auto') opts.dualAuto = v !== 'false';
    else if (a === '--out-dir') opts.outDir = v;
    else if (a === '--profile') opts.profile = v;
    else if (a === '--beam') opts.beam = Number(v);
    else if (a === '--step') opts.step = Number(v);
    else if (a === '--polish') opts.polish = Number(v);
    else if (a === '--workers') opts.workers = Number(v);
    else if (a === '--max-slip') opts.maxSlip = Number(v);
    else if (a === '--until') opts.untilStation = Number(v);
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

/** Pick an optimal prefix-trim where the vehicle is cleanly on-line and slip-aligned. */
function chooseSmartTrim(sim, prefixFile, targetStation, fallbackTrim, minTrim = 18, maxTrim = 130, refSource = 'i5gs') {
  const data = JSON.parse(readFileSync(prefixFile, 'utf8'));
  const keys = data.keys.slice(0, data.gateTick || data.keys.length);
  const ref = buildReferenceProfile(sim.road, targetStation, { refSource });
  const res = sim.runSequence(keys, { startOffset: data.startOffset ?? 0, captureTrace: true });
  const trace = res.trace;
  const total = trace.length;
  let hint = 0;
  const projs = new Array(total);
  for (let i = 0; i < total; i++) {
    const p = ref.projectMonotonic(trace[i].x, trace[i].z, hint);
    projs[i] = p;
    hint = p.idx;
  }

  // Pick the cleanest on-line & slip-aligned handoff point in [minTrim, maxTrim]
  let bestTick = Math.max(0, total - fallbackTrim);
  let bestCost = Infinity;
  const lo = Math.max(0, total - maxTrim);
  const hi = Math.max(0, total - minTrim);
  for (let i = hi; i >= lo; i--) {
    const s = trace[i];
    const p = projs[i];
    const slipGap = Math.abs(s.slipDeg - p.point.slipDeg);
    const cost = p.dist * 3.2 + slipGap * 0.55 + (total - i) * 0.04;
    if (cost < bestCost) {
      bestCost = cost;
      bestTick = i;
    }
  }
  const s = trace[bestTick], p = projs[bestTick];
  return { trim: total - bestTick, dist: p.dist, slipGap: Math.abs(s.slipDeg - p.point.slipDeg), arc: p.arc, kph: s.kph };
}

function isValidStageOutput(file) {
  if (!existsSync(file)) return false;
  try {
    const d = JSON.parse(readFileSync(file, 'utf8'));
    return Boolean(d?.fidelity?.finished && d.fidelity.crashes === 0 && Array.isArray(d.keys) && d.keys.length > 0);
  } catch {
    return false;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const sim = await createFastSim({ vehicleId: opts.vehicleId, profile: opts.profile, dualAuto: opts.dualAuto });
  let prevFile = opts.seed === 'none' ? null : opts.seed;
  const allStages = prevFile ? DEFAULT_STAGES : [...OPENING_STAGES, ...DEFAULT_STAGES];
  const stages = allStages.filter(s => s.station <= opts.untilStation + 1);

  console.log(`=== Full 2-Lap Reconstruction (${stages.length} stages, kart=${opts.vehicleId}, ref=${opts.refSource}, profile=${opts.profile}, dualAuto=${opts.dualAuto}) ===`);
  for (const stage of stages) {
    const outFile = path.join(opts.outDir, `${stage.id}-${opts.profile}.json`);
    if (isValidStageOutput(outFile)) {
      const existing = JSON.parse(readFileSync(outFile, 'utf8'));
      console.log(`[SKIP DONE] ${stage.id} (${stage.station}m) -> ${existing.fidelity.timeMs.toFixed(1)}ms (${existing.fidelity.timeRatioPct.toFixed(2)}%, crashes=0)`);
      prevFile = outFile;
      continue;
    }

    const smart = prevFile
      ? chooseSmartTrim(sim, prevFile, stage.station, stage.trimHint, stage.minTrim ?? 18, stage.maxTrim ?? Math.max(130, stage.trimHint + 25), opts.refSource)
      : { trim: 0, dist: 0, slipGap: 0, arc: 0, kph: 0 };
    const baseBeam = opts.beam + (stage.beamBoost ?? 0);
    const attempts = prevFile ? [
      { trim: smart.trim, beam: baseBeam, posWeight: stage.posWeight, polish: opts.polish },
      { trim: Math.min(stage.maxTrim ? stage.maxTrim + 24 : 180, smart.trim + 48), beam: Math.max(56, baseBeam + 12), posWeight: stage.posWeight + 3, polish: opts.polish },
      { trim: Math.min(stage.maxTrim ? stage.maxTrim + 48 : 240, smart.trim + 96), beam: Math.max(64, baseBeam + 20), posWeight: stage.posWeight + 5, polish: Math.max(4, opts.polish - 2) },
    ] : [
      { trim: 0, beam: baseBeam, posWeight: stage.posWeight, polish: opts.polish },
      { trim: 0, beam: baseBeam + 16, posWeight: stage.posWeight + 3, polish: opts.polish },
    ];

    let succeeded = false;
    for (let a = 0; a < attempts.length; a++) {
      const cfg = attempts[a];
      console.log(`\n>>> [STAGE ${stage.id} -> ${stage.station}m] attempt ${a + 1}/${attempts.length} | prefix=${prevFile ? path.basename(prevFile) : 'START'} trim=${cfg.trim} (handoff dist=${smart.dist.toFixed(2)}m slipGap=${smart.slipGap.toFixed(0)}° kph=${smart.kph.toFixed(1)}) beam=${cfg.beam} posW=${cfg.posWeight} reqStk=${stage.requireStock}`);
      const args = [
        'bin/lab.mjs', 'reconstruct-i5gs-teacher', outFile,
        '--vehicle', String(opts.vehicleId),
        '--ref', opts.refSource,
        '--dual-auto', String(opts.dualAuto),
        '--end-station', String(stage.station),
        '--profile', opts.profile,
        '--beam', String(cfg.beam),
        '--step', String(opts.step),
        '--polish', String(cfg.polish),
        '--pos-weight', String(cfg.posWeight),
        '--require-stock', String(stage.requireStock),
        '--stock-weight', String(stage.stockWeight ?? 480),
        '--max-slip', String(stage.maxSlip ?? opts.maxSlip),
        '--workers', String(opts.workers),
      ];
      if (prevFile) {
        args.push('--prefix', prevFile, '--prefix-trim', String(cfg.trim));
      }
      if (stage.slipWeight !== undefined) args.push('--slip-weight', String(stage.slipWeight));
      if (stage.lagWeight !== undefined) args.push('--lag-weight', String(stage.lagWeight));
      if (stage.lookahead !== undefined) args.push('--lookahead', String(stage.lookahead));
      try {
        execFileSync(process.execPath, args, { stdio: 'inherit' });
        if (isValidStageOutput(outFile)) {
          const done = JSON.parse(readFileSync(outFile, 'utf8'));
          console.log(`[STAGE OK] ${stage.id}: time=${done.fidelity.timeMs.toFixed(1)}ms (${done.fidelity.timeRatioPct.toFixed(2)}%) exitKph=${done.fidelity.exitKph.toFixed(1)} exitStk=${done.fidelity.exitStock} g=${(done.fidelity.exitGauge * 100).toFixed(0)}% posRmse=${done.fidelity.posRmse.toFixed(2)}m slipCorr=${done.fidelity.slipCorr.toFixed(3)} nitroAlign=${(done.fidelity.nitroAlign * 100).toFixed(1)}%`);
          prevFile = outFile;
          succeeded = true;
          break;
        }
      } catch (err) {
        console.error(`[STAGE RETRY] ${stage.id} attempt ${a + 1} failed: ${err.message}`);
      }
    }
    if (!succeeded) {
      throw new Error(`Stage ${stage.id} (${stage.station}m) failed after ${attempts.length} attempts.`);
    }
  }
  console.log(`\n=== ALL ${stages.length} STAGES COMPLETED! Final output: ${prevFile} ===`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
