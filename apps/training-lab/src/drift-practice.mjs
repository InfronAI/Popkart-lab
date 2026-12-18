import path from 'node:path';
import { readJson } from './storage.mjs';
import { replayDir } from './replays.mjs';
import { matchedVideoFrame, referenceAt } from '../public/reference-map.js';
import { networkProbabilities } from '../public/controls.js';

// Each decision contributes once, at the physical pose before its action.
export function driftPractice(config, signature) {
  if (!config.referenceId) return null;
  let meta, video;
  try {
    meta = readJson(path.join(replayDir(config.referenceId), 'meta.json'));
    if (!meta.videoClock || meta.hash + ':' + meta.videoClock.player !== signature.referenceHash) return null;
    video = readJson(path.join(replayDir(meta.videoClock.sourceId), 'visual.json'));
  } catch { return null; }
  const clock = meta.videoClock, column = video?.columns?.indexOf('hudMask') ?? -1;
  if (column < 0 || video.controls?.source !== 'video-hud' || !(clock.fps > 0) || !(clock.raceMs > 0) ||
      clock.fps !== video.videoTiming?.fps || !clock.frames || !Array.isArray(video.frames) || clock.frames !== video.frames.length) return null;
  const masks = video.frames.map(row => row?.[column]);
  let steps = 0, driftSteps = 0, matched = 0, shift = 0, sampled = 0, suggested = 0, rawSum = 0, guidedSum = 0;
  return {
    add(run) {
      const definitions = run.controls.definitions;
      const ids = definitions.flatMap((action, id) => action.drift ? [id] : []);
      for (const d of run.decisions ?? []) {
        steps++;
        if (definitions[d.action]?.drift) driftSteps++;
        const match = referenceAt(run, d.timeMs);
        if (!match?.inRange || match.sampleTime !== d.timeMs) continue;
        const mask = masks[matchedVideoFrame(match, clock)];
        if (!Number.isInteger(mask) || mask < 0 || mask >= 64) continue;
        matched++;
        if (!(mask & 16)) continue;
        shift++;
        if (definitions[d.action]?.drift) sampled++;
        if (definitions[d.guide]?.drift) suggested++;
        const raw = networkProbabilities(d, run.policyGuidance);
        for (const id of ids) { rawSum += raw[id]; guidedSum += d.probabilities[id]; }
      }
    },
    result() {
      return { steps, driftSteps, matched, shift, sampled, suggested, rawMean: shift ? rawSum / shift : null,
        guidedMean: shift ? guidedSum / shift : null };
    },
  };
}
