import { atTime } from '../../public/controls.js';
import { frameInterval } from './frames.js';

const effectRuns = new WeakMap();
const ksvStates = [0, 3, 4, 2, 18, 13, 14, 1];
const boostKinds = { 1: 'start', 2: 'drift', 3: 'nitro', 4: 'team', 5: 'nitro', 6: 'nitro',
  8: 'nitro', 9: 'team', 10: 'dual', 12: 'play', 13: 'pad', 14: 'jump', 17: 'play', 18: 'play',
  19: 'play' };
const nitroKinds = new Set(['nitro', 'team', 'dual']);
export const effectLabels = {
  nitro: 'Nitro Boost',
  team: 'Team Nitro',
  dual: 'Dual Acceleration',
  drift: 'Drift Mini-Boost',
  start: 'Start Boost',
  play: 'Boost Injection',
  pad: 'Boost Pad',
  jump: 'Jump Boost',
};
// Use the recorded physics state at the matched tick, even when a spent can
// is already gone from inventory and its spray is still running.
export function modelNitroLabel(run, time) {
  const stock = run.nitroInventory?.[atTime(run.nitroInventory, time)]?.[1];
  const state = run.boosterStates?.[atTime(run.boosterStates, time)]?.[1];
  const kind = boostKinds[state];
  const readings = [];
  if (Number.isInteger(stock) && stock >= 0) readings.push(stock + (stock === 1 ? ' can' : ' cans'));
  if (nitroKinds.has(kind)) readings.push(kind === 'dual' ? 'double boost' : effectLabels[kind].toLowerCase());
  else if (state === 0 || kind) readings.push('no nitro boost');
  return readings.length ? 'Model ' + readings.join(', ') : '';
}

export const effectPreviewTime = ([start, end]) => start + Math.min(350, Math.max(0, end - start - 1), Math.round((end - start) / 2));

function videoShortBoosts(cues) {
  return (cues.nonStockBoosts ?? []).filter(([, , state]) => state === 2).map(([start, end]) => [start, end]);
}

export function driveEffectRanges(run) {
  const timeline = effectTimeline(run);
  const end = run.result?.timeMs ?? run.poses?.at(-1)?.[0] ?? 0;
  function ranges(edges, isActive) {
    const spans = [];
    let start = null;
    for (const [time, state] of edges ?? []) {
      if (isActive(state)) start ??= time;
      else if (start !== null) {
        if (time > start) spans.push([start, time]);
        start = null;
      }
    }
    if (start !== null && start <= end) spans.push([start, end]);
    return spans;
  }
  const dual = ranges(timeline?.states, kind => kind === 'dual');
  const exceed = ranges(timeline?.exceed, Boolean);
  if (run.videoCues) return { exceed: run.videoCues.exceed ?? exceed, drifts: run.videoCues.drifts ?? [], shortBoosts: videoShortBoosts(run.videoCues),
    nitro: run.videoCues.nitro ?? [], dual };
  return { dual, exceed, drifts: ranges(timeline?.driftEdges, Boolean), shortBoosts: ranges(timeline?.states, kind => kind === 'drift'),
    nitro: ranges(timeline?.states, kind => nitroKinds.has(kind)) };
}
export function driveCueTimes(run) {
  if (run.videoCues) {
    return { drifts: (run.videoCues.drifts ?? []).map(effectPreviewTime), nitro: (run.videoCues.nitro ?? []).map(effectPreviewTime),
      shortBoosts: videoShortBoosts(run.videoCues).map(effectPreviewTime),
      stockGains: run.videoCues.stockGains ?? [] };
  }
  const drifts = [];
  let sliding = false;
  for (const pose of run.poses ?? []) {
    const active = !!(pose[8] & 128);
    if (active && !sliding) drifts.push(pose[0]);
    sliding = active;
  }
  if (run.stockEvents) return { drifts, nitro: run.stockEvents.releases, stockGains: run.stockEvents.gains };
  // Older saves retain inventory samples. A held Ctrl or a full gauge alone does not confirm a transfer.
  const nitro = [], stockGains = [];
  const precise = run.nitroInventory?.length;
  const column = precise ? 1 : run.columns?.indexOf('nitroStock');
  let previous;
  for (const row of precise ? run.nitroInventory : run.frames ?? []) {
    const stock = row[column];
    if (Number.isInteger(stock) && Number.isInteger(previous)) {
      if (stock > previous) stockGains.push(row[0]);
      if (stock < previous) nitro.push(row[0]);
    }
    previous = stock;
  }
  return { drifts, nitro, stockGains };
}

