import { atTime } from './controls.js';

const baseClips = { 1: 'boosterStart', 2: 'boosterDrift', 3: 'booster', 4: 'booster',
  13: 'boosterZone', 14: 'boosterJumpZone', 15: 'boosterDelivery', 18: 'boosterPlay' };

// Mirror KartAudioRuntime.setState with independently seekable base and dual sources.
export function boostSoundRecorder() {
  const rows = [];
  let previous = 0, base = null, dual = null, baseStart = 0, dualStart = 0;
  return {
    update(time, state, dualState) {
      let changed = false;
      if (state !== previous && state !== 10 &&
          !(previous === 10 && (state === 3 || state === 4) && dualState === 4)) {
        const next = baseClips[state] ?? null;
        changed = !!(base || next);
        base = next; baseStart = time;
      }
      previous = state;
      let nextDual = dual;
      if (state === 10) nextDual = 'dualBooster';
      else {
        if (dual === 'dualBooster') nextDual = null;
        if (!nextDual && dualState === 6) nextDual = 'dualBoosterReady';
      }
      if (nextDual !== dual) {
        changed = true; dual = nextDual; dualStart = time;
      }
      if (changed) rows.push([time, base, baseStart, dual, dualStart]);
    },
    snapshot(full, time) {
      return full ? rows.slice() : rows.slice(Math.max(0, atTime(rows, time - 2048)));
    },
  };
}

const legacy = new WeakMap();
export function boostSoundAt(run, states, time) {
  let rows = run.boostSounds;
  if (!rows) {
    rows = legacy.get(run);
    if (!rows) {
      const recorder = boostSoundRecorder();
      let previous = 0;
      for (const [t, state, mode] of states) {
        // Older recordings lack the armed-state flag. The downshift out of dual is
        // identifiable, but a ready-mode flag alone cannot establish the ready tone.
        const downshift = previous === 10 && (state === 3 || state === 4) && mode === 0;
        recorder.update(t, state, downshift ? 4 : undefined);
        previous = state;
      }
      rows = recorder.snapshot(true);
      legacy.set(run, rows);
    }
  }
  return rows[atTime(rows, time)];
}
