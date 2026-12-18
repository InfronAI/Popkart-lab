import { motionBlurEnabled, motionBlurTransitionStart } from '../../../../KartSim/client/src/vehicle/motion-blur-effect.ts';
import { atTime } from '../../public/controls.js';

const epoch = 10000;
export function blurRecorder() {
  let previousState = 0, enabled = false, start = 0;
  const rows = [];
  return {
    update(time, state, speed) {
      const next = motionBlurEnabled(enabled, state, previousState, speed, true);
      previousState = state;
      if (next === enabled) return;
      enabled = next;
      start = motionBlurTransitionStart(start, epoch + time);
      rows.push([time, Number(enabled), start - epoch]);
    },
    snapshot(full, time) {
      return full ? rows.slice() : rows.slice(Math.max(0, atTime(rows, time - 2048)));
    },
  };
}

const inferred = new WeakMap();
function replayTransitions(run, states) {
  if (run.blurTransitions) return run.blurTransitions;
  if (inferred.has(run)) return inferred.get(run);
  const recorder = blurRecorder(), frames = run.frames;
  for (const [t] of run.poses ?? []) {
    const i = atTime(frames, t);
    if (i < 0) continue;
    const a = frames[i], b = frames[i + 1] ?? a;
    const mix = Math.min(1, (t - a[0]) / (b[0] - a[0] || 1));
    recorder.update(t, states[atTime(states, t)]?.[1] ?? 0, a[4] + mix * (b[4] - a[4]));
  }
  const rows = recorder.snapshot(true);
  inferred.set(run, rows);
  return rows;
}

export function blurPlayback(effect) {
  let lastId, lastTime = -1;
  return (renderer, run, states, time, selected) => {
    if (!selected) {
      if (lastTime >= 0) effect.reset();
      lastTime = -1;
      return;
    }
    const id = run.liveId ?? run.artifactId ?? run;
    // Feedback samples contain pixels from the rendered world. After a seek or
    // a new run, seed both layers with the destination frame.
    if (lastId !== id || time < lastTime || time - lastTime > 250) effect.reset();
    const rows = replayTransitions(run, states), transition = rows[atTime(rows, time)];
    if (transition) {
      effect.enabled = !!transition[1];
      effect.transitionStartMs = epoch + transition[2];
      effect.drawable = true;
      effect.render(renderer, epoch + time);
    }
    lastId = id;
    lastTime = time;
  };
}
