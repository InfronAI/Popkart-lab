import { time } from './clock.js';
import { physicsViews, physicalView } from './physics-views.js';
import { drawVideoControls } from './video-overlay.js';
export { drawVideoControls };
import { replayKeys, hasExceedControl, exceedFeedback, latestDriftRequest, recentDriftRejection, driftRequestLabel, shortWindowLabel } from './feedback.js';
import { atTime, vehicleAt, createRaceView, driveCueTimes, driveEffectRanges, effectPreviewTime, effectCaption, nitroFeedbackAt, humanDriveReview, driftRequestLabel as driftOutcome, comparePhysicsReplay, openingChargeComparison } from '../../public/telemetry-scene.js';
import { createRaceAudio } from '../../public/race-assets/sound.js';
import { dragPlanLabel, adjacentFrameTime, closestSurveyPosition, surveyMotion } from '../../public/controls.js';

const $ = id => document.getElementById(id);
const msg = value => { $('message').textContent = value; };
const original = $('original');
const view = createRaceView($('road'), msg, $('boost-blur'), { liveKeyMask: () => recording() ? mask() : null });
const audio = createRaceAudio($('sound'), msg, audible => { original.muted = !audible; });
const params = new URLSearchParams(location.search);
const bindings = { ArrowUp: 1, KeyW: 1, ArrowDown: 2, KeyS: 2, ArrowLeft: 4, KeyA: 4,
  ArrowRight: 8, KeyD: 8, ShiftLeft: 16, ShiftRight: 16, ControlLeft: 32, ControlRight: 32, Space: 64, KeyX: 64 };
const keys = new Map(), buttons = [...document.querySelectorAll('[data-bit]')];
const stockLabels = document.querySelectorAll('.stock-ready');
const modes = { idle: '准备起跑', loading: '加载中', grid: '按 ↑ 或点油门发车', driving: '● 正在录像', paused: '已暂停录像', saving: '保存中',
  replay: '示范回放', playing: '正在回放', exporting: '正在导出视频' };
let tracks = [], mode = 'loading', meta, run, ticks = 0, queue = [], flight, mark = 0;
let pendingPress = 0, pendingMasks = [];
let clock = 0, previousPaint, drawn, snapshotAt = 0, frameRequest, recorder, videoUrl;
let comparing = false, sourceFrameRequest = null;
const exportFps = 30;
let exportOrigin, exportFrame, exportClip, exportComplete, finishTimer, cancelExport;
const physicsRuns = new WeakMap();
const displayRun = () => (mode === 'exporting' && exportClip?.replay) || physicsRuns.get(run)?.get($('replay-view').value) || run;
const comparisons = new WeakMap();
if (location.hash === '#physics-comparison') $('physics-comparison').open = true;
let shownComparison, lastChargePaint;
const chargeCanvas = $('charge-plot');
function paintChargeReview(t) {
  const data = shownComparison?.openingCharge;
  if (!data) return;
  const { rows, physicsRows, firstGain } = data;
  const begin = rows[0][0], end = rows.at(-1)[0];
  const ms = Math.round(Math.max(begin, Math.min(t, end)));
  const index = atTime(rows, ms);
  const w = chargeCanvas.clientWidth, h = chargeCanvas.clientHeight, scale = Math.min(devicePixelRatio || 1, 3);
  if (!w || !h || (lastChargePaint?.data === data && lastChargePaint.ms === ms &&
    lastChargePaint.w === w && lastChargePaint.h === h && lastChargePaint.scale === scale)) return;
  lastChargePaint = { data, ms, w, h, scale };
  chargeCanvas.width = Math.round(w * scale); chargeCanvas.height = Math.round(h * scale);
  const ctx = chargeCanvas.getContext('2d');
  ctx.scale(chargeCanvas.width / w, chargeCanvas.height / h);
  const bottom = h - 20;
  const x = ms => 39 + (w - 50) * (ms - begin) / (end - begin), y = q => bottom - (bottom - 10) * q / 100;
  ctx.font = '11px system-ui'; ctx.textBaseline = 'middle';
  for (const pct of [0, 50, 100]) {
    ctx.fillStyle = '#b1bec2'; ctx.fillText(pct + '%', 2, y(pct));
    ctx.fillStyle = '#344249'; ctx.fillRect(x(begin), y(pct), w - 50, 1);
  }
  ctx.fillStyle = '#b1bec2'; ctx.fillText((begin / 1000).toFixed(2) + ' s', x(begin), h - 8);
  ctx.textAlign = 'right'; ctx.fillText((end / 1000).toFixed(2) + ' s', x(end), h - 8);
  if (firstGain !== null) {
    ctx.strokeStyle = '#99a5ad'; ctx.setLineDash([3, 3]); ctx.beginPath();
    ctx.moveTo(x(firstGain), y(100)); ctx.lineTo(x(firstGain), bottom); ctx.stroke(); ctx.setLineDash([]);
  }
  const baselineRows = shownComparison.baselineCharge?.physicsRows;
  const seriesList = [[rows, '#ffd275'], [physicsRows, '#60d6ef']];
  if (baselineRows) seriesList.push([baselineRows, '#cfa9ff']);
  for (const [series, color] of seriesList) {
    ctx.setLineDash(series === baselineRows ? [4, 3] : []);
    ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.beginPath();
    let previous = null;
    for (const row of series) {
      if (Number.isFinite(row[1])) {
        if (previous !== null) ctx.lineTo(x(row[0]), y(previous));
        else ctx.moveTo(x(row[0]), y(row[1]));
        ctx.lineTo(x(row[0]), y(row[1]));
      }
      previous = row[1];
    }
    if (previous !== null) ctx.lineTo(x(end), y(previous));
    ctx.stroke();
  }
  const [, sourcePct, , sourceStock] = rows[index];
  const [, physicsPct, physicsStock] = physicsRows[atTime(physicsRows, ms)];
  ctx.fillStyle = '#fff'; ctx.fillRect(x(ms) - 1, 6, 2, bottom - 2);
  const reading = (pct, stock) => (pct ?? '—') + '% · 库存 ' + (stock ?? '—');
  $('charge-source').textContent = '原片表显 ' + reading(sourcePct, sourceStock);
  $('charge-physical').textContent = (baselineRows ? shownComparison.view.label + ' ' : '复跑内部 ') + reading(physicsPct, physicsStock);
  if (baselineRows) {
    const [, pct, stock] = baselineRows[atTime(baselineRows, ms)];
    $('charge-tap').textContent = shownComparison.view.priorLabel + ' ' + reading(pct, stock);
  }
  $('charge-time').textContent = (ms / 1000).toFixed(3) + ' 秒';
  $('charge-frame').value = index;
  $('charge-frame').setAttribute('aria-valuetext', '原片 ' + secondsLabel(rows[index][0]) + '，' + $('charge-source').textContent);
}
$('charge-frame').oninput = () => pauseAt(shownComparison.openingCharge.rows[+$('charge-frame').value][0]);
$('jump-source-gain').onclick = () => pauseAt(shownComparison.openingCharge.firstGain);
chargeCanvas.onclick = event => {
  const bounds = chargeCanvas.getBoundingClientRect(), rows = shownComparison.openingCharge.rows;
  const position = Math.min(1, Math.max(0, (event.clientX - bounds.left - 39) / (bounds.width - 50)));
  const ms = rows[0][0] + position * (rows.at(-1)[0] - rows[0][0]);
  const i = atTime(rows, ms), nearest = rows[i + 1] && rows[i + 1][0] - ms < ms - rows[i][0] ? i + 1 : i;
  pauseAt(rows[nearest][0]);
};
$('physics-comparison').addEventListener('toggle', () => schedulePaint());
const secondsLabel = ms => (ms / 1000).toFixed(3) + ' 秒';
function positionAtTime(rows, t) {
  const i = Math.max(0, atTime(rows, t)), a = rows[i], b = rows[i + 1] ?? a;
  const u = Math.max(0, Math.min(1, (t - a[0]) / (b[0] - a[0] || 1)));
  return [t, a[1] + u * (b[1] - a[1]), a[2] + u * (b[2] - a[2])];
}
function bendComparison(reference, physics) {
  const segment = reference.reviewSegments?.find(s => s.id === 'first-right-bend');
  if (!segment || !physics.poses?.length || physics.poses.at(-1)[0] < segment.until) return;
  const source = reference.poses.filter(p => p[0] >= segment.from && p[0] <= segment.until);
  if (source.length < 2) return;
  const driven = [positionAtTime(physics.poses, segment.from),
    ...physics.poses.filter(p => p[0] > segment.from && p[0] < segment.until), positionAtTime(physics.poses, segment.until)];
  const points = [...source, ...driven];
  const xs = points.map(p => p[1]), zs = points.map(p => p[2]);
  return { source, driven, minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs) };
}
let lastBendPaint;
function paintBend(t) {
  const bend = shownComparison?.bend;
  if (!bend) return;
  const { source, driven, minX, maxX, minZ, maxZ } = bend;
  const start = source[0][0], end = source.at(-1)[0], ms = Math.max(start, Math.min(end, t));
  const canvas = $('bend-plot'), w = canvas.clientWidth, h = canvas.clientHeight, dpr = Math.min(devicePixelRatio || 1, 3);
  const outside = t < start || t > end;
  if (!w || !h || (lastBendPaint?.bend === bend && lastBendPaint.ms === ms && lastBendPaint.outside === outside &&
    w === lastBendPaint.w && h === lastBendPaint.h && dpr === lastBendPaint.dpr)) return;
  lastBendPaint = { bend, ms, outside, w, h, dpr };
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d'); ctx.setTransform(canvas.width / w, 0, 0, canvas.height / h, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const scale = Math.min((w - 20) / (maxX - minX || 1), (h - 20) / (maxZ - minZ || 1));
  const x = n => w / 2 + scale * (n - (minX + maxX) / 2);
  const z = n => h / 2 + scale * (n - (minZ + maxZ) / 2);
  const measured = positionAtTime(source, ms), actual = positionAtTime(driven, ms);
  const closest = closestSurveyPosition(source, actual[1], actual[2]);
  for (const [line, color, mark] of [[source, '#ffd275', measured], [driven, '#60d6ef', actual]]) {
    ctx.strokeStyle = ctx.fillStyle = color; ctx.lineWidth = 2; ctx.beginPath();
    line.forEach((p, i) => i ? ctx.lineTo(x(p[1]), z(p[2])) : ctx.moveTo(x(p[1]), z(p[2]))); ctx.stroke();
    if (!outside) { ctx.beginPath(); ctx.arc(x(mark[1]), z(mark[2]), 4, 0, Math.PI * 2); ctx.fill(); }
  }
  if (closest && !closest.outside && !outside) {
    ctx.setLineDash([3, 3]); ctx.lineWidth = 1; ctx.strokeStyle = '#d7e3e8'; ctx.beginPath();
    ctx.moveTo(x(actual[1]), z(actual[2])); ctx.lineTo(x(closest.x), z(closest.z)); ctx.stroke(); ctx.setLineDash([]);
  }
  // Four source-frame intervals smooth the position estimates without using future collision frames.
  const prior = ms - 4000 / 30;
  const motion = !outside && prior >= start && surveyMotion(positionAtTime(source, prior), measured,
    positionAtTime(driven, prior), actual);
  $('bend-motion').hidden = !motion;
  if (motion) {
    const direction = Math.abs(motion.angleDeg) < 0.05 ? '同向' : motion.angleDeg < 0 ? '向左' : '向右';
    $('bend-motion').textContent = '过去 0.133 秒 · 相对原片同期走向，复跑' + direction + ' ' +
      Math.abs(motion.angleDeg).toFixed(1) + '°，横向速度 ' + Math.abs(motion.lateralMps).toFixed(1) + ' 米/秒。';
  }
  $('bend-frame').value = atTime(source, ms);
  $('bend-time').textContent = outside ? secondsLabel(start) + ' – ' + secondsLabel(end) : secondsLabel(ms);
  $('bend-distances').textContent = outside ? '拖动滑块可定位到首弯。' :
    '同期车位相距 ' + Math.hypot(actual[1] - measured[1], actual[2] - measured[2]).toFixed(1) + ' 米 · ' +
    (closest && !closest.outside ? '至标定走线最近 ' + closest.distance.toFixed(1) + ' 米' +
      (closest.distance < .05 ? '' : closest.side < 0 ? '（左侧）' : '（右侧）') : '复跑车位超出本段标定范围');
}
$('bend-frame').oninput = () => pauseAt(shownComparison.bend.source[+$('bend-frame').value][0]);

