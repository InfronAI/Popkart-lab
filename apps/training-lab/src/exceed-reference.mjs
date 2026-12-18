import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { dataDirectory } from './user-context.mjs';
import { readJson } from './storage.mjs';
import { replayDir } from './replays.mjs';

// KSV export adds a seven-second countdown to human driving timestamps.
export function humanExceedCues(attempts) {
  return attempts.filter(a => a.outcome === 'activated').map(a => [7000 + a.timeMs, a.chargePct / 100]);
}

export function referenceExceed(dataset, player) {
  let cues, source = 'ksv-status';
  // Pre-localization KSV files use a four-character legacy driver tag.
  const humanTag = player.name === 'Human demo' || player.name === String.fromCodePoint(30495, 20154, 31034, 33539);
  if (player.index === 0 && humanTag) {
    cues = readJson(path.join(replayDir(dataset.id), 'exceed-input.json'), null);
    // Recordings saved before the cue index still have their full input journal.
    const dir = path.join(dataDirectory(), 'demos');
    if (!cues && existsSync(dir)) {
      for (const id of readdirSync(dir)) {
        const meta = readJson(path.join(dir, id, 'meta.json'), null);
        if (meta?.referenceId !== dataset.id || meta.inputVersion < 3) continue;
        const attempts = readJson(path.join(dir, id, 'run.json'), null)?.controls?.exceedAttempts;
        if (attempts) { cues = humanExceedCues(attempts); break; }
      }
    }
    if (cues) source = 'human-input';
  }
  if (!cues) {
    cues = [];
    let active = false;
    for (const frame of player.frames) {
      const next = !!(frame[8] & 32768);
      if (next && !active) cues.push([frame[0], -1]);
      active = next;
    }
  }
  const hash = createHash('sha256').update(JSON.stringify([source, cues])).digest('hex');
  return { source, cues, hash };
}

export function exceedCueAt(reference) {
  const m = reference?.current;
  if (!m || !reference.exceed || m.deviation > 8 || m.distance >= reference.length - 1) return null;
  const a = reference.points[m.index], b = reference.points[m.index + 1];
  const t = a.time + (b.time - a.time) * (m.distance - a.distance) / (b.distance - a.distance);
  // Match the local route clock within one 100 ms KSV sample, including a 64 ms decision step.
  return reference.exceed.cues.find(([ms]) => Math.abs(t - ms) <= 100) ?? null;
}