// A video key edge and the visible loss of a tank may be two sampled frames apart.
function videoNitroUses(run) {
  const samples = run.controls.samples ?? [], releases = new Set(run.videoCues.nitro.map(([t]) => t));
  const uses = [];
  let held = false, pending;
  for (let i = 0; i < run.frames.length; i++) {
    const t = run.frames[i][0], row = samples[atTime(samples, t)];
    const down = !!(row && t < row[1] && (row[2] & 32));
    if (down && !held) {
      pending = { start: t, frame: i, spent: null };
      uses.push(pending);
    }
    if (pending && (releases.has(t) || i === pending.frame + 2)) {
      pending.spent = releases.has(t);
      pending.resolved = t;
      pending = null;
    }
    held = down;
  }
  return uses;
}

// Keep one common clock while retaining the two distinct gauge measurements.
export function openingChargeComparison(source, physics) {
  const release = source.videoCues?.nitro?.[0]?.[0], firstGain = source.videoCues?.stockGains?.[0];
  const charge = source.columns?.indexOf('displayChargePct') ?? -1, stock = source.columns?.indexOf('nitroStock') ?? -1;
  if (!Number.isFinite(release) || charge < 0 || !physics.nitroInventory?.length || !physics.frames?.length) return null;
  const rows = [], end = Math.min(release + 1000, physics.frames.at(-1)[0]);
  for (const frame of source.frames) {
    if (frame[0] > end) break;
    if (frame[0] < physics.frames[0][0]) continue;
    const inventory = physics.nitroInventory[atTime(physics.nitroInventory, frame[0])];
    rows.push([frame[0], frame[charge] ?? null, inventory?.[2] ?? null, frame[stock] ?? null, inventory?.[1] ?? null]);
  }
  if (rows.length < 2 || !rows.some(row => Number.isFinite(row[1]) && Number.isFinite(row[2]))) return null;
  const begin = rows[0][0], until = rows.at(-1)[0];
  const physicsRows = [[begin, rows[0][2], rows[0][4]]];
  for (const [ms, stock, pct] of physics.nitroInventory) {
    if (ms > until) break;
    if (ms > begin) physicsRows.push([ms, pct, stock]);
  }
  return { rows, physicsRows, firstGain: firstGain >= begin && firstGain <= until ? firstGain : null };
}