function showPhysicsComparison(reference, physics) {
  const shift = physics.controls?.earlyShift;
  const second = physics.controls?.secondShort;
  const view = physicalView(physics);
  const baseline = shift && physicsRuns.get(reference)?.get(view.baseline);
  if (!comparisons.has(physics)) comparisons.set(physics, { ...comparePhysicsReplay(reference, physics),
    bend: bendComparison(reference, physics), openingCharge: openingChargeComparison(reference, physics),
    view, baselineCharge: baseline && openingChargeComparison(reference, baseline) });
  const stats = comparisons.get(physics);
  if (stats === shownComparison) return;
  shownComparison = stats;
  $('bend-review').hidden = !stats.bend;
  if (stats.bend) $('bend-frame').max = stats.bend.source.length - 1;
  $('exit-state').hidden = true;
  $('charge-tap').hidden = !stats.baselineCharge;
  $('shift-review').hidden = !shift;
  if (shift) {
    const gain = physics.stockEvents.gains[0], use = physics.stockEvents.releases[0];
    const sourceGain = reference.videoCues.stockGains[0], sourceUse = reference.videoCues.nitro[0]?.[0];
    const timing = ms => Number.isFinite(ms) ? secondsLabel(ms) : '未记录';
    $('shift-times').textContent = '首次入库在原片的 ' + timing(sourceGain) + '，实验 ' + timing(gain) +
      '。首次放氮在原片的 ' + timing(sourceUse) + '，实验 ' + timing(use) + '。';
    const other = new Map(baseline.controls.driftStarts.map(event => [event.timeMs, event]));
    const divergence = physics.controls.driftStarts.find(event => event.timeMs < sourceUse && event.direction === other.get(event.timeMs)?.direction &&
      event.outcome !== other.get(event.timeMs).outcome);
    $('jump-shift-difference').hidden = !divergence && !second;
    if (divergence) {
      $('jump-shift-difference').textContent = secondsLabel(divergence.timeMs) + ' 起漂判定';
      $('jump-shift-difference').onclick = () => pauseAt(divergence.timeMs);
      $('shift-times').textContent += ' 在 ' + secondsLabel(divergence.timeMs) + '，' + view.priorLabel + '组' +
        driftOutcome(other.get(divergence.timeMs)) + '，' + view.label + '组' + driftOutcome(divergence) + '。';
    }
    const sourceShorts = driveEffectRanges(reference).shortBoosts.filter(([start]) => start < sourceUse);
    const physicalShorts = driveEffectRanges(physics).shortBoosts.filter(([start]) => start < sourceUse);
    $('shift-times').textContent += ' 原片首次放氮前可见 ' + sourceShorts.length + ' 次小喷，实验触发 ' + physicalShorts.length + ' 次。';
    $('jump-shift-short').hidden = sourceShorts.length < 2;
    if (sourceShorts.length >= 2) $('jump-shift-short').onclick = () => pauseAt(sourceShorts[1][0]);
    $('jump-shift-input').textContent = second ? '定位提前松开 Shift' : '定位提前起漂';
    $('jump-shift-input').onclick = () => pauseAt(second?.releaseMs ?? shift.inputMs);
    if (second) {
      $('jump-shift-difference').textContent = '定位第二次补油';
      $('jump-shift-difference').onclick = () => pauseAt(second.tapMs);
      if (physicalShorts[1]) $('shift-times').textContent += ' 第二次小喷从 ' + secondsLabel(physicalShorts[1][0]) +
        '至 ' + secondsLabel(physicalShorts[1][1]) + '。';
    }
    const exit = physics.controls.firstDriftRelease;
    if (exit) {
      $('jump-shift-input').textContent = '定位首次收漂 · ' + secondsLabel(exit.inputMs);
      $('jump-shift-input').onclick = () => pauseAt(exit.inputMs);
      const previous = baseline.controls.secondTapState, current = physics.controls.secondTapState;
      if (previous && current && previous.forwardMps > 0 && current.forwardMps > 0) {
        const table = $('exit-state');
        table.tHead.rows[0].cells[1].textContent = view.priorLabel;
        table.tHead.rows[0].cells[2].textContent = view.label;
        table.caption.textContent = '第二次补油前 · ' + secondsLabel(current.timeMs);
        const body = table.tBodies[0];
        body.replaceChildren();
        for (const [label, format] of [
          ['前向速度（m/s）', s => s.forwardMps.toFixed(2)],
          ['横向速度（m/s）', s => s.lateralMps.toFixed(2)],
          ['横向 / 前向速度（绝对值）', s => Math.abs(s.lateralMps / s.forwardMps).toFixed(3)],
          ['侧滑判定', s => s.slipDrift ? '持续' : '已退出'],
          ['小喷窗口', s => s.windowOpen ? '已打开' : '尚未打开'],
        ]) {
          const row = body.insertRow(), heading = document.createElement('th');
          heading.scope = 'row'; heading.textContent = label; row.append(heading);
          for (const state of [previous, current]) row.insertCell().textContent = format(state);
        }
        table.hidden = false;
      }
    }
    $('jump-shift-gain').hidden = !Number.isFinite(gain);
    $('jump-shift-gain').onclick = () => pauseAt(gain);
    $('jump-shift-use').hidden = !Number.isFinite(use);
    $('jump-shift-use').onclick = () => pauseAt(use);
  }
  const impact = physics.collisionSounds?.[0]?.[0];
  $('jump-impact').hidden = !Number.isFinite(impact);
  if (Number.isFinite(impact)) {
    $('jump-impact').textContent = '定位首次碰撞声 · ' + secondsLabel(impact);
    $('jump-impact').onclick = () => pauseAt(impact);
  }
  const starts = physics.controls?.driftStarts;
  $('drift-review').hidden = !starts?.length;
  $('jump-drift-cooldown').hidden = !starts?.some(entry => entry.outcome === 'cooldown');
  $('charge-review').hidden = !stats.openingCharge;
  if (stats.openingCharge) {
    $('charge-frame').max = stats.openingCharge.rows.length - 1;
    $('jump-source-gain').hidden = stats.openingCharge.firstGain === null;
  }
  const speedError = (sum, count) => count ? (sum / count).toFixed(1) + ' km/h（' + count + ' 帧）' : '无对应车速记录';
  $('start-speed-error').textContent = speedError(stats.startError, stats.startCount);
  $('speed-error').textContent = speedError(stats.error, stats.count);
  $('stock-agreement').textContent = stats.stockCount ? stats.sameStock + ' / ' + stats.stockCount + ' 帧' : '无对应库存记录';
  $('use-differences').textContent = stats.paired ? stats.differences.length + ' / ' + stats.paired + ' 次 Ctrl' : '无对应按键记录';
  $('jump-difference').hidden = !stats.differences.length;
}
$('jump-drift-cooldown').onclick = () => {
  const blocked = displayRun()?.controls?.driftStarts?.filter(entry => entry.outcome === 'cooldown');
  if (blocked?.length) pauseAt((blocked.find(entry => entry.timeMs > clock) ?? blocked[0]).timeMs);
};
$('jump-difference').onclick = () => {
  const events = comparisons.get(displayRun())?.differences;
  if (events?.length) pauseAt((events.find(([t]) => t > clock) ?? events[0])[0]);
};
async function selectReplayView() {
  clearClip();
  const reference = run, variant = $('replay-view').value;
  if (!reference?.physicsComparison) return;
  if (variant !== 'video') {
    $('replay-view').disabled = $('video').disabled = true;
    if (!physicsRuns.has(reference)) physicsRuns.set(reference, new Map());
    const cache = physicsRuns.get(reference);
    try {
      const baseline = physicsViews[variant].baseline;
      const variants = baseline ? [baseline, variant] : [variant];
      const loaded = await Promise.all(variants.filter(key => !cache.has(key)).map(async key =>
        [key, await api('replays/' + meta.id + '/physics' + physicsViews[key].query)]));
      for (const [key, data] of loaded) cache.set(key, data);
    } catch (error) {
      if (run === reference) { $('replay-view').value = 'video'; msg(error.message); }
    } finally { $('replay-view').disabled = false; }
  }
  if (run === reference && ['replay', 'playing'].includes(mode)) {
    clearVideo();
    setMode(mode);
  }
}
$('replay-view').onchange = selectReplayView;
let replayRate = 1;
let cues;
const physicalCues = new WeakMap();
function motionEvents(key) {
  const displayed = displayRun();
  if (!displayed) return [];
  if (key === 'shortBoosts' || key === 'dual' || key === 'exceed') {
    const row = effectTracks.find(row => row.key === key && row.replay === displayed);
    return row?.ranges.map(([start]) => start) ?? [];
  }
  if (displayed !== run) {
    if (!physicalCues.has(displayed)) physicalCues.set(displayed, driveCueTimes(displayed));
    return physicalCues.get(displayed)[key] ?? [];
  }
  if (key === 'stockGains') return cues?.stockGains ?? [];
  return run.videoCues?.[key]?.map(([start]) => start) ?? cues?.[key] ?? [];
}
const recording = () => mode === 'grid' || mode === 'driving' || mode === 'paused';
const acceptsKeys = () => mode === 'grid' || mode === 'driving';
const playback = () => ['replay', 'playing', 'exporting'].includes(mode);
const reviewRun = () => comparing ? run : displayRun();
function reviewFrames() {
  const replay = reviewRun();
  return replay?.videoTiming || !replay?.poses?.length ? replay?.frames : replay.poses;
}
const mask = () => [...keys.values()].reduce((sum, bit) => sum | bit, 0);
const selected = () => tracks.find(track => track.id === $('track').value);
async function api(path, data) {
  const res = await fetch('./api/' + path, data === undefined ? {} : { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Kart-AI': '1' }, body: JSON.stringify(data) });
  const result = await res.json();
  if (!res.ok) throw Error(result.error || '请求失败 ' + res.status);
  return result;
}
const endpoint = (action = '') => 'drives/' + meta.id + (action ? '/' + action : '');
function sourceEnd() {
  const timing = run.videoTiming;
  // The last sampled pose corresponds to the beginning of the clip's final frame.
  return timing?.fps > 0 && timing.frameCount > 1
    ? Math.min(original.duration, (timing.frameCount - 1) / timing.fps)
    : Math.min(original.duration, run.result.timeMs / 1000);
}
function hasSourceFrames() {
  const timing = run?.videoTiming;
  return timing?.fps > 0 && timing.frameCount === run.frames.length && timing.frameCount > 0;
}
function followsPresentedFrames() {
  return comparing && hasSourceFrames() && typeof original.requestVideoFrameCallback === 'function';
}
function cancelSourceFrame() {
  if (sourceFrameRequest === null) return;
  original.cancelVideoFrameCallback(sourceFrameRequest);
  sourceFrameRequest = null;
}
function watchSourceFrame() {
  if (sourceFrameRequest !== null || mode !== 'playing' || !followsPresentedFrames() || original.seeking) return;
  sourceFrameRequest = original.requestVideoFrameCallback((now, frame) => {
    sourceFrameRequest = null;
    if (mode !== 'playing' || !comparing || original.seeking) return;
    const index = Math.round(frame.mediaTime * run.videoTiming.fps);
    clock = run.frames[Math.max(0, Math.min(index, run.frames.length - 1))][0];
    // Commit HUD, keys and WebGL during the same rendering update as this video frame.
    cancelAnimationFrame(frameRequest);
    paint(now);
    watchSourceFrame();
  });
}
function seekSource() {
  if (!comparing || !original.readyState) return;
  let seconds = sourceEnd() * clock / run.result.timeMs;
  const timing = run.videoTiming;
  if (hasSourceFrames()) {
    // Poses are rounded to milliseconds. Put boundary seeks inside the same video frame.
    const frame = Math.max(0, atTime(run.frames, clock));
    seconds = Math.max((frame + 0.01) / timing.fps, Math.min(seconds, (frame + 0.99) / timing.fps));
  }
  cancelSourceFrame();
  original.currentTime = seconds;
}
function readSourceClock() {
  if (!comparing || original.readyState < 2 || original.seeking || followsPresentedFrames()) return;
  if (hasSourceFrames()) {
    const index = Math.floor(original.currentTime * run.videoTiming.fps);
    clock = run.frames[Math.min(index, run.frames.length - 1)][0];
  } else if (sourceEnd() > 0) {
    clock = Math.min(run.result.timeMs, original.currentTime * run.result.timeMs / sourceEnd());
  }
}
function playSource() {
  watchSourceFrame();
  original.playbackRate = replayRate;
  original.play().catch(error => {
    if (!comparing || mode !== 'playing' || error.name === 'AbortError' || original.error) return;
    setMode('replay'); msg('原片播放已暂停，请点「播放示范」继续。');
  });
}
// Match the original video's crop with an off-centre projection in the 3D view.
function setRearDetail(enabled) {
  $('drive-views').classList.toggle('rear-detail', enabled);
  $('rear-detail').setAttribute('aria-pressed', String(enabled));
  schedulePaint();
}
$('rear-detail').onclick = () => setRearDetail(!$('drive-views').classList.contains('rear-detail'));
function setComparison(enabled) {
  if (!enabled && clip && clip.replay !== displayRun()) clearClip();
  comparing = enabled;
  $('drive-views').classList.toggle('comparing', enabled);
  $('sim-caption').hidden = $('source-stage').hidden = !enabled;
  $('compare').setAttribute('aria-pressed', String(enabled));
  previousPaint = performance.now();
  if (enabled) {
    audio(null, '', 0, false);
    original.src = $('source-video').href;
    if (mode === 'playing') playSource();
  } else {
    cancelSourceFrame(); original.pause(); original.removeAttribute('src'); original.load();
  }
  if (playback()) syncTimeline();
  schedulePaint();
}
original.addEventListener('loadedmetadata', seekSource);
original.addEventListener('seeked', watchSourceFrame);
original.addEventListener('ended', () => {
  if (!comparing || mode !== 'playing') return;
  if (loopingClip && !original.seeking) { restartClip(); playSource(); }
  else if (!original.seeking) { clock = run.result.timeMs; setMode('replay'); }
});
original.addEventListener('error', () => {
  if (!comparing || !original.error) return;
  setComparison(false); msg('原片加载失败。可以继续看三维回放，或点「观看原声实录」打开视频。');
});
$('compare').onclick = () => {
  if (mode === 'playing') readSourceClock();
  msg(''); setComparison(!comparing);
};
function setMode(next) {
  mode = next;
  if (next!=='playing') stopAtClipEnd=false;
  const loading = mode === 'loading' || mode === 'saving', playing = playback();
  const reference = playing && run?.controls?.source === 'video-hud';
  const showCues = playing && mode !== 'exporting';
  if (!showCues) { clearClip(); setRearDetail(false); }
  document.querySelector('.drive-title h1').textContent = playing ? '示范回放' : '试玩并录像';
  document.querySelector('.drive-title p').hidden = playing;
  if (comparing) {
    if (!reference || !showCues) setComparison(false);
    else if (mode === 'playing') playSource();
    else { cancelSourceFrame(); original.pause(); }
  }
  const physics = reference && displayRun() !== run;
  $('replay-view-tools').hidden = !showCues || !run?.physicsComparison;
  $('physics-readout').hidden = $('physics-note').hidden = !physics;
  $('physics-comparison').hidden = !physics || !showCues;
  if (physics && showCues) showPhysicsComparison(run, displayRun());
  $('start-window-option').hidden = !run?.physicsComparison?.hasStartWindowRun;
  $('play-opening').hidden = !showCues || !displayRun()?.controls?.secondShort;
  $('model-option').hidden = !run?.physicsComparison?.hasModelPhysics;
  $('exit-option').hidden = !run?.physicsComparison?.firstDriftRelease;
  $('transform-option').hidden = !run?.physicsComparison?.hasTransformRun;
  $('play-opening').textContent = displayRun()?.transformSlots ? '播放开局对照' : '播放开局连喷';
  $('two-short-option').hidden = !run?.physicsComparison?.secondShort;
  $('shift-option').hidden = !run?.physicsComparison?.earlyShift;
  $('throttle-option').hidden = !Number.isFinite(run?.physicsComparison?.throttleTapMs);
  const tapTime = displayRun()?.controls?.throttleTapMs;
  $('baseline-speed').hidden = $('throttle-note').hidden = !Number.isFinite(tapTime);
  if (Number.isFinite(tapTime)) $('throttle-note').textContent =
    '实验在 ' + (tapTime / 1000).toFixed(3) + ' 秒额外松开再按下油门，两次指令发生在同一物理步。该短按是为验证小喷而加入的假设输入。';
  const shift = displayRun()?.controls?.earlyShift;
  if (shift) $('throttle-note').textContent += ' 原片在 ' + secondsLabel(shift.sourceMs) + '首次小喷时亮起 Shift。本实验把这次起漂从 ' +
    secondsLabel(shift.baselineMs) + '提前到 ' + secondsLabel(shift.inputMs) + '，在补按油门后执行。';
  const second = displayRun()?.controls?.secondShort;
  if (second) $('throttle-note').textContent += ' 第二次小喷实验假设在 ' + secondsLabel(second.releaseMs) +
    '松开 Shift（原片 ' + secondsLabel(second.releaseSourceMs) + '已松开），在 ' + secondsLabel(second.tapMs) + '再次松开并按下油门。';
  const exit = displayRun()?.controls?.firstDriftRelease;
  const model = displayRun()?.signature?.vehiclePhysics;
  if (model) {
    const size = model.dimensions;
    $('throttle-note').textContent += ' 本组与提前收漂组逐步按键一致。碰撞半宽 ' + size.rawHalfWidth.toFixed(3) +
      ' 米、半长 ' + size.rawHalfLength.toFixed(3) + ' 米，轮位与自动充能门槛也取自车型资源。';
  } else if (exit) $('throttle-note').textContent += ' 原片在 ' + secondsLabel(exit.heldMs) + '仍按着 Shift，在 ' +
    secondsLabel(exit.sourceMs) + '已松开。两组均使用车身变形反馈，本组假设首次松开 Shift 的输入从 ' +
    secondsLabel(exit.baselineMs) + '提前到 ' + secondsLabel(exit.inputMs) + '。';
  else if (displayRun()?.controls?.source === 'video-hud-transform-experiment')
    $('throttle-note').textContent += ' 本组使用相同按键，车型变形状态逐步回传给物理引擎。';
  $('start-rule').textContent = displayRun()?.startBoosterWindow ? '在发车窗口按客户端规则判定油门，' : '关闭起步喷射，';
  $('sim-caption').textContent = physics ? $('replay-view').selectedOptions[0].textContent : '三维重建';
  $('reference-note').hidden = !reference || physics;
  $('paint-note').hidden = run?.appearance?.paintId !== 1;
  $('line-note').textContent = run?.reviewSegments?.length
    ? '「路段对照」可并排查看原片和按街景、路面标线估算的走线。'
    : run?.videoTiming?.handoffRoadAlignment
    ? '开局、连续放氮的护栏弯道和第一圈冲线处按原片路面标线估算横移，其余走线按中心线估算。'
    : run?.videoTiming?.lapCrossingAlignment
    ? '开局与第一圈冲线前后的直道按原片车道线估算横移和镜头朝向，其余走线按中心线估算。'
    : run?.videoTiming?.openingLaneAlignment ? '开局直道按原片车道线估算横移和镜头朝向，后续走线按中心线估算。' : '走线按中心线估算。';
  $('alignment-note').hidden = !run?.videoTiming?.openingWheelAlignment;
  $('alignment-note').textContent = run?.videoTiming?.handoffCameraAlignment
    ? '开局车身朝向按车轮和喷口估算。第 5 至 6 罐交接处，跟车镜头按粉色尾迹方向估算，车身朝向按喷口和尾焰估算。'
    : run?.videoTiming?.bendExhaustAlignment
    ? '开局按原片车轮位置估算车身朝向，随后的弯道按两侧喷口的位置估算。'
    : '开局直道的车身朝向按原片车轮位置估算。';
  $('dual-audio-note').hidden = !run?.videoTiming?.audioMatchedDualBoosts;
  $('dual-audio-note').textContent = run?.tailLampStates
    ? '小喷和双重加速按原声音效定位，粉红尾迹按画面单独计时。'
    : '双重加速的准备和点火按原片音效定位。';
  $('charge-note').hidden = !run?.columns?.includes('displayChargePct');
  $('cue-jumps').hidden = !showCues;
  $('compare').hidden = !reference;
  $('review-tools').hidden = !playing || mode === 'exporting';
  $('section-review').hidden = !reference || physics || !showCues || !run.reviewSegments?.length;
  $('corner-policy').hidden = !showCues || !run?.controls?.skillDecisions?.length;
  $('personal-review').hidden = !showCues || meta?.status!=='saved' || run?.controls?.source!=='human-keyboard';
  if (showCues) syncTimeline();
  else $('effect-tracks').hidden = true;
  if (showCues && $('pause').parentElement !== $('cue-jumps')) $('cue-jumps').prepend($('pause'));
  if (!showCues && $('pause').parentElement === $('cue-jumps')) $('start').after($('pause'));
  $('pause').classList.toggle('primary', !!showCues);
  $('start').classList.toggle('primary', !showCues);
  $('video').textContent = physics ? '导出物理复跑' : reference ? '导出三维视频' : '导出视频';
  $('jump-drift').disabled = !showCues || !motionEvents('drifts').length;
  $('jump-short').hidden = !showCues || !motionEvents('shortBoosts').length;
  $('jump-stock').disabled = !showCues || !motionEvents('stockGains').length;
  $('jump-nitro').disabled = !showCues || !motionEvents('nitro').length;
  $('status').textContent = modes[next]; $('status').dataset.mode = mode;
  $('start').hidden = recording() || mode === 'saving' || mode === 'exporting';
  $('start').disabled = loading || !selected();
  $('start').textContent = playing ? '重新试玩并录像' : '开始试玩并录像';
  $('pause').hidden = mode === 'grid' || !recording() && !playing;
  $('pause').textContent = mode === 'exporting' ? '取消导出' : mode === 'paused' ? '继续驾驶' : mode === 'replay' ? '播放示范' : '暂停';
  $('finish').hidden = !recording();
  $('video').hidden = !playing || mode === 'exporting' || !window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream;
  $('export-sound-label').hidden = $('video').hidden;
  $('video').disabled = !run?.result?.timeMs || $('replay-view').disabled;
  updateClipButtons();
  $('seek').disabled = mode === 'exporting'; $('timeline').hidden = !playing;
  for (const id of ['track', 'vehicle', 'laps', 'launch']) $(id).disabled = loading || recording() || mode === 'exporting';
  for (const b of $('history').querySelectorAll('button')) b.disabled = recording() || loading || mode === 'exporting';
  for (const a of $('history').querySelectorAll('a.drive-review-link')) a.inert=recording() || loading || mode==='exporting';
  $('touch-drive-pad').hidden = !acceptsKeys();
  for (const b of buttons) b.disabled = !acceptsKeys();
  schedulePaint();
}
let lastCornerDecision, linkMoments = [];
function linkReplayMoments(replay) {
  const e = replay.controls.linkEvents;
  const decision = replay.controls.skillDecisions.find(d => d.phase === 5);
  const window = e.window ?? replay.shortBoostWindow?.find(([t, open]) => open && t >= decision?.ms)?.[0];
  const request = replay.controls.driftStarts.find(d => d.timeMs === e.second);
  return [
    [window, '首个小喷窗口打开'],
    [e.second, request ? '二漂请求 · ' + driftOutcome(request) : '第二次起漂请求'],
    [e.release, '二漂松开 Shift'],
    [e.counter, '向左反打'],
    ...e.boosts.map((t, i) => [t, '第 ' + (i + 1) + ' 次有效小喷']),
  ].filter(([t]) => Number.isFinite(t)).sort((a, b) => a[0] - b[0]);
}
function paintCornerDecision(replay, ms) {
  const rows = replay.controls.skillDecisions;
  const picked = rows[atTime(rows, ms, 'ms')];
  if (picked === lastCornerDecision && picked && (picked.phase < 3 || picked.phase === 6)) return;
  lastCornerDecision = picked;
  if (!picked) {
    $('corner-choice').textContent = '尚未到达入弯决策点';
    $('corner-observation').textContent = '';
    return;
  }
  if (picked.phase === 6) {
    $('corner-choice').textContent = '第 ' + picked.lap + ' 圈 · ' + picked.name + ' · ' + picked.technique;
    $('corner-observation').textContent = '本段实跑 ' + secondsLabel(picked.duration) + ' · 车速 ' +
      picked.speed.toFixed(0) + ' → ' + picked.exitSpeed.toFixed(0) + ' km/h · 制动 ' +
      picked.braking + ' 毫秒 · 有效起漂 ' + picked.drifts + ' 次 · 小喷 ' + picked.sprays +
      ' 次 · 放氮 ' + picked.nitro + ' 次 · 碰撞 ' + picked.contacts + ' 次';
    $('evolution-section').value = String(picked.ms);
    const events = $('evolution-event');
    events.hidden = !picked.events?.length;
    events.replaceChildren(new Option('定位本段操作',''), ...(picked.events ?? []).map(e =>
      new Option(secondsLabel(e.ms) + ' · ' + e.label, String(e.ms))));
    return;
  }
  if (picked.phase === 5) {
    const { plan, state, goal } = picked;
    const action = plan ? '窗口打开后等 ' + plan.wait + ' 毫秒，右漂 ' + plan.hold + ' 毫秒，' +
      (goal === 'ordinary' ? '先补油再反打 ' : '先反打再补油，反打 ') + plan.counter + ' 毫秒' : '沿用单漂';
    $('corner-choice').textContent = secondsLabel(picked.ms) + ' · ' + action;
    const last = linkMoments.filter(([t]) => t <= ms).at(-1)?.[0];
    const events = linkMoments.filter(([t]) => t === last).map(([, label]) => label);
    $('corner-observation').textContent = '首漂松键车速 ' + state.speed.toFixed(1) + ' km/h · 松键时冷却余量 ' +
      Math.round(state.cooldownMs) + ' 毫秒 · ' + (events.length ? secondsLabel(last) + ' ' + events.join('、') : '等待小喷窗口') +
      ' · 累计有效小喷 ' + replay.controls.linkEvents.boosts.filter(t => t <= ms).length + ' 次';
    return;
  }
  if (picked.phase === 4) {
    const {plan,state}=picked;
    const choice=dragPlanLabel(plan);
    $('corner-choice').textContent=secondsLabel(picked.ms)+' · 松开 Shift · '+choice;
    const rows=replay.controls.slideSamples;
    const sample=rows[atTime(rows,ms)];
    const elapsed=Math.min(Math.max(0,Math.floor((ms-picked.ms)/16)*16),replay.controls.slideDuration);
    const reading=sample?' · 当前同向侧滑角 '+sample[1].toFixed(1)+'° · '+(sample[3]?'车轮接地':'车轮离地'):'';
    $('corner-observation').textContent='松键车速 '+state.speed.toFixed(1)+' km/h · 气槽 '+(100*state.gauge).toFixed(1)+'%'+reading+' · 连续侧滑 '+elapsed+' 毫秒'+(Number.isFinite(picked.value)?' · 预计目标得分 '+picked.value.toFixed(3):'');
    return;
  }
  if (picked.phase === 3) {
    const {plan,state}=picked;
    const action=plan?(plan.anchor==='air'?'离地':'着地')+'后 '+plan.wait+' 毫秒按右漂，接地持键 '+plan.hold+' 毫秒':'普通转向';
    $('corner-choice').textContent=secondsLabel(picked.ms)+' · '+action;
    const e=replay.controls.landingEvents;
    let status=ms<e.landing?'车轮离地':'车轮已着地';
    if(e.request!=null && ms>=e.request && ms<e.landing) status+=' · 漂移请求等待接地';
    if(e.request!=null && ms>=e.request && ms>=e.landing) status+=' · 已按漂移';
    if(e.physicalStart!=null && ms>=e.physicalStart) status+=' · 已采样到接地漂移';
    $('corner-observation').textContent=status+'。离地车速 '+state.speed.toFixed(1)+' km/h · 垂直速度 '+state.vertical.toFixed(1)+' m/s · 中线偏移 '+state.offset.toFixed(2)+' 米'+(Number.isFinite(picked.value)?' · 预计竞速得分 '+picked.value.toFixed(3):'');
    return;
  }
  if (picked.phase === 2) {
    const {plan,state}=picked;
    const choice=plan?'等待 '+plan.waitMs+' 毫秒，再次右漂 '+plan.holdMs+' 毫秒':'沿用首漂';
    $('corner-choice').textContent=secondsLabel(picked.ms)+' · '+choice;
    $('corner-observation').textContent='松键车速 '+state.speed.toFixed(1)+' km/h · 冷却余量 '+Math.round(state.cooldownMs)+' 毫秒 · 气槽 '+(100*state.gauge).toFixed(1)+'% · 预计'+(picked.goal==='practice'?'技巧得分 ':'竞速得分 ')+picked.value.toFixed(3);
    return;
  }
  const action = picked.phase ? '右漂持键 ' + [96,160,224,288,352][picked.action] + ' 毫秒'
    : picked.action ? '入弯后沿入口方向行进 ' + [0,19,27,35,43][picked.action] + ' 米起漂' : '普通转向';
  $('corner-choice').textContent = secondsLabel(picked.ms) + ' · ' + action + ' · 策略概率 ' +
    (Math.exp(picked.logProb) * 100).toFixed(1) + '%';
  const input = picked.obs.slice(picked.phase ? picked.obs.length / 2 : 0);
  const roadAngle = picked.obs.length === 14 ? ' · 前方 100 米方向角 ' + ((0.3+0.2*input[6])*180/Math.PI).toFixed(1) + '°' : '';
  $('corner-observation').textContent = '车速 ' + (180+30*input[1]).toFixed(1) + ' km/h · 车身横向速度 ' +
    (15*input[4]).toFixed(1) + ' m/s' + roadAngle + ' · 价值估计 ' + picked.value.toFixed(2);
}
function paint(now) {
  frameRequest = 0;
  const length = (playback() ? reviewRun() : run)?.result?.timeMs ?? 0;
  if (mode === 'playing' && comparing) readSourceClock();
  if (mode === 'exporting' && recorder?.state !== 'recording') return;
  const rate = mode === 'playing' ? replayRate : 1;
  if (mode === 'playing' && !comparing)
    clock = Math.min(length, clock + Math.max(0, now - (previousPaint ?? now)) * rate);
  if (mode === 'playing' && loopingClip && clock >= clip.until) restartClip();
  else if (mode === 'playing' && stopAtClipEnd && clip && clock >= clip.until) pauseAt(clip.until,true);
  if (mode === 'exporting') {
    exportOrigin ??= now;
    const elapsed = Math.max(0, now - exportOrigin);
    const from = exportClip?.from ?? 0;
    if (exportClip && elapsed >= exportClip.until - from) {
      exportComplete = true; recorder.stop(); return;
    }
    const index = Math.floor(elapsed * exportFps / 1000);
    if (elapsed < length && index === exportFrame) { schedulePaint(); return; }
    exportFrame = index;
    const displayed = displayRun();
    const timestamp = from + Math.round(index * 1000 / exportFps);
    if (elapsed >= length) clock = length;
    else if (!exportClip && displayed.videoTiming?.fps === exportFps) {
      clock = displayed.frames[Math.min(index, displayed.frames.length - 1)][0];
    } else clock = timestamp;
    if (exportClip) clock = Math.max(from, Math.min(clock, exportClip.until - 1));
  }
  if (mode === 'driving') clock = Math.max(clock, Math.min(length, length - 64 + now - snapshotAt));
  previousPaint = now;
  const displayed = displayRun(), physical = displayed !== run;
  const renderTime = physical ? Math.min(clock, displayed.result.timeMs) : clock;
  if (!$('corner-policy').hidden) paintCornerDecision(run, renderTime);
  const car = view.paint(selected(), displayed, renderTime, $('drive-views').classList.contains('rear-detail'));
  $('rear-detail').hidden = !['replay', 'playing'].includes(mode) || (!view.is3D() && !comparing);
  document.querySelector('.drive-hud').hidden = !car;
  const active = mode === 'driving' || mode === 'playing' || mode === 'exporting';
  audio(car, selected()?.id, run?.signature.vehicleId, active && !comparing, rate, mode === 'driving', physical ? meta.id + '-' + $('replay-view').value : meta?.id);
  let bits = recording() ? mask() : 0;
  if (car) {
    if (playback()) {
      bits = replayKeys(displayed, renderTime);
      if (physical) {
        if ($('physics-comparison').open) {
          paintChargeReview(clock);
          paintBend(clock);
          const events = comparisons.get(displayed)?.differences ?? [];
          const latest = events[atTime(events, clock)];
          const note = latest ? '最近分歧 · ' + (latest[1] / 1000).toFixed(3) + ' 秒按下 Ctrl，' +
            (latest[2] ? '原片扣罐，复跑未扣罐' : '原片未见扣罐，复跑扣罐') : '';
          if ($('difference-note').textContent !== note) $('difference-note').textContent = note;
        }
        const row = run.frames[Math.max(0, atTime(run.frames, clock))];
        const sourceUses = atTime(run.videoCues.nitro, clock) + 1;
        const simUses = displayed.stockEvents.releases.filter(ms => ms <= renderTime).length;
        const originalText = '原片 ' + Math.round(row[4]) + ' km/h · 库存 ' + row[run.columns.indexOf('nitroStock')] + ' · 已用 ' + sourceUses + ' 罐';
        const viewInfo = physicalView(displayed);
        if (viewInfo.baseline) {
          const shift = displayed.controls.earlyShift;
          const baseline = physicsRuns.get(run).get(viewInfo.baseline);
          const baseCar = clock <= baseline.result.timeMs ? vehicleAt(baseline, clock) : null;
          const baseSpeed = baseCar ? Math.round(baseCar.speed) + ' km/h' : '已结束';
          let label = viewInfo.priorLabel + ' ' + baseSpeed;
          if (shift && baseCar) label += ' · 库存 ' + baseCar.nitroStock + ' · 已用 ' +
            baseline.stockEvents.releases.filter(ms => ms <= clock).length + ' 罐';
          if ($('baseline-speed').textContent !== label) $('baseline-speed').textContent = label;
        }
        const slots = displayed.transformSlots;
        const body = slots?.[atTime(slots, renderTime)];
        const physicalText = viewInfo.label + ' ' + Math.round(car.speed) + ' km/h · 库存 ' + car.nitroStock + ' · 已用 ' + simUses + ' 罐' +
          (body ? ' · 车身变形阶段 ' + body[1] : '');
        if ($('source-values').textContent !== originalText) $('source-values').textContent = originalText;
        if ($('physics-values').textContent !== physicalText) $('physics-values').textContent = physicalText;
      }
    }
    const directions = displayed.controls?.steering;
    const turn = directions?.[atTime(directions, renderTime)]?.[1];
    $('steer-priority').hidden = (bits & 12) !== 12 || !turn;
    if (!$('steer-priority').hidden) $('steer-priority').textContent = turn < 0 ? '有效转向 ←' : '有效转向 →';
    $('speed').textContent = Math.round(car.speed); $('time').textContent = time(clock);
    $('lap').textContent = '第 ' + Math.min(car.lap, meta.config.laps) + ' / ' + meta.config.laps + ' 圈';
    const boostNumber = $('review-tools').hidden ? 0 : paintEffectTracks(clock);
    const caption = effectCaption(car);
    const effects = boostNumber && caption ? caption + '（第 ' + boostNumber + ' 段）' : caption;
    $('effect').textContent = effects; $('effect').hidden = !effects;
    const exFeedback = exceedFeedback(displayed, renderTime);
    $('ex-feedback').hidden = !exFeedback;
    if ($('ex-feedback').textContent !== exFeedback) $('ex-feedback').textContent = exFeedback;
    const attempt = latestDriftRequest(displayed, renderTime);
    const rejected = recentDriftRejection(attempt, renderTime);
    $('drift-rejected').hidden = !rejected;
    if ($('drift-rejected').textContent !== rejected) $('drift-rejected').textContent = rejected;
    if (physical && $('physics-comparison').open) {
      const last = attempt ? '最近起漂请求 · ' + driftRequestLabel(attempt) : '尚未发起漂移';
      if ($('last-drift-request').textContent !== last) $('last-drift-request').textContent = last;
    }
    const windowLabel = shortWindowLabel(displayed, car, bits, mode === 'driving');
    $('short-window').hidden = !windowLabel;
    if ($('short-window').textContent !== windowLabel) $('short-window').textContent = windowLabel;
    const feedback = nitroFeedbackAt(displayed, renderTime);
    $('nitro-use').hidden = !feedback;
    if ($('nitro-use').textContent !== feedback) $('nitro-use').textContent = feedback;
    $('seek').value = Math.round(clock);
    if (!$('review-tools').hidden) {
      const frames = reviewFrames(), index = Math.max(0, atTime(frames, clock)), count = frames.length;
      const caption = (reviewRun().videoTiming ? '原片帧 ' : physical ? '物理帧 ' : '采样帧 ') + (index + 1) + ' / ' + count;
      if ($('frame-count').textContent !== caption) $('frame-count').textContent = caption;
      $('prev-frame').disabled = !count || clock <= frames[0][0];
      $('next-frame').disabled = !count || clock >= frames.at(-1)[0];
    }
  }
  for (const label of stockLabels) {
    const ready = recording() && car?.nitroStock > 0;
    label.hidden = !ready;
    if (ready) {
      const count = ' · 可用 ' + car.nitroStock + ' 罐';
      if (label.textContent !== count) label.textContent = count;
    }
  }
  for (const b of buttons) {
    const required = Number(b.dataset.bit);
    if (required === 64) {
      b.hidden = !hasExceedControl(displayed);
      const label = b.querySelector('.ex-ready');
      const ready = recording() && car?.exceedReady && car?.exceedStartMs == null;
      label.hidden = !ready;
    }
    b.classList.toggle('active', (bits & required) === required);
  }
  if (mode === 'exporting') drawn?.requestFrame?.();
  if ((mode === 'exporting' || mode === 'playing' && !comparing) && clock >= length) {
    if (mode === 'exporting') {
      // Allow the compositor to deliver the requested final frame before closing the encoder.
      finishTimer ??= setTimeout(() => {
        if (recorder?.state === 'recording') { exportComplete = true; recorder.stop(); }
      }, Math.ceil(1000 / exportFps) + 15);
    } else { setMode('replay'); rememberPosition(); }
  } else if (active && !(mode === 'playing' && followsPresentedFrames())) schedulePaint();
}
function schedulePaint() { if (!frameRequest) frameRequest = requestAnimationFrame(paint); }
function setTrack() {
  $('track-name').textContent = selected()?.name || '';
  schedulePaint();
}
function selectSetup(config) {
  $('track').value = config.trackId; $('vehicle').value = config.vehicleId; $('laps').value = config.laps;
  setTrack();
}
function clearVideo() {
  if (videoUrl) URL.revokeObjectURL(videoUrl);
  videoUrl = null; $('download-video').hidden = true;
}
function takeTick() {
  if (!(meta.inputVersion >= 2)) return mask() | pendingPress;
  const changes = pendingMasks;
  pendingMasks = [];
  return changes.length > 1 ? changes : (changes[0] ?? mask());
}
function collect(now = performance.now()) {
  if (mode !== 'driving') return;
  const count = Math.min(32, Math.floor((now - mark) / 16));
  if (count <= 0) return;
  // A press and release between two physics ticks still sends the key-down command.
  queue.push(takeTick());
  if (count > 1) queue.push(...Array(count - 1).fill(mask()));
  pendingPress = 0; mark += count * 16;
  if (now - mark > 512) mark = now;
}
function pauseDrive() {
  if (mode === 'grid') { keys.clear(); pendingMasks = []; schedulePaint(); return; }
  if (mode !== 'driving') return;
  collect();
  if (pendingPress || pendingMasks.length) queue.push(takeTick());
  pendingMasks = meta.inputVersion >= 2 && mask() ? [0] : [];
  pendingPress = 0; keys.clear(); clock = run.result.timeMs;
  setMode('paused');
}
function changeKey(id, bit, down) {
  if (down && (bit & 64) && !hasExceedControl(run)) return;
  if (!acceptsKeys() || (down ? keys.get(id) === bit : !keys.has(id))) return;
  const waiting = mode === 'grid';
  if (!waiting) collect();
  const before = mask();
  if (down) keys.set(id, bit); else keys.delete(id);
  const after = mask();
  if (waiting && (after & 1)) {
    if (meta.inputVersion >= 2) {
      let held = 0;
      pendingMasks = [...new Set(keys.values())].map(key => held |= key);
    }
    mark = performance.now(); setMode('driving');
  } else if (!waiting && before !== after && meta.inputVersion >= 2) pendingMasks.push(after);
  if (mode === 'driving' && down) pendingPress |= bit;
  schedulePaint();
}
for (const down of [true, false]) window.addEventListener(down ? 'keydown' : 'keyup', event => {
  const bit = bindings[event.code];
  if (!bit || !acceptsKeys() || event.metaKey || event.altKey) return;
  if (bit === 64 && !hasExceedControl(run)) return;
  event.preventDefault();
  if (!event.repeat) changeKey(event.code, bit, down);
});
for (const b of buttons) {
  const group = b.closest('.touch-group');
  b.addEventListener('pointerdown', e => {
    if (!acceptsKeys() || e.button !== 0) return;
    e.preventDefault(); b.setPointerCapture(e.pointerId); changeKey('pointer' + e.pointerId, +b.dataset.bit, true);
  });
  if (group) b.addEventListener('pointermove', e => {
    const id = 'pointer' + e.pointerId;
    if (!keys.has(id) || !b.hasPointerCapture(e.pointerId)) return;
    const hit = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-bit]');
    if (!hit || !group.contains(hit)) return;
    const bit = Number(hit.dataset.bit);
    // Hold the throttle while sliding onto either acceleration control.
    changeKey(id, (bit === 32 || bit === 64) ? bit | (keys.get(id) & 1) : bit, true);
  });
  const release = e => changeKey('pointer' + e.pointerId, 0, false);
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) b.addEventListener(event, release);
}
window.addEventListener('blur', pauseDrive);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    pauseDrive();
    if (mode === 'playing') pauseReplay();
    if (mode === 'exporting') cancelExport?.('导出已中断，请保持此页可见后重试。');
  }
});
function accept(data) {
  meta = data.meta; ticks = data.ticks; run = data.run; snapshotAt = performance.now();
}
function rememberDrive(checkpoint) {
  window.history.replaceState({ ...window.history.state, driveRecording: checkpoint }, '');
}
const journalKey = id => 'kart-drive-pending:' + id;
window.addEventListener('pagehide', () => {
  if (!recording() && mode !== 'saving') return;
  pauseDrive();
  const checkpoint = { id: meta.id, from: ticks, keys: queue };
  // A reload may already have captured the history entry when pagehide fires.
  try { sessionStorage.setItem(journalKey(meta.id), JSON.stringify(checkpoint)); }
  catch { rememberDrive(checkpoint); }
});
async function openRun(id, resume = false, checkpoint, at = 0) {
  setMode('loading'); keys.clear(); pendingPress = 0; pendingMasks = []; queue = []; clearVideo(); msg('');
  const path = 'drives/' + id;
  let data = await api(path);
  // The server checks overlapping ticks, including batches already committed before the reload.
  for (let i = 0; i < (checkpoint?.keys?.length ?? 0) && data.meta.status !== 'saved'; i += 32) {
    data = await api(path + '/input', { from: checkpoint.from + i, keys: checkpoint.keys.slice(i, i + 32) });
  }
  if (!data.run) data = await api(path);
  accept(data); selectSetup(meta.config);
  try { sessionStorage.removeItem(journalKey(id)); } catch {}
  rememberDrive(meta.status === 'saved' ? null : { id });
  if (meta.inputVersion >= 2 && meta.status !== 'saved' && ticks) pendingMasks = [0];
  $('launch').value = meta.startBoosterWindow ? 'window' : 'normal';
  clock = meta.status === 'saved' ? Math.max(0,Math.min(at,run.result.timeMs)) : run.result.timeMs;
  view.paint(selected(), run, clock);
  await view.ready();
  $('seek').max = run.result.timeMs;
  if (meta.status === 'saved') {
    cues = driveCueTimes(run);
    setupPersonalReview();
    rememberPosition();
    setMode('replay');
    if (meta.exportError) msg('示范已保存。KSV 导出失败：' + meta.exportError);
  } else {
    await audio.prepare(meta.config.trackId, meta.config.vehicleId);
    if (resume && !document.hidden) beginDrive(); else setMode('paused');
    if (checkpoint) msg('已恢复到 ' + time(clock) + '，可以继续驾驶或保存这段示范。');
  }
}
async function saved(data) {
  await openRun(data.meta.id); await history();
}
async function flush() {
  if (flight) return flight;
  if (!queue.length) return;
  const batch = queue.slice(0, 32), from = ticks;
  flight = (async () => {
    const data = await api(endpoint('input'), { from, keys: batch });
    queue.splice(0, batch.length);
    if (data.meta.status === 'saved') { await saved(data); return; }
    accept(data); schedulePaint();
  })();
  try { await flight; } finally { flight = null; }
}
setInterval(() => {
  if (mode !== 'driving') return;
  collect();
  if (queue.length > 128) { pauseDrive(); msg('正在等待本地模拟器，恢复后可继续驾驶。'); }
  if (!flight && queue.length) flush().catch(e => { pauseDrive(); msg(e.message); });
}, 48);
async function finish() {
  pauseDrive(); setMode('saving'); msg('');
  try {
    if (flight) await flight;
    while (queue.length && mode === 'saving') await flush();
    if (mode === 'saving') await saved(await api(endpoint('finish'), {}));
  } catch (e) { setMode('paused'); msg(e.message + '，可再次保存。'); }
}
function beginDrive() {
  mark = performance.now();
  setMode(meta.startBoosterWindow && !ticks && !queue.length ? 'grid' : 'driving');
}
$('start').onclick = async () => {
  clearVideo(); msg(''); queue = []; keys.clear(); pendingPress = 0; pendingMasks = []; setMode('loading');
  try {
    accept(await api('drives', { trackId: selected().id, vehicleId: +$('vehicle').value, laps: +$('laps').value,
      startBoosterWindow: $('launch').value === 'window' }));
    rememberDrive({ id: meta.id });
    clock = 0; view.paint(selected(), run, 0);
    await Promise.all([view.ready(), audio.prepare(meta.config.trackId, meta.config.vehicleId)]);
    if (document.hidden) setMode('paused'); else beginDrive();
    await history().catch(e => msg(e.message));
  } catch (e) { setMode('idle'); msg(e.message); }
};
$('finish').onclick = finish;
$('pause').onclick = () => {
  msg('');
  if (mode === 'exporting') { cancelExport?.('已取消导出。'); return; }
  if (mode === 'driving') pauseDrive();
  else if (mode === 'paused') beginDrive();
  else if (mode === 'playing') pauseReplay();
  else if (mode === 'replay') {
    if (clock >= run.result.timeMs) { clock = 0; seekSource(); }
    previousPaint = performance.now(); setMode('playing');
  }
};
function pauseReplay() {
  readSourceClock();
  // pause() can leave a newer decoded frame on screen than the last frame callback.
  pauseAt(clock, true);
}
function pauseAt(timeMs, keepClip = false) {
  if (!keepClip) clearClip();
  clock = timeMs; previousPaint = performance.now(); setMode('replay'); seekSource(); rememberPosition();
}
function stepFrame(direction) {
  const frames = reviewFrames();
  if (!frames?.length || (mode !== 'playing' && mode !== 'replay')) return;
  if (mode === 'playing') readSourceClock();
  const target = adjacentFrameTime(frames, clock, direction);
  if (target === null) return;
  pauseAt(target, clip && target >= clip.from && target < clip.until);
}
$('prev-frame').onclick = () => stepFrame(-1);
$('next-frame').onclick = () => stepFrame(1);
$('replay-rate').onchange = () => {
  replayRate = Number($('replay-rate').value);
  original.defaultPlaybackRate = replayRate;
  if (comparing) original.playbackRate = replayRate;
};
function jumpToStockGain() {
  const times = motionEvents('stockGains');
  if (!times?.length || !['replay', 'playing'].includes(mode)) return;
  pauseAt(times.find(t => t > clock) ?? times[0]);
}
let timelineRun, timelineComparison = false;
const effectTracks = [];
function paintEffectTracks(timeMs) {
  const duration = reviewRun().result.timeMs;
  if (!duration || !effectTracks.length) return 0;
  $('effect-tracks').style.setProperty('--playhead', 100 * timeMs / duration + '%');
  let boostNumber = 0;
  for (const row of effectTracks) {
    const index = atTime(row.ranges, timeMs);
    const active = index >= 0 && timeMs < row.ranges[index][1] ? index : -1;
    if (active !== row.active) {
      row.track.children[row.active]?.classList.remove('current');
      row.track.children[active]?.classList.add('current');
      row.count.textContent = row.title + (active < 0 ? ' ×' : ' ' + (active + 1) + '/') + row.ranges.length;
      row.active = active;
    }
    if (row.displayedBoost) boostNumber = active + 1;
  }
  return boostNumber;
}
function syncTimeline() {
  const displayed = displayRun(), compareTracks = comparing && displayed !== run;
  const container = $('effect-tracks'), duration = reviewRun().result.timeMs;
  $('seek').max = duration;
  clock = Math.min(clock, duration);
  if (timelineRun !== displayed || timelineComparison !== compareTracks) {
    timelineRun = displayed;
    timelineComparison = compareTracks;
    effectTracks.length = 0;
    container.replaceChildren();
    addEffectTracks(container, displayed, duration, displayed !== run ? '复跑' : displayed.videoCues ? '原片' : '试玩');
    if (compareTracks) addEffectTracks(container, run, duration, '原片', 'source-');
  }
  container.hidden = !container.childElementCount;
}
const effectRows = { drifts: ['drift', '漂移'], shortBoosts: ['short', '小喷'], nitro: ['nitro', '氮气'], dual: ['dual', '双重加速'], exceed: ['exceed', 'EX 加速'] };
function addEffectTracks(container, replay, duration, label, prefix = '') {
  const effects = driveEffectRanges(replay);
  if (!duration || !replay.poses?.length && !replay.videoCues) return;
  for (const [key, [id, name]] of Object.entries(effectRows)) {
    const ranges = effects[key], title = label + name;
    if (key === 'exceed' && !ranges.length) continue;
    if (key === 'dual' && !ranges.length && !timelineComparison) continue;
    const count = document.createElement('span'), track = document.createElement('button');
    count.id = prefix + id + '-count';
    count.textContent = title + ' ×' + ranges.length;
    track.type = 'button'; track.id = prefix + id + '-track'; track.className = 'event-track ' + id;
    track.setAttribute('aria-label', '定位' + title + '片段');
    track.setAttribute('aria-describedby', count.id);
    track.title = '点击色带定位' + title + '，键盘激活跳到下一段';
    track.disabled = !ranges.length;
    for (const [start, end] of ranges) {
      const mark = document.createElement('i');
      mark.style.left = 100 * start / duration + '%';
      mark.style.width = 100 * (Math.min(end, duration) - start) / duration + '%';
      track.append(mark);
    }
    function selectRange(index) {
      selectClip(key, replay, ranges[index], index, ranges[index + 1]?.[0]);
      pauseAt(effectPreviewTime(ranges[index]), true);
    }
    track.onclick = event => {
      if (!event.detail) {
        const next = ranges.findIndex(([start]) => start > clock);
        selectRange(next < 0 ? 0 : next);
        return;
      }
      const bounds = track.getBoundingClientRect();
      const timeMs = duration * (event.clientX - bounds.left) / bounds.width;
      const previous = atTime(ranges, timeMs), next = previous + 1;
      // A shared boundary belongs to the new ignition. In a gap choose the closer end.
      const nearest = previous < 0 || (next < ranges.length &&
        ranges[next][0] - timeMs < timeMs - ranges[previous][1]) ? next : previous;
      selectRange(nearest);
    };
    effectTracks.push({ key, replay, track, count, title, ranges, active: -1, displayedBoost: !prefix && key === 'nitro' });
    container.append(count, track);
  }
}
// Leave enough time to see entry and recovery at normal speed.
const leadMs = 400;
let clip, loopingClip = false, stopAtClipEnd = false;
function clearClip() {
  stopAtClipEnd=false;
  clip = null;
  loopingClip = false;
  updateClipButtons();
}
function updateClipButtons() {
  $('review-section').value = clip?.key === 'section' ? String(clip.index) : '';
  $('loop-cue').hidden = !clip;
  $('loop-cue').setAttribute('aria-pressed', String(loopingClip));
  $('export-clip').hidden = !clip || $('video').hidden || $('video').disabled;
  if (clip) {
    const name = clip.label ?? ((clip.key === 'nitro' ? '放氮' : effectRows[clip.key][1]) + '片段 ' + (clip.index + 1));
    $('loop-cue').textContent = '循环' + name;
    $('export-clip').textContent = '导出' + name;
    $('export-clip').title = time(clip.from) + ' – ' + time(clip.until);
  }
}
function selectClip(key, replay, [start, end], index, nextStart) {
  clip = { key, replay, start, index, from: Math.max(0, start - leadMs),
    until: Math.min(replay.result.timeMs, end + leadMs, nextStart ?? Infinity) };
  updateClipButtons();
}
function restartClip() {
  clock = clip.from;
  previousPaint = performance.now();
  seekSource();
}
$('review-section').onchange = () => {
  const selected = $('review-section').value;
  if (selected === '') { clearClip(); return; }
  const index = Number(selected), section = run?.reviewSegments?.[index];
  if (!section || displayRun() !== run || !['replay', 'playing'].includes(mode)) return;
  loopingClip = false;
  clip = { key: 'section', index, replay: run, label: section.label, start: section.from,
    from: section.from, until: section.until };
  pauseAt(section.from, true);
  if (!comparing) setComparison(true);
  updateClipButtons();
};
$('loop-cue').onclick = () => {
  loopingClip = !loopingClip;
  $('loop-cue').setAttribute('aria-pressed', String(loopingClip));
  if (loopingClip) {
    restartClip();
    setMode('playing');
  }
};
function playOpening(animate) {
  const replay = displayRun(), release = replay?.stockEvents?.releases?.[0];
  if (!replay?.controls?.secondShort || !Number.isFinite(release)) return false;
  clip = { key: 'opening', index: 0, label: replay.transformSlots ? '开局变形对照' : '开局连喷', replay, start: 0, from: 0,
    until: Math.min(replay.result.timeMs, release + 1000) };
  loopingClip = false;
  pauseAt(0, true);
  if (animate) {
    stopAtClipEnd = true;
    setMode('playing');
  }
  return true;
}
$('play-opening').onclick = () => playOpening(true);
function playMotion(key, first = false, animate = true) {
  const events = motionEvents(key), replay = displayRun();
  if (!events.length) return false;
  const after = clip?.key === key && clip.replay === replay && (loopingClip || clock <= clip.start)
    ? clip.start : clock;
  const next = first ? 0 : events.findIndex(t => t > after);
  const index = next < 0 ? 0 : next, start = events[index];
  const ranges = effectTracks.find(track => track.key === key && track.replay === replay)?.ranges ?? [];
  const range = ranges[atTime(ranges, start)];
  if (range && range[1] > start) selectClip(key, replay, [start, range[1]], index, events[index + 1]);
  else clearClip();
  clock = animate ? Math.max(0, start - leadMs) : (range && range[1] > start ? effectPreviewTime([start, range[1]]) : start);
  previousPaint = performance.now(); seekSource(); setMode(animate ? 'playing' : 'replay');
  return true;
}
$('jump-drift').onclick = () => playMotion('drifts');
$('jump-short').onclick = () => playMotion('shortBoosts');
$('jump-stock').onclick = jumpToStockGain;
$('jump-nitro').onclick = () => playMotion('nitro');
$('seek').oninput = () => {
  clearClip(); stopAtClipEnd=false; clock = +$('seek').value; previousPaint = performance.now(); seekSource(); schedulePaint();
};
for (const field of ['track', 'vehicle', 'laps']) $(field).onchange = () => {
  run = null; meta = null; clock = 0; clearVideo(); msg(''); setMode('idle'); setTrack();
  window.history.replaceState({...window.history.state, driveRecording:null},'',
    './drive.html?'+new URLSearchParams({track:$('track').value,vehicle:$('vehicle').value,laps:$('laps').value}));
};

