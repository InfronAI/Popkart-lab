// Pure isomorphic helpers for kartweb.app (KartSim online) trajectory/KSV export
// and leaderboard compatibility auditing. Shared by Node HTTP endpoints and browser UI.
import { policyReplay } from '../public/controls.js';

export const KARTWEB_TRAJECTORY_FORMAT = 'kart-ai-live-trajectory-v1';
export const KARTWEB_MAX_EDGES_PER_TICK = 64;

function stepChordInput(st, action, down) {
  const s = { ...st };
  if (action === 0) {
    if (down) { s.rawSteer = 1; s.left = true; }
    else { s.left = false; s.rawSteer = s.right ? -1 : 0; }
  } else if (action === 1) {
    if (down) { s.rawSteer = -1; s.right = true; }
    else { s.right = false; s.rawSteer = s.left ? 1 : 0; }
  } else if (action === 4) {
    s.rawDrift = down;
    if (!down) s.started = false;
  } else {
    return s;
  }
  if (down) {
    if (s.rawDrift && s.rawSteer !== 0 && !s.started) {
      s.started = true;
      s.derived = true;
      s.activeOp = 1;
      s.triggered = true;
    }
  } else {
    s.derived = s.rawDrift;
    s.activeOp = -1;
  }
  return s;
}

function evalChordInput(start, seq) {
  let s = { ...start, activeOp: 0, triggered: false };
  for (let i = 0; i < seq.length; i++) s = stepChordInput(s, seq[i].action, seq[i].down);
  return s;
}

function sameChordInput(a, b) {
  return a.left === b.left && a.right === b.right && a.rawSteer === b.rawSteer
    && a.rawDrift === b.rawDrift && a.started === b.started
    && a.derived === b.derived && a.activeOp === b.activeOp && a.triggered === b.triggered;
}

/**
 * Losslessly canonicalize per-tick keyboard edges while preserving exact KartSim
 * `dispatchEdge` / `handleDriftChord` state-machine semantics (0.000000m parity).
 * Eliminates redundant duplicate/no-op edges so every tick stays well below
 * kartweb.app's 64-edge-per-frame validator limit.
 */
export function canonicalizeTickEdges(st, rawEdges) {
  if (!Array.isArray(rawEdges) || rawEdges.length === 0) return { st, edges: [] };
  const chord = [];
  const other = [];
  for (let i = 0; i < rawEdges.length; i++) {
    const e = rawEdges[i];
    if (!e || !Number.isInteger(e.action)) continue;
    const item = { action: e.action, down: Boolean(e.down) };
    if (item.action === 0 || item.action === 1 || item.action === 4) chord.push(item);
    else other.push(item);
  }
  const cleanOther = [];
  for (let i = 0; i < other.length; i++) {
    const e = other[i];
    const prev = cleanOther[cleanOther.length - 1];
    if (prev && prev.action === e.action && prev.down === e.down && e.action !== 5) continue;
    if ((e.action === 5 || e.action === 8) && !e.down && !(prev && prev.action === e.action && prev.down)) continue;
    cleanOther.push(e);
  }
  let cur = chord;
  const target = evalChordInput(st, chord);
  if (cur.length > 0) {
    // Fast pre-pass: collapse immediate consecutive duplicates in chord edges
    const dedup = [];
    for (let i = 0; i < cur.length; i++) {
      const prev = dedup[dedup.length - 1];
      if (prev && prev.action === cur[i].action && prev.down === cur[i].down) continue;
      dedup.push(cur[i]);
    }
    if (sameChordInput(evalChordInput(st, dedup), target)) cur = dedup;
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = cur.length - 1; i >= 0; i--) {
        const cand = cur.slice(0, i).concat(cur.slice(i + 1));
        if (sameChordInput(evalChordInput(st, cand), target)) {
          cur = cand;
          changed = true;
        }
      }
      if (!changed && cur.length > 6) {
        for (let i = cur.length - 2; i >= 0; i--) {
          const cand = cur.slice(0, i).concat(cur.slice(i + 2));
          if (sameChordInput(evalChordInput(st, cand), target)) {
            cur = cand;
            changed = true;
            break;
          }
        }
      }
    }
  }
  const nextSt = {
    left: target.left,
    right: target.right,
    rawSteer: target.rawSteer,
    rawDrift: target.rawDrift,
    started: target.started,
    derived: target.derived,
  };
  return { st: nextSt, edges: [...cleanOther, ...cur] };
}