export function comparePhysicsReplay(source, physics) {
  const stats = { count: 0, error: 0, startCount: 0, startError: 0, stockCount: 0, sameStock: 0,
    paired: 0, differences: [] };
  const frames = physics.frames, stock = source.columns.indexOf('nitroStock');
  const physicalStock = physics.columns?.indexOf('nitroStock') ?? -1;
  if (!frames?.length) return stats;
  for (const row of source.frames) {
    const t = row[0];
    if (t < frames[0][0] || t > frames.at(-1)[0]) continue;
    const { a, b, mix } = frameInterval(frames, t);
    if (Number.isFinite(row[4]) && Number.isFinite(a[4]) && (mix === 0 || Number.isFinite(b[4]))) {
      const speed = mix === 0 ? a[4] : a[4] + (b[4] - a[4]) * mix;
      const error = Math.abs(speed - row[4]);
      stats.error += error; stats.count++;
      if (t <= 1000) { stats.startError += error; stats.startCount++; }
    }
    const inventory = physics.nitroInventory?.[atTime(physics.nitroInventory, t)];
    const count = inventory?.[1] ?? a[physicalStock];
    if (Number.isInteger(row[stock]) && Number.isInteger(count)) {
      stats.stockCount++; stats.sameStock += Number(row[stock] === count);
    }
  }
  const step = source.physicsComparison?.tickMs;
  if (!(step > 0) || !source.videoCues?.nitro || !source.controls) return stats;
  const uses = new Map();
  if (physics.stockEvents?.uses) {
    for (const [end, before, after] of physics.stockEvents.uses) uses.set(end, after < before);
  } else if (physics.stockEvents?.releases) {
    const releases = new Set(physics.stockEvents.releases);
    for (const c of physics.controls?.commands ?? []) {
      if (c.kind === 'use-item-or-booster') uses.set(c.timeMs + step, releases.has(c.timeMs + step));
    }
  }
  for (const press of videoNitroUses(source)) {
    // The resampler reads the key at tick start. Stock is committed at tick end.
    const end = (Math.ceil(press.start / step) + 1) * step;
    if (press.spent === null || !uses.has(end)) continue;
    const resolved = Math.max(end, press.resolved);
    if (press.start < frames[0][0] || resolved > frames.at(-1)[0]) continue;
    stats.paired++;
    if (press.spent !== uses.get(end)) stats.differences.push([resolved, press.start, press.spent]);
  }
  return stats;
}

const nitroFeedbackRuns = new WeakMap();
function nitroFeedbackEvents(run) {
  const events = [];
  if (run.stockEvents?.uses) {
    for (const [time, before, after] of run.stockEvents.uses) {
      const label = after < before ? 'Nitro used · ' + before + ' → ' + after + (after === 1 ? ' can.' : ' cans.')
        : before === 0 ? 'Empty can · Drift can charge nitro.' : 'Ctrl Pressed · Stock Unchanged';
      events.push([time, label]);
    }
  } else if (run.controls?.source === 'video-hud' && run.videoCues?.nitro) {
    for (const press of videoNitroUses(run)) {
      events.push([press.start, 'Original Ctrl lights up.']);
      if (press.spent !== null)
        events.push([press.resolved, press.spent ? 'Original nitro consumed.' : 'Original Ctrl lights up · Nitro not consumed.']);
    }
  } else if (run.stockEvents?.releases && run.controls?.commands) {
    // Saved keyboard runs from before per-command inventory was recorded.
    const releases = new Set(run.stockEvents.releases);
    for (const command of run.controls.commands) {
      if (command.kind !== 'use-item-or-booster') continue;
      const end = command.timeMs + 16;
      events.push([end, releases.has(end) ? 'Nitro used.' : 'Ctrl pressed · Nitro not consumed this step.']);
    }
  }
  if (run.stockEvents?.gains?.length) {
    const labels = new Map(events);
    for (const end of run.stockEvents.gains) {
      const row = run.nitroInventory?.[atTime(run.nitroInventory, end)];
      const stock = row?.[0] === end ? ' · ' + row[1] + (row[1] === 1 ? ' can' : ' cans') + ' in stock.' : '';
      const use = labels.get(end);
      labels.set(end, (use ? use.slice(0, -1) + ', ' : '') + 'Nitro stored' + stock);
    }
    return [...labels].sort((a, b) => a[0] - b[0]);
  }
  return events;
}
// These are journalled requests and observed game states. A drift request alone
// does not establish how long the vehicle actually drifted.
export function humanDriveReview(run) {
  if (run?.controls?.source!=='human-keyboard') return [];
  const events=[];
  const add=(type,time,label,inputTime=Math.max(0,time-16))=>events.push({type,time,label,inputTime});
  for (const d of run.controls.driftStarts ?? []) {
    add('drift',d.timeMs,driftRequestLabel(d),d.timeMs);
  }
  const ranges=driveEffectRanges(run);
  for (const [start,end] of ranges.drifts) add('drift',start,'Enter Drift · Sustained '+((end-start)/1000).toFixed(3)+' s');
  for (const [t,open] of run.shortBoostWindow ?? []) if (open) add('short',t,'Mini-Boost Window Open');
  const effects=[['short',ranges.shortBoosts,'Mini-Boost Active'],['nitro',ranges.nitro,'Nitro Boost'],['ex',ranges.exceed,'EX Acceleration Active']];
  for (const [type,spans,label] of effects) for (const [start,end] of spans)
    add(type,start,label+' · Sustained '+((end-start)/1000).toFixed(3)+' s');
  for (const [time,label] of nitroFeedbackEvents(run)) add('nitro',time,label);
  for (const e of run.controls.exceedAttempts ?? []) {
    const outcome={activated:'EX Triggered','already-active':'EX Accelerating','low-gauge':'EX Energy Below Threshold',unsupported:'Car Model No EX'}[e.outcome];
    const charge=Number.isFinite(e.chargePct)?' · On Press '+e.chargePct.toFixed(1)+'%':'';
    add('ex',e.timeMs,(outcome ?? 'EX Request')+charge,e.timeMs);
  }
  return events.sort((a,b)=>a.time-b.time);
}