function personalLink(id,at=0) {
  const url=new URL('./drive.html',location.href);
  url.searchParams.set('drive',id);
  if (at>0) url.searchParams.set('at',Math.round(at));
  return url;
}
function rememberPosition() {
  if (meta?.status==='saved' && run?.controls?.source==='human-keyboard') {
    const url=personalLink(meta.id,clock);
    if (url.href!==location.href) window.history.replaceState(window.history.state,'',url);
  }
}
$('seek').addEventListener('change',rememberPosition);

function setupPersonalReview() {
  const events=humanDriveReview(run), filter=$('personal-type'), picker=$('personal-event');
  const names={drift:'漂移',nitro:'氮气',short:'小喷',ex:'EX 加速'};
  $('personal-summary').textContent=time(run.result.timeMs)+' · '+(run.result.completed?'完赛':'录制片段')+' · '+events.length+' 条操作与效果记录';
  $('personal-events').hidden=!events.length;
  filter.replaceChildren(new Option('全部',''));
  for (const [key,label] of Object.entries(names)) {
    const n=events.filter(e=>e.type===key).length;
    if (n) filter.add(new Option(label+'（'+n+'）',key));
  }
  function choices() {
    picker.replaceChildren();
    let nearest, best=Infinity;
    events.forEach((event,index)=>{
      if (filter.value && event.type!==filter.value) return;
      picker.add(new Option((event.time/1000).toFixed(3)+' 秒 · '+event.label,String(index)));
      const distance=Math.abs(event.time-clock);
      if (distance<best) {nearest=index; best=distance;}
    });
    if (nearest!==undefined) picker.value=String(nearest);
  }
  choices();
  function showInput() {
    const event=events[Number(picker.value)];
    if (!event) return;
    const t=event.inputTime, controls=run.controls;
    const sample=ms=>controls.samples?.[atTime(controls.samples,ms)]?.[2] ?? 0;
    const ordered=controls.orderedMasks?.[atTime(controls.orderedMasks,t)];
    const masks=[sample(t-1),...(ordered?.[0]===t ? ordered.slice(1) : [sample(t)])];
    const states=masks.filter((mask,i)=>i===0 || mask!==masks[i-1]).map(mask=>
      (controls.keyBits ?? ['油门','刹车','左转','右转','漂移','氮气','EX 加速']).filter((_,i)=>mask & (1<<i)).join(' + ') || '松开');
    $('personal-input').textContent=(t/1000).toFixed(3)+' 秒的物理步 · '+states.join(' → ');
    $('personal-keyframe').hidden=t===event.time;
  }
  const jump=()=>{ showInput(); pauseAt(events[Number(picker.value)].time); };
  filter.onchange=()=>{ choices(); if (picker.options.length) jump(); };
  if (events.length) showInput();
  picker.onchange=jump;
  const showRoad=()=>{
    const box=$('road').getBoundingClientRect();
    if (box.bottom<=0 || box.top>=innerHeight) $('road').scrollIntoView({block:'center'});
  };
  $('personal-keyframe').onclick=()=>{ pauseAt(events[Number(picker.value)].inputTime); showRoad(); };
  $('personal-jump').onclick=()=>{ jump(); showRoad(); };
  $('personal-clip').onclick=()=>{
    const index=Number(picker.value), event=events[index];
    clip={key:'input',index,replay:run,start:event.time,label:names[event.type]+'复盘片段',
      from:Math.max(0,event.time-1000),until:Math.min(run.result.timeMs,event.time+1000)};
    loopingClip=false;
    pauseAt(clip.from,true);
    stopAtClipEnd=true; previousPaint=performance.now(); setMode('playing'); showRoad();
  };
  const route=meta.trainingRoute;
  $('personal-learn').hidden=!meta.referenceId || route?.ready!==true;
  if (route?.ready) $('personal-learn').href='./?learn='+encodeURIComponent(meta.referenceId)+'#new-training';
  $('personal-training').textContent=route?.ready?'可用于训练的示范走线 '+route.meters.toFixed(1)+' 米。':
    (route?.reason ?? (meta.exportError?'学习录像导出失败：'+meta.exportError:''));
}