export function canonicalizeEdgeTicks(edgeTicks) {
  let st = { left: false, right: false, rawSteer: 0, rawDrift: false, started: false, derived: false };
  return edgeTicks.map((row, idx) => {
    const res = canonicalizeTickEdges(st, row?.edges || []);
    st = res.st;
    return { ...row, tick: row?.tick ?? idx, edges: res.edges };
  });
}

// KartSim DrivingAction numeric enum (client/src/timeattack/driving-input.ts)
export const DRIVING_ACTION = Object.freeze({
  SteerLeft: 0,
  SteerRight: 1,
  Forward: 2,
  Reverse: 3,
  Drift: 4,
  UseItemOrBooster: 5,
  GaugeState: 8,
});

export const KNOWN_VEHICLE_NAMES = Object.freeze({
  373: 'Sharp Peak',
  1449: 'Subwoofer V1.',
  1587: 'Shadow Xun',
  1636: 'Light Knight Xun',
});

export function formatRaceTime(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null;
  const total = Math.round(ms);
  const mins = Math.floor(total / 60000);
  const secs = Math.floor((total % 60000) / 1000);
  const rem = total % 1000;
  return `${mins}:${String(secs).padStart(2, '0')}.${String(rem).padStart(3, '0')}`;
}

export function formatFilenameTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 'incomplete';
  const total = Math.round(ms);
  const mins = Math.floor(total / 60000);
  const secs = Math.floor((total % 60000) / 1000);
  const rem = total % 1000;
  return `${mins}m${String(secs).padStart(2, '0')}s${String(rem).padStart(3, '0')}`;
}