export function driftRequestLabel(attempt) {
  const turn = attempt.direction > 0 ? 'Left drift' : attempt.direction < 0 ? 'Right drift' : 'Drift initiation';
  const outcome = attempt.outcome === 'cooldown' ? 'Not Triggered, Cooldown Remaining '+Number(attempt.cooldownMs.toFixed(1))+' ms'
    : attempt.outcome === 'pending-contact' ? 'Requested, Awaiting Ground' : attempt.outcome === 'grip' ? 'Grip Mode' : 'Request Accepted';
  return turn+' · '+outcome;
}

export function nitroFeedbackAt(run, time) {
  if (!run) return '';
  if (!nitroFeedbackRuns.has(run)) nitroFeedbackRuns.set(run, nitroFeedbackEvents(run));
  const events = nitroFeedbackRuns.get(run), event = events[atTime(events, time)];
  return event && time < event[0] + 750 ? event[1] : '';
}

export function effectCaption(car) {
  if (car?.effect === 'drift') return [effectLabels.drift, car.exceedStartMs != null && 'EX ACCELERATION'].filter(Boolean).join(' · ');
  const window = car?.dualStage?.kind === 'ready' ? 'Dual Boost Ready Window' +
    (Number.isFinite(car.dualRemainingMs) ? '(Remaining ' + car.dualRemainingMs + ' ms)' : '') : '';
  return [car?.drifting ? 'Drift' : '', effectLabels[car?.effect], car?.exceedStartMs != null && 'EX ACCELERATION', window].filter(Boolean).join(' · ');
}
function replayBoosterStates(run) {
  if (run.controls?.source === 'video-hud' && run.videoCues?.nitro) {
    // Emit the stop before the next start even when both have the same timestamp.
    // A continuous pose flag loses the new ignition when two tanks are chained.
    const windows = [...run.videoCues.nitro.map(([start, end]) => [start, end, 3]),
      ...(run.videoCues.nonStockBoosts ?? [])].sort((a, b) => a[0] - b[0]);
    return [[0, 0, 0, 0, 0], ...windows.flatMap(([start, end, state]) => [
      [start, state, 0, 0, 0], [end, 0, 0, 0, 0],
    ])];
  }
  // Decode older KSV pose flags, keeping the team's flavor during a dual booster.
  const rows = [];
  let previousBase = 0;
  for (const pose of run.poses) {
    const status = pose[8];
    const ready = !!(status & 4096), use = !!(status & 8192);
    const mode = ready === use ? 0 : ready ? 1 : 3;
    const state = mode === 3 ? 10 : ksvStates[status & 7];
    const team = +(state === 4 || (state === 10 && previousBase === 4));
    const exceed = +!!(status & 32768), last = rows.at(-1);
    if (!last || state !== last[1] || mode !== last[2] || team !== last[3] || exceed !== last[4])
      rows.push([last ? pose[0] : (run.boostStartMs ?? pose[0]), state, mode, team, exceed]);
    if (state !== 10) previousBase = state;
  }
  return rows;
}