async function history() {
  const rows = await api('drives');
  $('empty').hidden = !!rows.length;
  $('history').replaceChildren(...rows.map(item => {
    const article = document.createElement('article'), title = document.createElement('strong'),
      info = document.createElement('small'), actions = document.createElement('div'), open = document.createElement('button');
    article.className = 'drive-item'; actions.className = 'actions'; open.className = 'button small';
    title.textContent = tracks.find(t => t.id === item.config.trackId)?.name || item.config.trackId;
    const isSaved = item.status === 'saved';
    info.textContent = new Date(item.createdAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) +
      ' · ' + time(item.ticks * 16) + (item.completed ? ' · 完赛' : '');
    open.textContent = isSaved ? '回看' : '继续驾驶';
    open.disabled = recording() || mode === 'loading' || mode === 'saving' || mode === 'exporting';
    if (isSaved) {
      const review=document.createElement('a');
      review.href=personalLink(item.id);
      review.textContent='回看'; review.className='button small drive-review-link'; review.inert=open.disabled;
      actions.append(review);
    } else {
      open.onclick = () => openRun(item.id,true).catch(e => { setMode('idle'); msg(e.message); });
      actions.append(open);
    }
    const link = (text, href) => { const a = document.createElement('a'); a.textContent = text; a.href = href; actions.append(a); };
    if (item.referenceId) link('KSV ↓', './api/replays/' + item.referenceId + '/original');
    if (isSaved) link('按键 JSON ↓', './api/drives/' + item.id + '/keys');
    article.append(title, info, actions); return article;
  }));
  return rows;
}
$('video').onclick = () => exportVideo(null);
$('export-clip').onclick = () => { if (clip) exportVideo(clip); };
async function exportVideo(segment) {
  const replay = segment?.replay ?? displayRun(), from = segment?.from ?? 0;
  const savedClock = clock, compareAfter = comparing && !!segment, loopAfter = loopingClip;
  const rearDetail = !!segment && $('drive-views').classList.contains('rear-detail');
  const restoreReview = () => {
    exportClip = null;
    if (segment) { clock = savedClock; clip = segment; loopingClip = loopAfter; }
    setMode('replay');
    if (compareAfter) { clock = savedClock; setComparison(true); }
    if (rearDetail) setRearDetail(true);
    schedulePaint();
  };
  clearVideo(); msg('');
  let source;
  setMode('loading');
  try {
    const includeSound = $('export-sound').value === 'game';
    const [, sound] = await Promise.all([view.ready(), includeSound ? audio.startCapture(meta.config.trackId, meta.config.vehicleId) : null]);
    clock = from; view.paint(selected(), replay, clock, rearDetail);
    if (document.hidden) throw Error('请保持此页可见后重试');
    const stream = view.captureStream(exportFps, drawVideoControls);
    source = stream.getVideoTracks()[0]; drawn = source;
    if (sound) stream.addTrack(sound);
    const mimeType = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4']
      .find(t => MediaRecorder.isTypeSupported(t));
    const writer = new MediaRecorder(stream, mimeType ? { mimeType } : {}), chunks = [];
    const id = meta.id;
    let suffix = replay === run ? '' : '-' + $('replay-view').value;
    if (segment) suffix += '-' + segment.key + '-' + (segment.index + 1) + '-' + from + '-' + segment.until + 'ms';
    let failed = false;
    cancelExport = message => {
      if (writer.state !== 'recording') return;
      failed = true; writer.stop(); msg(message);
    };
    writer.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    writer.onstop = () => {
      clearTimeout(finishTimer); finishTimer = cancelExport = null;
      source.stop(); audio.stopCapture(); view.stopCapture(); drawn = null; recorder = null;
      const complete = !failed && exportComplete && meta?.id === id;
      restoreReview();
      if (!complete) return;
      if (!chunks.length) { msg('浏览器未输出视频数据，请重试。'); return; }
      const blob = new Blob(chunks, { type: writer.mimeType });
      videoUrl = URL.createObjectURL(blob);
      const a = $('download-video'); a.href = videoUrl;
      a.download = 'Kart-' + id + suffix + (blob.type.includes('mp4') ? '.mp4' : '.webm'); a.hidden = false;
    };
    writer.onerror = e => { failed = true; msg(e.error?.message || '浏览器录制失败'); };
    recorder = writer; exportClip = segment; exportComplete = false; clock = from; exportOrigin = null; exportFrame = -1;
    writer.start(500); setMode('exporting');
    if (rearDetail) setRearDetail(true);
  } catch (e) { source?.stop(); audio.stopCapture(); view.stopCapture(); cancelExport = recorder = drawn = null; msg('无法导出视频：' + e.message); restoreReview(); }
}
try {
  const { resources, defaults } = await api('state');
  tracks = resources.tracks.filter(track => track.available);
  $('track').replaceChildren(...tracks.map(t => new Option(t.name, t.id)));
  $('vehicle').replaceChildren(...resources.vehicles.map(v => new Option(v.name, v.id)));
  selectSetup({ trackId: tracks.find(t => t.id === params.get('track'))?.id || tracks[0]?.id,
    vehicleId: resources.vehicles.find(v => String(v.id) === params.get('vehicle'))?.id ?? defaults.vehicleId,
    laps: /^[1-5]$/.test(params.get('laps')) ? params.get('laps') : defaults.laps });
  const drives = await history();
  let checkpoint = window.history.state?.driveRecording;
  const reference = params.get('reference');
  if (checkpoint && drives.some(item => item.id === checkpoint.id)) {
    try { checkpoint = JSON.parse(sessionStorage.getItem(journalKey(checkpoint.id))) ?? checkpoint; } catch {}
    await openRun(checkpoint.id, false, checkpoint);
  } else if (params.has('evolution') || params.has('bend') || params.has('experiment')) {
    const evolution = params.get('evolution');
    setMode('loading');
    const experiment=params.get('experiment');
    const replayPath = experiment ? 'experiment-file?'+new URLSearchParams({file:experiment}) : evolution ? 'highway-evolution/' + encodeURIComponent(evolution) + '/replay'
      : 'bend-training/' + encodeURIComponent(params.get('bend')) + '/' + encodeURIComponent(params.get('checkpoint') || 'imitation-16');
    run = await api(replayPath);
    meta = {config:run.signature}; cues = driveCueTimes(run);
    selectSetup(meta.config);
    clock = Math.max(0,Math.min(Number(params.get('at')) || 0,run.result.timeMs));
    view.paint(selected(),run,clock); await view.ready();
    $('seek').max = run.result.timeMs;
    setMode('replay');
    if (experiment) {
      msg('i5gs · 逐弯实验 · 两圈按键回放');
    } else if (evolution) {
      const select = document.createElement('select');
      select.id = 'evolution-section';
      select.setAttribute('aria-label', '选择圈次与弯段');
      for (const d of run.controls.skillDecisions)
        select.add(new Option('第 ' + d.lap + ' 圈 · ' + d.name, String(d.ms)));
      select.onchange = () => pauseAt(Number(select.value));
      const events = document.createElement('select');
      events.id = 'evolution-event';
      events.setAttribute('aria-label', '定位本段操作');
      events.onchange = () => {
        if (events.value !== '') pauseAt(Number(events.value));
        events.selectedIndex = 0;
      };
      $('corner-jumps').replaceChildren(select, events);
      $('corner-report').href = './api/highway-evolution/' + encodeURIComponent(evolution) + '/report';
      $('corner-report').textContent = '下载逐弯数据';
      $('corner-report').download = 'highway-' + evolution + '.json';
      msg('城镇高速 · 疾影 · 两圈组合跑法');
    } else {
      $('corner-report').href='./bend-training.html?' + new URLSearchParams({run:params.get('bend'), section:run.controls.skillSection ?? 'sharp', iteration:params.get('checkpoint')?.startsWith('repeat-')?'16':(params.get('checkpoint') || 'imitation-16').split('-')[1]});
      if (params.get('checkpoint')?.startsWith('repeat-')) $('corner-report').hash='repeat-results';
      $('corner-jumps').replaceChildren(...run.controls.skillDecisions.map(d=>{
        const jump=document.createElement('button');
        jump.type='button'; jump.className='button small'; jump.textContent=['定位入弯决策','定位持键决策','定位续漂决策','离地决策','松键拖漂决策','定位双喷决策'][d.phase];
        jump.onclick=()=>pauseAt(d.ms); return jump;
      }));
      if (params.get('checkpoint')?.startsWith('repeat-')) {
        const second=run.controls.driftStarts[1];
        const moments=[];
        if (second) moments.push([second.timeMs,'第二次起漂请求']);
        for (const [i,t] of (run.shortBoostActivations??[]).entries()) moments.push([t,'第 '+(i+1)+' 次小喷']);
        for (const [t,label] of moments) {
          const b=document.createElement('button');
          b.type='button'; b.className='button small'; b.textContent=label;
          b.onclick=()=>pauseAt(t+16);
          $('corner-jumps').append(b);
        }
      }
      if (run.controls.linkEvents) {
        $('corner-report').href = './bend-training.html?run=' + encodeURIComponent(params.get('bend')) + '#link-results';
        linkMoments = linkReplayMoments(run);
        for (const [time, label] of linkMoments) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'button small';
          button.textContent = label;
          button.onclick = () => pauseAt(time);
          $('corner-jumps').append(button);
        }
      }
      if(run.controls.skillSection==='drag'){
        $('corner-report').href='./bend-training.html?run='+encodeURIComponent(params.get('bend'))+'#drag-results';
        const d=run.controls.skillDecisions.find(d=>d.phase===4);
        if(d && run.controls.slideDuration>0) {
          const b=document.createElement('button');b.type='button';b.className='button small';b.textContent='定位侧滑计时终点';
          b.onclick=()=>pauseAt(d.ms+run.controls.slideDuration);$('corner-jumps').append(b);
        }
      }
      const landing=run.controls.landingEvents;
      if (landing) {
        $('corner-report').href='./bend-training.html?run='+encodeURIComponent(params.get('bend'))+'#landing-results';
        for (const [key,label] of [['request','按下漂移'],['landing','车轮着地'],['physicalStart','接地漂移生效'],['boost','小喷']]) {
          if(landing[key]==null)continue;
          const b=document.createElement('button');b.type='button';b.className='button small';b.textContent=label;
          b.onclick=()=>pauseAt(landing[key]);$('corner-jumps').append(b);
        }
      }
      const entry=run.controls.skillEntry??{speed:185,offset:0};
      msg((landing ? '终点前第二个下坡' : run.controls.skillSection === 'gentle' ? '高速缓弯' : '首个急右弯') + ' · 疾影 · 目标 '+entry.speed+' km/h · 偏移 '+entry.offset+' 米');
    }
  } else if (params.has('drive')) {
    const item=drives.find(d=>d.id===params.get('drive') && d.status==='saved');
    if (!item) throw Error('当前示范库中没有这份已保存的试玩录像。');
    const at=Number(params.get('at'));
    await openRun(item.id,false,null,Number.isFinite(at)?at:0);
  } else if (reference && /^[a-f0-9]{24}$/.test(reference)) {
    setMode('loading');
    run = await api('replays/' + reference + '/visual');
    cues = driveCueTimes(run);
    meta = { id: reference, config: run.signature };
    selectSetup(meta.config);
    const at = Number(params.get('at'));
    clock = Number.isFinite(at) ? Math.max(0, Math.min(at, run.result.timeMs)) : 0;
    view.paint(selected(), run, clock); await view.ready();
    $('source-video').href = './api/replays/' + reference + '/video';
    $('demo-video').hidden = !run.hasDemoVideo;
    if (run.hasDemoVideo) $('demo-video').href = './api/replays/' + reference + '/demo-video?download=1';
    if (/^[a-f0-9]{24}$/.test(run.trainingReferenceId ?? '')) {
      $('learn-reference').href = './?learn=' + run.trainingReferenceId;
      $('download-reference').href = './api/replays/' + run.trainingReferenceId + '/original';
      $('learn-reference').hidden = $('download-reference').hidden = false;
    }
    $('seek').max = run.result.timeMs;
    const sourceReplay = run.controls?.source === 'video-hud';
    for (const [index, section] of (run.reviewSegments ?? []).entries()) {
      $('review-section').add(new Option(section.label + ' · ' + (section.from / 1000).toFixed(1) + ' 秒', String(index)));
    }
    setMode('replay');
    if (run.physicsComparison && params.get('view') === 'physics') {
      $('replay-view').value = run.physicsComparison.hasStartWindowRun && params.get('start') === 'window' ? 'physics-start' : 'physics';
      if ($('replay-view').value === 'physics-start' && params.get('tap') === 'first-short' && Number.isFinite(run.physicsComparison.throttleTapMs))
        $('replay-view').value = 'physics-tap';
      if ($('replay-view').value === 'physics-tap' && params.get('shift') === 'early' && run.physicsComparison.earlyShift)
        $('replay-view').value = 'physics-shift';
      if ($('replay-view').value === 'physics-start' && params.get('tap') === 'two-short' && run.physicsComparison.secondShort)
        $('replay-view').value = params.get('body') === 'native' && run.physicsComparison.hasTransformRun ? 'physics-transform' : 'physics-two-short';
      if ($('replay-view').value === 'physics-transform' && params.get('exit') === 'early' && run.physicsComparison.firstDriftRelease)
        $('replay-view').value = 'physics-exit';
      if ($('replay-view').value === 'physics-exit' && params.get('vehicle') === 'model' && run.physicsComparison.hasModelPhysics)
        $('replay-view').value = 'physics-model';
      await selectReplayView();
    }
    if (sourceReplay && [...$('replay-rate').options].some(o => o.value === params.get('rate'))) {
      $('replay-rate').value = params.get('rate');
      $('replay-rate').onchange();
    }
    if (sourceReplay && params.get('focus') === 'rear') setRearDetail(true);
    if (sourceReplay && params.get('compare') === '1') setComparison(true);
    if (sourceReplay && !params.has('at')) {
      const animate = !document.hidden && !matchMedia('(prefers-reduced-motion: reduce)').matches;
      const effect = new Map([['drift', 'drifts'], ['short', 'shortBoosts'], ['nitro', 'nitro'], ['dual', 'dual'], ['exceed', 'exceed']]).get(params.get('effect'));
      const selectedClip = params.get('effect') === 'opening' ? playOpening(animate) : effect && playMotion(effect, true, animate);
      if (selectedClip) {
        if (clip && params.get('loop') === '1') {
          loopingClip = true; $('loop-cue').setAttribute('aria-pressed', 'true');
        }
      } else if (animate) {
        previousPaint = performance.now(); setMode('playing');
      }
    }
  } else setMode('idle');
} catch (e) { setMode('idle'); msg(e.message); }
new ResizeObserver(schedulePaint).observe($('road'));
