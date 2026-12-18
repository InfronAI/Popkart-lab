import { time } from './clock.js';
import { physicalView } from './physics-views.js';
import { effectCaption, nitroFeedbackAt } from '../../public/telemetry-scene.js';
import { replayKeys, hasExceedControl, exceedFeedback, latestDriftRequest, recentDriftRejection, shortWindowLabel } from './feedback.js';

export function drawVideoControls(ctx, car, replay) {
  const w = ctx.canvas.width, h = ctx.canvas.height, scale = Math.min(w / 960, h / 540);
  const laps = replay.signature.laps, source = replay.controls?.source;
  const kind = Number.isFinite(replay.controls?.throttleTapMs) ? physicalView(replay).label + 'Experiment'
    : source === 'highway-evolution' ? 'Combo Run' : source === 'video-hud' ? 'Original Frame Reconstruction' : source === 'video-hud-resampled' ? 'PHYSICS REPLAY' : 'Trial Recording';
  const effect = effectCaption(car), bits = replayKeys(replay, car.time);
  ctx.save();
  ctx.scale(scale, scale);
  ctx.font = '600 16px system-ui, sans-serif';
  const caption = kind + '   ' + time(car.time) + '   Lap ' + Math.min(car.lap, laps) + ' / ' + laps + ' , side-by-side review';
  function badge(text, y, color) {
    ctx.fillStyle = color;
    ctx.fillRect(12, y, ctx.measureText(text).width + 20, 29);
    ctx.fillStyle = 'white'; ctx.fillText(text, 22, y + 20);
  }
  badge(caption, 12, '#10191ee8');
  let badgeY = 45;
  for (const [label, color] of [
    [effect, '#12536de8'], [nitroFeedbackAt(replay, car.time), '#10191ee8'],
    [exceedFeedback(replay, car.time), '#63442ae8'],
    [shortWindowLabel(replay, car, bits), '#315d31e8'],
    [recentDriftRejection(latestDriftRequest(replay, car.time), car.time), '#63442ae8'],
  ]) {
    if (!label) continue;
    badge(label, badgeY, color);
    badgeY += 33;
  }
  let x = 12;
  const y = h / scale - 41;
  const labels = ['↑', '↓', '←', '→', 'Shift', 'Ctrl'];
  if (hasExceedControl(replay)) labels.push('EX');
  for (const [i, key] of labels.entries()) {
    const pressed = bits & (1 << i), width = i < 4 ? 29 : 48;
    ctx.fillStyle = pressed ? '#c9f459' : '#10191ee8'; ctx.fillRect(x, y, width, 29);
    ctx.fillStyle = pressed ? '#102007' : '#b9c4c9'; ctx.textAlign = 'center';
    ctx.fillText(key, x + width / 2, y + 20); x += width + 3;
  }
  ctx.restore();
}