// A lingering dual mode flag can outlive its boost. State 10 is the actual second stage.
function dualStageEdges(states) {
  const rows = [];
  let ignition = null, ready = null, previousState, previousKind = '';
  for (const [time, state, mode] of states) {
    const base = state === 3 || state === 4;
    const knownStart = previousState !== undefined || time === 0;
    const newBase = base && state !== previousState && previousState !== 10;
    if (newBase) {
      ignition = knownStart ? time : null;
      ready = null;
    } else if (!base && state !== 10) {
      ignition = ready = null;
    }
    const kind = state === 10 ? 'dual' : base && mode === 1 ? 'ready' : '';
    if (kind !== previousKind || (newBase && kind === 'ready')) {
      if (kind === 'ready') ready = knownStart ? time : null;
      rows.push([time, kind ? { kind, start: knownStart ? time : null, ignition, ready } : null]);
      if (!kind) ready = null;
    }
    previousState = state;
    previousKind = kind;
  }
  return rows;
}

export function dualStageAt(run, time) {
  const rows = effectTimeline(run)?.dualStages;
  return rows?.[atTime(rows, time)]?.[1] ?? null;
}

// In between physics ticks, show the most recent measured value.
export function dualWindowSample(run, stage, time) {
  const rows = run?.dualWindow?.rows;
  if (!stage || !rows?.length) return null;
  const t = stage.kind === 'ready' ? time : stage.start;
  if (!Number.isFinite(t)) return null;
  const i = atTime(rows, t), row = rows[i];
  if (!row) return null;
  if (stage.kind === 'ready') {
    if (t - row[0] >= 16 || (row[3] !== 3 && row[3] !== 4) || row[4] < 6) return null;
  } else if (row[0] !== t) return null;
  return { row, previous: i > 0 && rows[i-1][0] === row[0] - 16 ? rows[i-1] : null,
    minSpeed: run.dualWindow.minSpeedKmh };
}

export function effectTimeline(run) {
  if (!run?.poses?.length) return null;
  if (effectRuns.has(run)) return effectRuns.get(run);
  const boosterStates = run.boosterStates ?? replayBoosterStates(run);
  const states = [], nitro = [], exceed = [];
  let previous, exceedActive = false;
  for (const [time, state, , , flag] of boosterStates) {
    if (!!flag !== exceedActive) {
      exceedActive = !!flag;
      exceed.push([time, exceedActive]);
    }
    const kind = boostKinds[state] ?? '';
    if (kind === previous) continue;
    if (nitroKinds.has(kind) && !nitroKinds.has(previous)) nitro.push(time);
    states.push([time, kind]);
    previous = kind;
  }
  const driftEdges = [];
  let drifting = false;
  for (const pose of run.poses) {
    const active = !!(pose[8] & 128);
    if (active !== drifting) driftEdges.push([pose[0], active]);
    drifting = active;
  }
  const drifts = driftEdges.filter(([, active]) => active).map(([time]) => time);
  const dualStages = dualStageEdges(boosterStates), missedDual = [];
  for (let i = 1; i < dualStages.length; i++) {
    const [time, current] = dualStages[i], previous = dualStages[i-1][1];
    if (!current && previous?.kind === 'ready') missedDual.push([time, { ...previous, kind: 'missed', start: time }]);
  }
  const timeline = { states, nitro, exceed, drifts, boosterStates, driftEdges, dualStages, missedDual };
  effectRuns.set(run, timeline);
  return timeline;
}
