import { atTime, keyMaskAt } from '../../public/controls.js';
import { driftRequestLabel as driftOutcome } from '../../public/telemetry-scene.js';

function replayKeys(replay, timeMs) {
  return keyMaskAt(replay,timeMs) ?? 0;
}
function hasExceedControl(replay) {
  return Number.isFinite(replay?.controls?.exceedThresholdPct);
}
function latestExceedRequest(replay, timeMs) {
  const attempts = replay.controls?.exceedAttempts;
  return attempts?.[atTime(attempts, timeMs, 'timeMs')];
}
function exceedFeedback(replay, timeMs) {
  const last = latestExceedRequest(replay, timeMs);
  if (!last || timeMs - last.timeMs >= 900) return '';
  if (last.outcome === 'already-active') return 'EX 加速进行中';
  if (last.outcome === 'low-gauge')
    return 'EX 能量 ' + (Math.floor(last.chargePct * 10) / 10) + '% · 需要 ' + replay.controls.exceedThresholdPct + '%';
  return '';
}
function latestDriftRequest(run, timeMs) {
  const attempts = run.controls?.driftStarts;
  return attempts?.[atTime(attempts, timeMs, 'timeMs')];
}
function recentDriftRejection(attempt, timeMs) {
  return attempt?.outcome === 'cooldown' && timeMs - attempt.timeMs < 600 ? driftRequestLabel(attempt) : '';
}
function driftRequestLabel(attempt) {
  if (!attempt) return '';
  return (attempt.timeMs / 1000).toFixed(3) + ' 秒' + driftOutcome(attempt);
}
function shortWindowLabel(replay, car, bits, live = false) {
  const timeMs = car.time;
  const second = replay.controls?.secondShort;
  const secondTap = second && timeMs >= second.tapMs;
  const tap = secondTap ? second.tapMs : replay.controls?.throttleTapMs;
  // A tap occurs inside one tick. Keep its timestamp visible during the resulting short boost.
  if (Number.isFinite(tap) && timeMs >= tap && (timeMs < tap + 16 ||
    (car.effect === 'drift' && Math.abs(timeMs - car.effectTime - (tap + 16)) < 0.001)))
    return (tap / 1000).toFixed(3) + ' 秒实验输入 · 油门松开再按下' + (replay.controls.earlyShift && !secondTap ? '，再按 Shift' : '');
  const edges = replay.shortBoostWindow;
  if (!edges?.[atTime(edges, timeMs)]?.[1]) return '';
  if (live) return bits & 1 ? '小喷窗口 · 松开再按油门' : '小喷窗口 · 按油门';
  return bits & 1 ? '小喷窗口 · 油门按住' : '小喷窗口 · 油门松开';
}

export { replayKeys, hasExceedControl, latestExceedRequest, exceedFeedback, latestDriftRequest, recentDriftRejection, driftRequestLabel, shortWindowLabel };