function sanitizeSlug(value) {
  return String(value || '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
}

/**
 * Build a clean, kartweb.app-friendly download filename, e.g.:
 *   village_R01_kart1636_1m31s296_neural-wr1636.trajectory.json
 *   village_R01_kart1636_1m31s296_neural-wr1636.ksv
 */
export function buildExportFilename(replay, suffix, tag = '') {
  const track = sanitizeSlug(replay?.signature?.trackId || 'track') || 'track';
  const kart = Number.isInteger(replay?.signature?.vehicleId) ? `kart${replay.signature.vehicleId}` : 'kart';
  const timeTag = replay?.result?.completed
    ? formatFilenameTime(replay.result.timeMs)
    : `seg-${formatFilenameTime(replay?.result?.timeMs)}`;
  const rawTag = tag || replay?.meta?.id || replay?.run?.phase || '';
  const cleanTag = sanitizeSlug(rawTag);
  const parts = [track, kart, timeTag, cleanTag].filter(Boolean);
  const cleanSuffix = suffix.startsWith('.') || suffix.startsWith('-') ? suffix : `.${suffix}`;
  return `${parts.join('_')}${cleanSuffix}`;
}

function hasCustomPhysicsPatch(replay) {
  const patch = replay?.physicsPatch;
  if (patch && typeof patch === 'object' && Object.keys(patch).length > 0) return true;
  const profile = String(replay?.physicsProfile || replay?.meta?.physicsProfile || '');
  if (profile && /(pet|fitted|garage|custom)/i.test(profile)) return true;
  return false;
}

/**
 * Audit whether a replay can be uploaded directly to kartweb.app leaderboard / ghost import.
 */
export function auditKartwebCompatibility(replay) {
  if (!replay) {
    return {
      level: 'blocked',
      eligible: false,
      canExportKsv: false,
      canExportTrajectory: false,
      canExportActions: false,
      headline: 'Replay Not Loaded',
      checks: [],
      warnings: ['Please Select an Experiment or Training Replay First.'],
    };
  }

  const posesOk = Array.isArray(replay.poses) && replay.poses.length >= 2;
  const trace = replay.controls;
  const hasEdgeTicks = Array.isArray(trace?.edgeTicks) && trace.edgeTicks.length > 0;
  const hasSamples = Boolean(trace?.complete && Array.isArray(trace?.samples) && trace.samples.length > 0);
  const isKsvOnly = trace?.source === 'ksv' || (!hasEdgeTicks && !hasSamples);
  const canExportTrajectory = hasEdgeTicks || hasSamples;
  const canExportActions = hasSamples;

  const completed = Boolean(replay.result?.completed);
  const laps = Number(replay.signature?.laps || 0);
  const startOffset = Number(trace?.startOffset || 0);
  const customPhysics = hasCustomPhysicsPatch(replay);
  const physicsProfile = replay.physicsProfile || replay.meta?.physicsProfile || (customPhysics ? 'custom' : 'stock');
  const tickMs = hasEdgeTicks ? (trace.tickMs || replay.signature?.tickMs || 8) : (replay.signature?.frameMs || 16);
  const sourceDualBoostAuto = typeof trace?.dualBoostAuto === 'boolean' ? trace.dualBoostAuto : !hasEdgeTicks;
  const autoResets = Number(replay.result?.autoResets || replay.result?.resets || 0);
  const hasAirWall = Boolean(trace?.airWall || replay.meta?.airWall || replay.physicsPatch?.airWall);

  const checks = [];
  const warnings = [];

  if (completed) checks.push(`Full Finish ${formatRaceTime(replay.result?.timeMs) || ''}`.trim());
  else warnings.push('Finish Line Not Crossed, Cannot Be Counted for kartweb.app Finish Score');

  if (customPhysics) {
    warnings.push(`Includes Non-Native Physics Configuration (${physicsProfile}), AI Leaderboard Ignores Modification Parameters (race.build) and Runs as Stock Unmodified Car, Uploading Will Cause Deviation`);
  } else {
    checks.push(`${physicsProfile} Stock Unmodified Car`);
  }

  if (sourceDualBoostAuto) {
    warnings.push('Automatic double boost was enabled during training. The leaderboard disables it, so boost timing may differ.');
  } else {
    checks.push('Disable Auto Dual Boost (Explicit Keypress)');
  }

  if (autoResets > 0 || hasAirWall) {
    const assists = [hasAirWall && 'air wall', autoResets > 0 && `${autoResets} automatic reset(s)`].filter(Boolean);
    warnings.push(`The official game does not support these assists: ${assists.join(' and ')}. The racing line may change.`);
  } else {
    checks.push('No Air Wall / No Auto Reset');
  }

  if (Math.abs(startOffset) > 1e-6) {
    warnings.push(`Start Lateral Offset ${startOffset}m, kartweb.app Time Trial Fixed at 0m Center Start Position`);
  } else {
    checks.push('0m Standard Start Position');
  }

  if (laps && laps !== 2) {
    warnings.push(`Current is ${laps} Lap Record (Standard Time Trial Usually 2 Laps)`);
  }

  if (hasEdgeTicks) {
    checks.push(`${tickMs}ms Native Lossless Edge Flow`);
  } else if (hasSamples) {
    checks.push(`${tickMs}ms Key Interval Conversion`);
  } else if (isKsvOnly) {
    warnings.push('KSV Contains Only Spatial Pose, No Raw Key Edge, Only Supports .ksv Export (Does Not Support AI Leaderboard Trajectory JSON Replay Submission)');
  }

  const eligible = completed && !customPhysics && !sourceDualBoostAuto && autoResets === 0 && !hasAirWall
    && Math.abs(startOffset) <= 1e-6 && (!laps || laps === 2) && canExportTrajectory;
  let level = 'ready';
  let headline = '';

  const vehicleId = Number(replay.signature?.vehicleId) || 1636;
  const vehicleName = replay.meta?.vehicleName || KNOWN_VEHICLE_NAMES[vehicleId] || `Kart ${vehicleId}`;
  const lobbyHint = `In the kartweb.app AI lobby, choose ${vehicleName} (${vehicleId}) in stock configuration and select Village Highway, ${laps || 2} laps, solo. Lobby settings override the JSON vehicle selection.`;

  if (!posesOk && !canExportTrajectory) {
    level = 'blocked';
    headline = 'Replay Lacks Pose and Key Data, Cannot Export';
  } else if (eligible && hasEdgeTicks) {
    level = 'ready';
    headline = `Can Be Uploaded Directly to kartweb.app AI Leaderboard (${checks.join(' · ')}) | ${lobbyHint}`;
  } else if (eligible && canExportTrajectory) {
    level = 'ready';
    headline = `Can Export and Upload to kartweb.app AI Leaderboard (${checks.join(' · ')}, Subject to Browser Actual Run) |${lobbyHint}`;
  } else {
    level = 'warn';
    headline = `For Local Analysis / Video Replay Only:${warnings[0] || 'Does Not Meet kartweb.app AI Leaderboard Conditions'}`;
  }

  return {
    level,
    eligible,
    canExportKsv: posesOk,
    canExportTrajectory,
    canExportActions,
    hasLosslessEdges: hasEdgeTicks,
    dualBoostAuto: sourceDualBoostAuto,
    autoResets,
    hasAirWall,
    physicsProfile,
    tickMs,
    headline,
    checks,
    warnings,
  };
}

function actionMaskToHeld(replay, trace, actionId) {
  const held = { left: false, right: false, forward: false, reverse: false, drift: false, boost: false, exceed: false };
  const isBitmask = Boolean(
    trace.keyBits ||
    replay?.signature?.action?.startsWith('human-keymask') ||
    trace.source?.startsWith('video-hud')
  );
  if (isBitmask && Number.isInteger(actionId)) {
    held.forward = Boolean(actionId & 1);
    held.reverse = Boolean(actionId & 2);
    held.left = Boolean(actionId & 4);
    held.right = Boolean(actionId & 8);
    held.drift = Boolean(actionId & 16);
    held.boost = Boolean(actionId & 32);
    held.exceed = Boolean(actionId & 64);
    return held;
  }
  const def = trace.definitions?.[actionId];
  if (!def) return held;
  const dir = def.keySteer ?? def.steer ?? 0;
  held.forward = Boolean(def.forward);
  held.reverse = Boolean(def.reverse);
  held.left = dir < 0;
  held.right = dir > 0;
  held.drift = Boolean(def.drift);
  held.boost = Boolean(def.boost);
  held.exceed = Boolean(def.exceed);
  return held;
}

function ticksFromLosslessEdges(trace, durationMs) {
  const tickMs = trace.tickMs || 8;
  const byTick = new Map();
  let maxSparseTick = -1;
  for (const row of trace.edgeTicks) {
    if (!row || !Number.isInteger(row.tick)) continue;
    byTick.set(row.tick, row.edges || []);
    if (row.tick > maxSparseTick) maxSparseTick = row.tick;
  }
  const totalTicks = Math.max(
    Number.isInteger(trace.totalTicks) ? trace.totalTicks : 0,
    Math.ceil(durationMs / tickMs),
    maxSparseTick + 1,
  );
  const ticks = new Array(totalTicks);
  let chordSt = { left: false, right: false, rawSteer: 0, rawDrift: false, started: false, derived: false };
  for (let i = 0; i < totalTicks; i++) {
    const raw = byTick.get(i);
    const { st, edges } = raw && raw.length
      ? canonicalizeTickEdges(chordSt, raw)
      : { st: chordSt, edges: [] };
    chordSt = st;
    ticks[i] = {
      tick: i,
      timeMs: i * tickMs,
      edges,
    };
  }
  return { tickMs, totalTicks, ticks };
}

function ticksFromSamples(replay, trace, durationMs) {
  const normalized = policyReplay(replay);
  const nTrace = normalized.controls;
  const tickMs = Number(normalized.signature?.frameMs) || 16;
  const totalTicks = Math.max(1, Math.ceil(durationMs / tickMs));
  const samples = nTrace.samples;
  const ticks = new Array(totalTicks);

  // Index explicit commands at their timestamps so short-boost forward taps inside an interval are preserved
  const cmdByTick = new Map();
  if (Array.isArray(nTrace.commands)) {
    for (const cmd of nTrace.commands) {
      if (!cmd || !Number.isFinite(cmd.timeMs)) continue;
      const tIdx = Math.max(0, Math.min(totalTicks - 1, Math.round(cmd.timeMs / tickMs)));
      if (!cmdByTick.has(tIdx)) cmdByTick.set(tIdx, []);
      cmdByTick.get(tIdx).push(cmd);
    }
  }

  let sampleIdx = 0;
  let prev = { left: false, right: false, forward: false, reverse: false, drift: false, boost: false, exceed: false };

  for (let i = 0; i < totalTicks; i++) {
    const timeMs = i * tickMs;
    while (sampleIdx + 1 < samples.length && samples[sampleIdx][1] <= timeMs) sampleIdx++;
    const s = samples[sampleIdx];
    const inRange = s && timeMs >= s[0] && timeMs < s[1];
    const cur = inRange ? actionMaskToHeld(normalized, nTrace, s[2]) : {
      left: false, right: false, forward: false, reverse: false, drift: false, boost: false, exceed: false,
    };

    const edges = [];
    if (cur.left !== prev.left) edges.push({ action: DRIVING_ACTION.SteerLeft, down: cur.left });
    if (cur.right !== prev.right) edges.push({ action: DRIVING_ACTION.SteerRight, down: cur.right });
    if (cur.forward !== prev.forward) {
      edges.push({ action: DRIVING_ACTION.Forward, down: cur.forward });
    } else if (cur.forward && cmdByTick.has(i)) {
      // Preserve within-tick forward tap (e.g., short-boost release+press) when forward stayed logically held
      const cmds = cmdByTick.get(i);
      const hadUp = cmds.some(c => c.kind === 'forward-up');
      const hadDown = cmds.some(c => c.kind === 'forward-down');
      if (hadUp && hadDown) {
        edges.push({ action: DRIVING_ACTION.Forward, down: false }, { action: DRIVING_ACTION.Forward, down: true });
      }
    }
    if (cur.reverse !== prev.reverse) edges.push({ action: DRIVING_ACTION.Reverse, down: cur.reverse });
    if (cur.drift !== prev.drift) edges.push({ action: DRIVING_ACTION.Drift, down: cur.drift });
    if (cur.boost && !prev.boost) {
      edges.push({ action: DRIVING_ACTION.UseItemOrBooster, down: true }, { action: DRIVING_ACTION.UseItemOrBooster, down: false });
    }
    if (cur.exceed && !prev.exceed) {
      edges.push({ action: DRIVING_ACTION.GaugeState, down: true }, { action: DRIVING_ACTION.GaugeState, down: false });
    }

    ticks[i] = { tick: i, timeMs, edges };
    prev = cur;
  }

  return { tickMs, totalTicks, ticks };
}

/**
 * Convert any Popkart-lab replay JSON into a standard `kart-ai-live-trajectory-v1` document
 * compatible with kartweb.app / KartSim AI replay verification.
 */
export function buildKartwebTrajectory(replay, { generator = 'popkart-lab', context = null } = {}) {
  const trace = replay?.controls;
  const hasEdgeTicks = Array.isArray(trace?.edgeTicks) && trace.edgeTicks.length > 0;
  const hasSamples = Boolean(trace?.complete && Array.isArray(trace?.samples) && trace.samples.length > 0);
  if (!hasEdgeTicks && !hasSamples) {
    throw new Error('This Replay Lacks Complete Key Edge or Operation Records, Cannot Export kartweb.app Trajectory JSON.');
  }

  const durationMs = Number(replay.result?.timeMs) || 0;
  const { tickMs, totalTicks, ticks } = hasEdgeTicks
    ? ticksFromLosslessEdges(trace, durationMs)
    : ticksFromSamples(replay, trace, durationMs);

  const trackId = replay.signature?.trackId || 'village_R01';
  const vehicleId = Number(replay.signature?.vehicleId) || 1636;
  const laps = Number(replay.signature?.laps) || 2;
  const speed = Number(replay.signature?.speed) || 7;
  const sourceDualBoostAuto = typeof trace.dualBoostAuto === 'boolean' ? trace.dualBoostAuto : !hasEdgeTicks;
  // kartweb.app AI leaderboard mandates dualBoostAuto: false (all dual boosts as explicit key events)
  const dualBoostAuto = false;
  const vehicleName = replay.meta?.vehicleName || KNOWN_VEHICLE_NAMES[vehicleId] || `Kart ${vehicleId}`;

  const maxSpeedKmh = Number.isFinite(replay.result?.maxSpeedKmh)
    ? replay.result.maxSpeedKmh
    : Array.isArray(replay.frames) && replay.frames.length
      ? Math.round(Math.max(...replay.frames.map(f => Number(f[4]) || 0)) * 10) / 10
      : null;

  const audit = auditKartwebCompatibility(replay);

  return {
    format: KARTWEB_TRAJECTORY_FORMAT,
    timing: {
      tickMs,
      totalTicks,
      durationMs,
    },
    conversion: {
      sourceConfiguration: {
        region: 'CN Server',
        resourceVersion: 'p3553',
        track: trackId,
        kart: vehicleId,
        speed,
        personalNitro: true,
        startSlot: 0,
      },
      dualBoostAuto,
      sourceDualBoostAuto,
      decisionMs: tickMs,
      generator,
      losslessEdgeStream: hasEdgeTicks,
      physicsProfile: audit.physicsProfile,
      startOffset: Number(trace.startOffset || 0),
      autoResets: audit.autoResets,
      airWall: audit.hasAirWall,
      kartwebEligible: audit.eligible,
      ...(context ? { context } : {}),
    },
    race: {
      trackId,
      laps,
      dualBoostAuto,
      kart: {
        itemId: vehicleId,
        name: vehicleName,
      },
    },
    summary: {
      completed: Boolean(replay.result?.completed),
      finishMs: replay.result?.completed ? durationMs : null,
      finishTime: replay.result?.completed ? formatRaceTime(durationMs) : null,
      lap1Ms: replay.result?.lap1Ms ?? null,
      lap2Ms: replay.result?.lap2Ms ?? null,
      cr: replay.result?.collisions ?? 0,
      nonChgCr: replay.result?.collisions ?? 0,
      grz: replay.result?.chargerGrazes ?? 0,
      maxV: maxSpeedKmh,
    },
    ticks,
  };
}
