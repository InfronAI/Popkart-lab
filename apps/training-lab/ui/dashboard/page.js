import { trajectoryRun } from '../replay/ksv-trajectory.js';
import { renderMethodGuide } from './method-guide.js';
import { renderSearchMap } from './search-map.js';
import { syncRaceGuide } from './race-guide.js';
import { trainingMethods } from '../../src/training-methods.mjs';
import { $, escape, running, labels, count, time, percentage } from './presentation.js';
import { renderChart } from './training-chart.js';
import { createHistoryTable, historyRecordId, historyReplayLink } from './experiment-history.js';
import { createDecisionPanel, policyOrigin } from '../../public/decision-panel.js';
import { createRaceView, effectTimeline, effectCaption, liveWindow } from '../../public/telemetry-scene.js';
import { actionKeys, actionIndexAt, adjacentFrameTime, controlDocument, controlsCsv, archivedTaskLink, taskReplayQuery, KEY_LABELS, keyMaskAt, networkProbabilities, policyNames } from '../../public/controls.js';
import { auditKartwebCompatibility, buildKartwebTrajectory, buildExportFilename } from '../../src/kartweb-export.mjs';
import { drawVideoControls } from '../drive/video-overlay.js';
const APP_BASE = location.pathname.startsWith('/ai-lab/') ? '/ai-lab' : '';
const apiPath = url => APP_BASE + url;
document.getElementById('login-refresh').addEventListener('click', () => location.reload());
let state, selectedTrack = 'village_R01', selectedTask = null, trackFilter = 'all', taskFilter = 'all';
let replay = null, replayFrame = 0, playing = false, liveMode = false, replayClock = 0, lastAnimation = 0;
let toastTimer, livePending = false, liveSpeed = 1;
let replayTaskId = null, replayKind = 'latest', replayRequest = 0, controlsPage = 0, activeControl = -2;
let selectedExperiment = null, monitorMessage = '';
let videoExport = null, exportedVideoUrl = null;
const EXPORT_FPS = 30;
const CONTROLS_PAGE_SIZE = 100;
const currentTask = () => state?.tasks.find(t => t.id === selectedTask);
const referenceDrafts = new Map();
let previewKey = null, previewPending = false;
const currentTrack = () => state?.resources.tracks.find(t => t.id === selectedTrack);

async function api(url, data) {
  const response = await fetch(apiPath(url), data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Kart-AI': '1' }, body: JSON.stringify(data) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `请求失败 ${response.status}`);
  return result;
}
function toast(message, error = false) {
  clearTimeout(toastTimer); $('toast').textContent = message; $('toast').classList.toggle('error', error); $('toast').hidden = false;
  toastTimer = setTimeout(() => $('toast').hidden = true, error ? 7000 : 3500);
}
async function busy(button, fn, label = '处理中…') {
  const original = button.textContent; button.disabled = true; button.textContent = label;
  try { return await fn(); } catch (e) { toast(e.message, true); }
  finally { button.disabled = false; button.textContent = original; }
}
function setConnection(connected) {
  $('connection-dot').classList.toggle('online', connected);
  $('connection-text').textContent = connected ? (state?.online ? `${state.user.name} · 在线` : '本地服务在线') : '连接中断 · 重连中';
}
function mapSvg(track, color = '#d5f778') {
  if (!track?.route?.length) return '<svg viewBox="0 0 100 70"><path d="M20 48 L35 25 L70 22 L82 40 L65 55 L20 48" fill="none" stroke="#53636e" stroke-width="3" stroke-dasharray="4 5"/><text x="50" y="43" fill="#697f89" text-anchor="middle" font-size="20">?</text></svg>';
  const route = track.route, xs = route.map(p => p[0]), ys = route.map(p => p[1]);
  const minX = Math.min(...xs), minY = Math.min(...ys), dx = Math.max(...xs) - minX || 1, dy = Math.max(...ys) - minY || 1;
  const scale = Math.min(86 / dx, 57 / dy), ox = (100 - dx * scale) / 2, oy = (70 - dy * scale) / 2;
  const pts = route.map(p => `${((p[0] - minX) * scale + ox).toFixed(1)},${((p[1] - minY) * scale + oy).toFixed(1)}`).join(' ');
  const start = route[0];
  return `<svg viewBox="0 0 100 70" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="#32443d" stroke-width="6" stroke-linejoin="round"/><polyline points="${pts}" fill="none" stroke="${color}" stroke-width="1.8" stroke-linejoin="round"/><circle cx="${(start[0] - minX) * scale + ox}" cy="${(start[1] - minY) * scale + oy}" r="3" fill="${color}" stroke="#172322" stroke-width="1.2"/></svg>`;
}
function renderTracks() {
  const search = $('track-search').value.trim().toLowerCase();
  const tracks = state.resources.tracks.filter(t => (!search || `${t.id} ${t.name}`.toLowerCase().includes(search)) &&
    (trackFilter !== 'ready' || t.available) && (trackFilter !== 'trained' || state.tasks.some(job => job.config.trackId === t.id)));
  $('track-list').innerHTML = tracks.length ? tracks.map(t => `<button class="track-card ${t.id === selectedTrack ? 'active' : ''} ${t.available ? '' : 'unavailable'}" data-track="${t.id}" title="${escape(t.reason || t.note)}"><span class="track-thumb">${mapSvg(t, t.id === selectedTrack ? '#d5f778' : '#859c96')}</span><span class="track-copy"><strong>${escape(t.name)}</strong><small>${t.id}</small><span class="track-status">${t.available ? '● 可训练 · 静态检查通过' : '○ 暂不支持'}</span></span></button>`).join('') : '<div class="loading">没有符合条件的地图</div>';
  $('track-count').textContent = `${state.resources.tracks.filter(t => t.available).length} / ${state.resources.tracks.length} 可用`;
  $('worker-info').textContent = `${state.tasks.filter(running).length} 个任务 · ${state.capacity} 个训练槽位`;
}
function renderTrack() {
  const t = currentTrack(); if (!t) return;
  $('mobile-track-name').textContent = t.name;
  $('bend-training-link').hidden = t.id !== 'village_R01';
  $('track-title').textContent = t.name; $('hero-map').innerHTML = mapSvg(t);
  $('track-meta').textContent = `${t.id} · 速度档 7 · ${t.sections || '—'} 段路线`;
  $('track-admission').textContent = t.available ? '✓ 静态几何、闭环路线与起点检查通过' : `暂不可训练：${t.reason}`;
  $('track-length').textContent = t.length ? count(Math.round(t.length)) : '—';
  $('start-button').disabled = !t.available;
  $('start-button').title = t.reason || '';
}
function policyHash(config) {
  return config.exceedFadeSteps ? state.resources.fadeSourceHash : config.exceedPolicy ? state.resources.exceedSourceHash : state.resources.sourceHash;
}
function renderParents() {
  const supportsEx = [1587, 1574, 1636].includes(Number($('vehicle').value));
  $('ex-policy-field').hidden = !supportsEx;
  if (!supportsEx) $('ex-policy').value = 'off';
  const exceedPolicy = $('ex-policy').value !== 'off';
  const old = $('parent').value;
  const [referenceId = '', player = '0'] = $('reference').value.split(':');
  $('reference-note').hidden = !referenceId;
  for (const link of document.querySelectorAll('[data-drive]'))
    link.href = './drive.html?' + new URLSearchParams({ track: selectedTrack, vehicle: $('vehicle').value, laps: $('laps').value });
  const matches = state.tasks.filter(t => t.hasModel && !!t.config.exceedPolicy === exceedPolicy && !!t.config.exceedFadeSteps === ($('ex-policy').value === 'fade') && (!t.signature || t.signature.sourceHash === policyHash(t.config)) && t.config.trackId === selectedTrack && t.config.vehicleId === Number($('vehicle').value) && t.config.laps === Number($('laps').value) && (t.config.referenceId || '') === referenceId && (t.config.referencePlayer || 0) === Number(player));
  $('parent').innerHTML = '<option value="">全新模型 · 按种子随机初始化</option>' + matches.map(t => `<option value="${t.id}:latest">${escape(t.name)} · 最近模型</option>${t.hasBest ? `<option value="${t.id}:best">${escape(t.name)} · 最佳模型</option>` : ''}`).join('');
  if ([...$('parent').options].some(o => o.value === old)) $('parent').value = old;
  $('preview-first').disabled = !currentTrack()?.available || previewPending;
  invalidatePreview();
}
const { renderTasks, refreshHistory, selectMethod, recordAt } = createHistoryTable(api, () => ({
  state, selectedTrack, selectedTask, taskFilter,
  selectedExperiment: selectedExperiment && historyRecordId(selectedExperiment),
}));
function renderModels() {
  const tasks = state.tasks.filter(t => t.hasModel);
  $('model-count').textContent = tasks.length;
  $('models-list').innerHTML = tasks.length ? tasks.map(t => `<section class="panel model-card"><span class="model-tag">${t.hasBest ? 'BEST + LATEST' : 'LATEST CHECKPOINT'}</span><h3>${escape(t.name)}</h3><p>${t.id}</p><dl><dt>赛道 / 车型</dt><dd>${t.config.trackId} / ${t.config.vehicleId}</dd><dt>训练步数</dt><dd>${count(t.steps)}</dd><dt>最佳完整比赛</dt><dd class="best-value">${time(t.bestMs)}</dd><dt>来源</dt><dd>${escape(policyOrigin(t))}</dd><dt>规则版本</dt><dd>${escape(t.signature?.rules || '待续训校验')}</dd></dl><div class="actions"><button class="button small" data-export="${t.id}" data-kind="latest">最近模型 ↓</button>${t.hasBest ? `<button class="button small" data-export="${t.id}" data-kind="best">最佳模型 ↓</button>` : ''}<button class="button small" data-open-task="${t.id}">查看任务 ↗</button><a class="button small" href="${APP_BASE}/api/tasks/${t.id}/log">回合日志 ↓</a></div></section>`).join('') : '<section class="panel empty-small"><span>◇</span><strong>模型库还是空的</strong><p>完成第一轮训练后，检查点会自动出现在这里。</p></section>';
}
function renderSettings() {
  const s = state.settings; $('key-dot').classList.toggle('ready', s.hasKey);
  $('coach-state').textContent = s.hasKey ? s.model || '请配置模型' : '自带 API Key';
}
function render() {
  renderTracks(); renderTrack(); renderReferences(); renderParents(); renderChart(currentTask()); renderTasks(); renderModels(); renderSettings(); renderReplays();
  renderMonitorActions();
}

function replayName(r) {
  return (r.supersededBy ? '旧版 · ' : '') + escape(r.filename);
}
function renderReferences() {
  const rows = (state.replays || []).filter(r => r.trackId === selectedTrack);
  $('reference').innerHTML = '<option value="">不用录像 · 默认赛道路线</option>' + rows.flatMap(r => r.players.map(p =>
    `<option value="${r.id}:${p.index}">${escape(p.name)} · ${replayName(r)}</option>`)).join('');
  const select = $('reference');
  const saved = referenceDrafts.get(selectedTrack);
  if (saved !== undefined && [...select.options].some(o => o.value === saved)) {
    select.value = saved;
    return;
  }
  const config = currentTask()?.config;
  const previous = rows.find(r => r.id === config?.referenceId && !r.supersededBy);
  if (previous?.players.some(p => p.index === config.referencePlayer)) {
    select.value = previous.id + ':' + config.referencePlayer;
    return;
  }
  const calibrated = rows.filter(r => !r.supersededBy && r.reconstruction === 'video-lane-estimate' &&
    r.players.some(p => p.index === r.videoClock?.player));
  if (calibrated.length === 1) select.value = calibrated[0].id + ':' + calibrated[0].videoClock.player;
}

let lastReplayList;
function renderReplays() {
  if (state.replays && lastReplayList === state.replays) return;
  const rows = state.replays || [];
  const unchanged = lastReplayList && JSON.stringify(lastReplayList) === JSON.stringify(rows);
  lastReplayList = rows;
  if (unchanged) return;
  if ($('replay-count')) $('replay-count').textContent = count(rows.length);
  $('replays-list').innerHTML = rows.length ? rows.map(r => {
    const supported = state.resources.tracks.some(t => t.id === r.trackId && t.available);
    const video = r.videoReference ? r : rows.find(other => other.id === r.visualReferenceId && other.videoReference);
    const referenceLinks = video ? `<a class="button small" href="${APP_BASE}/drive.html?reference=${video.id}">三维估算回放 ↗</a><a class="button small" href="${APP_BASE}/api/replays/${video.id}/video">观看原声实录 ↗</a>` : '';
    const sourceNote = r.reconstruction === 'video-lane-estimate' ? escape(r.note || '横向走线按原片路标估算。') : r.videoReference ? '车速与亮键来自视频。空间轨迹按赛道中心线估算。' : '';
    return `<section id="replay-${r.id}" class="panel model-card" tabindex="-1"><span class="model-tag">KSV v${r.headerVersion} · ${r.players.length} 位车手</span><h3>${replayName(r)}</h3><p>${escape(r.trackId)} · 文件标记成绩 ${time(r.recordedBestMs > 0 ? r.recordedBestMs : null)}</p>${sourceNote ? `<p>${sourceNote}</p>` : ''}${r.players.map(p => `<div class="replay-person"><div><strong>${escape(p.name)}</strong><small>车型 ${p.kart} · ${count(p.frameCount)} 帧 · ${time(p.durationMs)} · ${(p.distance / 1000).toFixed(2)} km</small></div><div class="actions"><button class="button small" data-watch="${r.id}" data-player="${p.index}">观看 3D 跑法</button><button class="button small" data-learn="${r.id}" data-player="${p.index}" ${supported ? '' : 'disabled'}>${supported ? '学习这位车手 ↗' : '地图暂不支持训练'}</button></div></div>`).join('')}<div class="actions">${referenceLinks}<a class="button small" href="${APP_BASE}/api/replays/${r.id}/dataset">轨迹数据 JSON ↓</a><a class="button small" href="${APP_BASE}/api/replays/${r.id}/original">原始 .ksv ↓</a><a class="button small" href="${APP_BASE}/api/replays/${r.id}/repack">重新封装 .ksv ↓</a></div></section>`;
  }).join('') : '<section class="panel empty-small"><span>↝</span><strong>导入第一份玩家录像</strong><p>支持网页版导出的 .ksv，也可导入原生 v8 / v9 / v11 / v12 录像。</p></section>';
  const currentCard = document.getElementById(location.hash.slice(1));
  if (currentCard && $('replays-list').contains(currentCard)) currentCard.setAttribute('aria-current', 'location');
}
function updateTask(task) {
  const index = state.tasks.findIndex(t => t.id === task.id);
  const previous = state.tasks[index];
  if (!previous || previous.status!==task.status) queueMicrotask(()=>refreshHistory());
  if (index < 0) state.tasks.unshift(task); else state.tasks[index] = task;
  if (!selectedTask && task.config.trackId === selectedTrack) selectedTask = task.id;
  render();
  if (!selectedExperiment && selectedTask === task.id && previous && running(previous) && !running(task) && task.hasReplay) {
    loadReplay(task, 'latest', { autoplay: task.status === 'completed', scroll: false }).catch(e => toast(e.message, true));
  }
}
function clearReplay() {
  cancelVideoExport();
  clearExportedVideo();
  replayRequest++; replay = null; replayTaskId = null; liveMode = false; playing = false;
  selectedExperiment = null; monitorMessage = '';
  replayClock = 0; replayFrame = 0; controlsPage = 0; activeControl = -2;
  $('replay-label').textContent = '实际轨迹'; $('live-toggle').textContent = '看实时训练';
  $('play-pause').textContent = '▶'; renderReplayDetails(); drawReplay();
}
function chooseTrack(id) {
  selectedTrack = id; selectedTask = state.tasks.find(t => t.config.trackId === id)?.id || null;
  clearReplay();
  if ($('history-scope').value) refreshHistory(true);
  render(); drawReplay();
}
function chooseTask(id, { load = true, scroll = false } = {}) {
  const task = state.tasks.find(t => t.id === id); if (!task) return;
  const changed = selectedTask !== id || !!selectedExperiment;
  if (selectedTrack !== task.config.trackId) chooseTrack(task.config.trackId);
  if (changed) {
    const c = task.config;
    referenceDrafts.set(selectedTrack, c.referenceId ? c.referenceId + ':' + (c.referencePlayer ?? 0) : '');
  }
  if (changed) $('ex-policy').value = task.config.exceedFadeSteps ? 'fade' : task.config.exceedPolicy ? 'on' : 'off';
  selectedTask = id; $('vehicle').value = task.config.vehicleId; $('laps').value = task.config.laps;
  if (changed || scroll) clearReplay();
  render();
  if (load && (changed || scroll) && task.hasReplay) {
    loadReplay(task, scroll && task.hasBestReplay ? 'best' : 'latest', {
      autoplay: false, scroll, at: scroll ? 0 : null, inline: scroll,
    }).catch(e => toast(e.message, true));
  } else if (scroll) {
    if (!task.hasReplay && running(task)) {
      liveMode = true;
      $('live-toggle').textContent = '实时中';
      $('replay-label').textContent = '实时训练 · 最近轨迹';
    }
    renderReplayDetails();
    scrollToMonitor();
  }
}
renderMethodGuide();
const pageNames = { 'training-methods': '训练优化方案', 'search-map': '搜索技术图谱', 'race-guide': '分段跑法', dashboard: '训练工作台', models: '模型库' };
const menuToggle = $('menu-toggle');
const trackToggle = $('track-toggle');

function syncPage() {
  if (!$('login-panel').hidden) return;
  const hash = location.hash.slice(1);
  const replayTarget = /^replay-[a-f0-9]{24}$/.test(hash);
  const replaysSection = hash === 'replays';
  const methodTarget = hash.startsWith('method-') && Object.hasOwn(trainingMethods, hash.slice(7));
  const historyTarget = hash.startsWith('experiments-') && Object.hasOwn(trainingMethods, hash.slice(12));
  const guideTarget = /^race-guide(?:-rival|-\d+(?:-\d+)?)?$/.test(hash);
  const page = guideTarget ? 'race-guide' : methodTarget ? 'training-methods' : Object.hasOwn(pageNames, hash) ? hash : 'dashboard';
  for (const key of Object.keys(pageNames)) $(`${key}-page`).hidden = key !== page;
  for (const link of document.querySelectorAll('[data-page]')) {
    link.classList.toggle('active', link.dataset.page === page);
    if (link.dataset.page === page) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  $('menu-label').textContent = pageNames[page];
  if (page === 'search-map') renderSearchMap($('search-map-page'));
  if (guideTarget && playing) { playing = false; $('play-pause').textContent = '▶'; }
  syncRaceGuide($('race-guide-page'), guideTarget ? hash : null);
  if (page === 'dashboard') requestAnimationFrame(drawReplay);
  if (methodTarget) {
    $(hash).focus({preventScroll:true});
    $(hash).scrollIntoView({block:'start'});
  }
  if (historyTarget) selectMethod(hash.slice(12));
  if (hash === 'new-training') $('new-training').open = true;
  if (replaysSection) requestAnimationFrame(() => $('replays-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  const previousCard = $('replays-list').querySelector('[aria-current="location"]');
  previousCard?.removeAttribute('aria-current');
  if (replayTarget) requestAnimationFrame(() => {
    const card = $(hash);
    if (location.hash !== '#' + hash || !card) return;
    card.setAttribute('aria-current', 'location');
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: 'start' });
  });
}

function showPage(page) {
  if (location.hash !== '#' + page) history.pushState(null, '', '#' + page);
  syncPage();
}

function closeMenu() {
  menuToggle.setAttribute('aria-expanded', 'false');
}
menuToggle.addEventListener('click', () => {
  menuToggle.setAttribute('aria-expanded', String(menuToggle.getAttribute('aria-expanded') !== 'true'));
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && menuToggle.getAttribute('aria-expanded') === 'true') {
    closeMenu();
    menuToggle.focus();
  }
});
document.addEventListener('click', event => {
  if (!event.target.closest('#workspace-nav, #menu-toggle')) closeMenu();
});
document.querySelector('.topbar').addEventListener('focusout', event => {
  if (!event.currentTarget.contains(event.relatedTarget)) closeMenu();
});
trackToggle.addEventListener('click', () => {
  trackToggle.setAttribute('aria-expanded', String(trackToggle.getAttribute('aria-expanded') !== 'true'));
});
window.addEventListener('hashchange', syncPage);
document.addEventListener('click', event => {
  const href = event.target.closest('a')?.getAttribute('href');
  if (href === '#new-training') $('new-training').open = true;
  if (href === location.hash && href?.startsWith('#experiments-')) syncPage();
});
function download(task, kind = 'latest', action = 'model') {
  const a = document.createElement('a'); a.href = `${APP_BASE}/api/tasks/${task.id}/${action}?kind=${kind}&download=1`; a.download = ''; a.click();
}
function loadReplay(task, kind = 'latest', { autoplay = true, scroll = true, at = null, inline = false } = {}) {
  const path = `/api/tasks/${task.id}/replay?kind=${kind}&camera=1&inventory=1&rewards=1&sounds=1&wheels=1&reference=1`;
  return loadMonitorReplay(path, kind === 'best' ? '最佳完赛' : '最近一次', { task, kind, autoplay, scroll, at, inline });
}
async function loadMonitorReplay(path, label, { task, kind, autoplay, scroll, at, inline }) {
  const request = ++replayRequest;
  if (inline) {
    monitorMessage = '正在读取回放…';
    renderReplayDetails();
    if (scroll) scrollToMonitor();
  }
  try {
    const data = await api(path);
    if (request !== replayRequest || (task && (selectedTask !== task.id || selectedExperiment))) return;
    if (!data?.result || !data.frames?.length) throw new Error('回放数据不完整');
    if (task) {
      replayTaskId = task.id; replayKind = kind;
      $('replay-kind').value = kind;
    }
    displayReplay(data, label, { autoplay, at });
    if (scroll && !inline) scrollToMonitor();
  } catch (error) {
    if (request !== replayRequest) return;
    if (!inline) throw error;
    console.error('[training-lab] loadMonitorReplay failed:', path, error);
    const stackLines = String(error?.stack || '').split('\n').slice(1).map(s => s.trim()).filter(Boolean);
    const loc = stackLines.map(s => s.match(/([^/\s()]+\.js(?:\?[^:\s()]*)?:\d+:\d+)/)?.[1]).find(Boolean) || stackLines[0]?.slice(0, 60);
    monitorMessage = `回放读取失败 · ${error.message}${loc ? ` (${loc})` : ''}`;
    renderReplayDetails();
  }
}
function displayReplay(data, label, { autoplay = false, at = 0 } = {}) {
  monitorMessage = '';
  replay = data; replayFrame = 0; replayClock = 0;
  controlsPage = 0; activeControl = -2; $('follow-controls').checked = true;
  playing = autoplay; liveMode = false; $('live-toggle').textContent = '看实时训练';
  $('replay-label').textContent = `${label} · ${replay.result.completed ? time(replay.result.timeMs, 3) : reasonLabel(replay.result.reason)}`;
  $('play-pause').textContent = playing ? 'Ⅱ' : '▶';
  renderReplayDetails(); seekReplay(at ?? (autoplay ? 0 : replay.result.timeMs));
}
function scrollToMonitor() {
  const monitor = $('race-monitor');
  monitor.querySelector('h3').focus({ preventScroll: true });
  monitor.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function experimentFileParam(record) {
  const link = record && historyReplayLink(record);
  if (!link) return null;
  const url = new URL(link, location.href);
  if (url.origin !== location.origin || url.pathname !== `${APP_BASE}/drive.html`) return null;
  return url.searchParams.get('experiment');
}
function experimentReplayPath(record) {
  const link = historyReplayLink(record);
  if (!link) return null;
  const url = new URL(link, location.href);
  if (url.origin !== location.origin || url.pathname !== `${APP_BASE}/drive.html`) return null;
  const params = url.searchParams;
  const file = params.get('experiment'), evolution = params.get('evolution'), bend = params.get('bend');
  if (file) return '/api/experiment-file?' + new URLSearchParams({ file });
  if (evolution) return `/api/highway-evolution/${encodeURIComponent(evolution)}/replay`;
  if (bend) return `/api/bend-training/${encodeURIComponent(bend)}/${encodeURIComponent(params.get('checkpoint') || 'imitation-16')}`;
  return null;
}
function chooseExperiment(record) {
  clearReplay();
  selectedExperiment = record;
  const path = experimentReplayPath(record);
  $('replay-label').textContent = '实验结果';
  renderMonitorActions(); renderTasks(); drawReplay();
  if (path) return loadMonitorReplay(path, '实验回放', { inline: true, scroll: true });
  monitorMessage = '该记录未保存可播放的跑图与按键。';
  renderReplayDetails();
  scrollToMonitor();
}
function renderMonitorActions() {
  const task = currentTask();
  $('evaluate-model').disabled = !!selectedExperiment || !task?.hasModel || running(task);
  $('replay-kind').disabled = !!selectedExperiment;
  $('replay-kind').options[1].disabled = !task?.hasBestReplay;
  $('live-toggle').disabled = !!selectedExperiment;
}
function reasonLabel(reason) { return { finished: '完整完赛', 'off-track': '偏离赛道', stuck: '停止推进', timeout: '达到时限', 'invalid-state': '状态异常' }[reason] || '未完成'; }
function renderReplayDetails() {
  const result = replay?.result, trace = replay?.controls?.samples ? replay.controls : null;
  const task = currentTask();
  $('replay-seek').max = result?.timeMs ?? 0;
  const savedTime = liveMode ? null : selectedExperiment ? selectedExperiment.ms : task?.bestMs;
  $('run-summary').hidden = !result && savedTime == null;
  $('run-outcome').textContent = result?.completed ? '完整完赛' : liveMode ? '试跑中' : replay?.controls?.source === 'ksv' ? 'KSV 录像' : result ? reasonLabel(result.reason) : selectedExperiment?.metric || (task && !selectedExperiment ? '任务最佳' : '记录成绩');
  $('run-outcome').classList.toggle('complete', !!result?.completed);
  $('run-time').textContent = time(result?.timeMs ?? savedTime, 3);
  $('run-progress').textContent = percentage(result?.progress);
  const hits = result?.collisions ?? selectedExperiment?.hits;
  $('run-collisions').textContent = hits == null ? '—' : `${hits} 次`;
  const phases = { training: '训练采样', evaluation: '整场评估', 'model-run': '模型试跑' };
  const taskPhase = !replay && !liveMode ? '暂无回放' : phases[replay?.run?.phase] ||
    (liveMode ? (task?.pendingEvaluation ? '实时试跑' : '训练现场') : '历史回放');
  $('replay-task-name').textContent = selectedExperiment || task
    ? [selectedExperiment?.name ?? task?.name, monitorMessage || (selectedExperiment ? '' : taskPhase),
      replay?.run && `${count(replay.run.trainingSteps)} 训练步`].filter(Boolean).join(' · ')
    : '训练完成后，在这里直接查看试跑结果。';
  $('replay-empty-message').textContent = monitorMessage || (liveMode ? '正在等待实时训练轨迹…'
    : task ? '该任务暂无可播放的跑图与按键。' : '选择训练任务或实验后，即可查看实际轨迹。');
  const telemetry = $('full-telemetry');
  const experimentLink = selectedExperiment && historyReplayLink(selectedExperiment);
  telemetry.hidden = !experimentLink;
  if (experimentLink) telemetry.href = experimentLink;
  telemetry.textContent = '独立窗口打开 ↗';
  const timeline = effectTimeline(replay);
  const motionCounts = timeline ? '漂移 ' + timeline.drifts.length + ' 段 · 氮气喷射 ' + timeline.nitro.length + ' 段' : '本录像缺少漂移和加速状态';
  $('boost-count').textContent = !replay ? '' : liveMode ? '实时行驶状态' : motionCounts;
  $('next-drift').hidden = liveMode || !timeline?.drifts.length;
  $('next-boost').hidden = liveMode || !timeline?.nitro.length;
  const boostDemo = state?.replays.find(r => r.id === 'a5464d5badb575d3f13b6591' && r.videoReference);
  $('boost-example').hidden = liveMode || !!timeline?.nitro.length || !boostDemo;
  if (boostDemo) $('boost-example').href = './drive.html?reference=' + boostDemo.id + '&effect=nitro&loop=1';
  else $('boost-example').removeAttribute('href');
  const audit = liveMode ? null : auditKartwebCompatibility(replay);
  const expFile = selectedExperiment ? experimentFileParam(selectedExperiment) : null;
  const ksvId = selectedExperiment?.ksvReplayId || null;
  const available = !liveMode && !!audit?.canExportActions;
  $('actions-json').disabled = !available; $('actions-csv').disabled = !available;
  $('export-trajectory').disabled = liveMode || !audit?.canExportTrajectory;
  $('replay-download').disabled = liveMode || !(ksvId || (audit?.canExportKsv && (replayTaskId || expFile)));
  const noteEl = $('kartweb-export-note');
  if (noteEl) {
    if (!replay || liveMode || !audit) {
      noteEl.hidden = true;
      noteEl.className = 'kartweb-export-note';
      noteEl.textContent = '';
    } else {
      const icon = audit.level === 'ready' ? '✓' : audit.level === 'warn' ? '⚠' : '✕';
      const extra = audit.warnings.length > 1 ? `（另：${audit.warnings.slice(1).join('；')}）` : '';
      noteEl.hidden = false;
      noteEl.className = `kartweb-export-note ${audit.level}`;
      noteEl.textContent = `kartweb.app 上传检查：${icon} ${audit.headline}${extra}`;
    }
  }
  const canExportVideo = !!replay?.frames?.length && !liveMode && typeof window.MediaRecorder === 'function' && !!HTMLCanvasElement.prototype.captureStream;
  $('export-video').disabled = !canExportVideo && !videoExport;
  $('controls-note').textContent = trace ? (liveMode ? '实时片段，打开任务结果可导出完整记录。' : '按默认键位显示实际操作。Ctrl 表示尝试使用氮气。') : replay ? '这份回放缺少完整按键记录。' : '尚未载入按键记录。';
  $('controls-count').textContent = `${count(trace?.samples.length)} 条${liveMode ? ' · 实时片段' : ''}`;
  renderControlsTable(); updateControls();
}
function renderControlsTable() {
  const trace = replay?.controls?.samples ? replay.controls : null, samples = trace?.samples || [], pages = Math.ceil(samples.length / CONTROLS_PAGE_SIZE);
  controlsPage = Math.max(0, Math.min(controlsPage, pages - 1));
  $('controls-empty').hidden = samples.length > 0;
  $('controls-page').textContent = `${pages ? controlsPage + 1 : 0} / ${pages}`;
  $('controls-prev').disabled = controlsPage === 0;
  $('controls-next').disabled = controlsPage >= pages - 1;
  const offset = controlsPage * CONTROLS_PAGE_SIZE;
  $('controls-body').innerHTML = samples.slice(offset, offset + CONTROLS_PAGE_SIZE).map(([start, end, id], i) => {
    const action = trace.definitions[id], keys = actionKeys(action);
    return `<tr data-control-index="${i + offset}"><td>${time(start)}<small>${start} ms</small></td><td>${end - start} ms</td><td><strong>${escape(action.name)}</strong><small>${escape(keys.map(k => KEY_LABELS[k]).join(' + ') || '全部松开')}</small></td><td><button class="button small" data-control-seek="${start}" aria-label="定位到 ${start} 毫秒">定位</button></td></tr>`;
  }).join('');
  activeControl = -2;
}
function updateControls() {
  const trace = replay?.controls?.samples ? replay.controls : null;
  const index = trace ? actionIndexAt(trace.samples, replayClock) : -1;
  const action = index >= 0 ? trace.definitions[trace.samples[index][2]] : null;
  const keys = actionKeys(action);
  document.querySelectorAll('[data-key]').forEach(key => {
    if (key.dataset.key === 'Space') key.hidden = replay?.signature?.action !== 'kart-ex-15-v1' && !trace?.definitions?.some(a => a.exceed);
    const active = keys.includes(key.dataset.key);
    key.classList.toggle('pressed', active); key.setAttribute('aria-label', `${KEY_LABELS[key.dataset.key]}：${active ? '按下' : '松开'}`);
  });
  $('playback-time').textContent = `${time(replayClock, 3)} / ${time(replay?.result.timeMs || 0, 3)}`;
  const f = replay?.frames?.[replayFrame];
  $('replay-action').textContent = `${trace ? action?.name || '按键已松开' : f && replay.actions ? `${replay.actions[f[5]] || '—'}（抽样）` : replay?.controls?.source === 'ksv' ? 'KSV 轨迹回放' : '—'}${f && f[8] != null ? ` · 碰撞 ${f[8]}` : ''}`;
  if (index === activeControl) return;
  if (index >= 0 && $('follow-controls').checked && Math.floor(index / CONTROLS_PAGE_SIZE) !== controlsPage) {
    controlsPage = Math.floor(index / CONTROLS_PAGE_SIZE); renderControlsTable();
  }
  $('controls-body').querySelector('.current')?.classList.remove('current');
  const row = $('controls-body').querySelector(`[data-control-index="${index}"]`);
  if (row) {
    row.classList.add('current');
    const wrap = $('control-table-wrap');
    if ($('follow-controls').checked) {
      const y = row.getBoundingClientRect().top - wrap.getBoundingClientRect().top;
      if (y < 42 || y + row.offsetHeight > wrap.clientHeight) wrap.scrollTop += y - 60;
    }
  }
  activeControl = index;
}
function seekReplay(ms) {
  if (!replay?.frames?.length) return;
  const maxMs = Number.isFinite(replay.result?.timeMs) ? replay.result.timeMs : (replay.frames.at(-1)?.[0] ?? 0);
  const target = Number.isFinite(ms) ? ms : 0;
  replayClock = Math.max(0, Math.min(target, maxMs));
  let lo = 0, hi = replay.frames.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if ((replay.frames[mid]?.[0] ?? Infinity) <= replayClock) lo = mid + 1; else hi = mid; }
  replayFrame = Math.max(0, lo - 1); drawReplay();
}
function exportControls(csv) {
  try {
    if (liveMode || !replay) throw new Error('请先打开回放，再导出按键。');
    const context = selectedExperiment
      ? { experiment: selectedExperiment.name, replayUrl: historyReplayLink(selectedExperiment) }
      : { taskId: replayTaskId, replayKind, artifactId: replay.artifactId };
    const document = controlDocument(replay, context);
    const blob = new Blob([csv ? controlsCsv(document) : JSON.stringify(document, null, 2)], { type: csv ? 'text/csv;charset=utf-8' : 'application/json' });
    const link = window.document.createElement('a'), url = URL.createObjectURL(blob);
    const filename = buildExportFilename(replay, `-actions.${csv ? 'csv' : 'json'}`, selectedExperiment ? '' : `${replayTaskId}-${replayKind}`);
    link.href = url; link.download = filename;
    link.click(); setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast(`已导出 ${filename}（${count(document.operations.length)} 条操作记录）`);
  } catch (e) { toast(e.message, true); }
}
let gameAudio = () => {};
import('../../public/race-assets/sound.js').then(({ createRaceAudio }) => {
  gameAudio = createRaceAudio($('game-sound'), message => toast(message, true));
}).catch(() => { $('game-sound').disabled = true; });
function pauseAndSeek(ms) {
  playing = false; $('play-pause').textContent = '▶'; seekReplay(ms);
}
const decisionPanel = createDecisionPanel($('inline-decisions'), pauseAndSeek);
const gameView = createRaceView($('replay-canvas'), message => toast(message, true), $('boost-blur'), { getReplays: () => state?.replays, redraw: drawReplay, seek: pauseAndSeek });
const reviewFrames = () => replay?.poses?.length ? replay.poses : replay?.frames;
if (new URLSearchParams(location.search).get('view') === 'map') {
  $('game-view').value = 'map';
  gameView.setMode('map');
}
$('game-view').addEventListener('change', () => { gameView.setMode($('game-view').value); drawReplay(); });
function drawReplay() {
  const frames = reviewFrames();
  $('frame-steps').hidden = liveMode || !frames?.length;
  $('previous-frame').disabled = !frames?.length || replayClock <= (frames[0]?.[0] ?? 0);
  $('following-frame').disabled = !frames?.length || replayClock >= (frames.at(-1)?.[0] ?? 0);
  $('replay-seek').disabled = liveMode || !frames?.length;
  $('play-pause').disabled = !frames?.length;
  const trackId = replay?.signature?.trackId ?? selectedExperiment?.track;
  const track = state?.resources.tracks.find(item => item.id === trackId) ?? currentTrack();
  const car = gameView.paint(track, replay, replayClock);
  gameAudio(car, track?.id, replay?.signature?.vehicleId, liveMode || playing || !!videoExport,
    videoExport ? 1 : Number($('playback-speed').value), liveMode, replay?.liveId || replay?.artifactId || replay);
  const experimentLink = selectedExperiment && historyReplayLink(selectedExperiment);
  $('full-telemetry').hidden = !experimentLink;
  if (experimentLink) $('full-telemetry').href = experimentLink;
  $('replay-empty').hidden = !!car; $('telemetry').hidden = !car;
  const task = selectedExperiment ? undefined : state?.tasks.find(t => t.id === (replayTaskId ?? selectedTask));
  decisionPanel(replay, replayClock, liveMode, task, state?.replays.find(r => r.id === task?.config.referenceId));
  if (!car) return;
  $('replay-speed').innerHTML = `${Math.round(car.speed)} <small>km/h</small>`;
  const effects = effectCaption(car);
  $('race-boost').hidden = !effects;
  $('race-boost').textContent = effects;
  $('replay-time').textContent = time(replayClock);
  $('replay-seek').value = Math.floor(replayClock);
  updateControls();
}
function clearExportedVideo() {
  if (exportedVideoUrl) { URL.revokeObjectURL(exportedVideoUrl); exportedVideoUrl = null; }
  const dl = $('download-video');
  if (dl) { dl.hidden = true; dl.removeAttribute('href'); }
}
function cancelVideoExport(reason) {
  if (!videoExport) return;
  const active = videoExport;
  active.failed = true;
  if (active.recorder.state === 'recording') active.recorder.stop();
  else active.cleanup();
  if (reason) toast(reason, true);
}
function drawDashboardVideoOverlay(ctx, car, run) {
  drawVideoControls(ctx, car, run);
  const w = ctx.canvas.width, h = ctx.canvas.height, scale = Math.min(w / 960, h / 540);
  const vw = w / scale, vh = h / scale;
  const mask = keyMaskAt(run, car.time);
  const title = selectedExperiment?.name || currentTask()?.name || '';
  const actionLabel = $('replay-action')?.textContent || (mask != null ? Object.entries(KEY_LABELS).filter(([, bit]) => mask & bit).map(([k]) => k).join(' + ') : '');
  const effect = effectCaption(car);
  const decisions = run?.decisions;
  let decision = null;
  if (decisions?.length) {
    let lo = 0, hi = decisions.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (decisions[mid].timeMs <= car.time) lo = mid + 1; else hi = mid; }
    decision = decisions[Math.max(0, lo - 1)];
  }
  ctx.save();
  ctx.scale(scale, scale);

  // Bottom telemetry + decision HUD bar (aligned right of keycaps)
  const lines = [];
  if (title) lines.push(title);
  lines.push(`${Math.round(car.speed)} km/h  ·  ${time(car.time, 3)}${effect ? '  ·  ' + effect : ''}`);
  if (actionLabel && actionLabel !== '—') lines.push(`操作：${actionLabel}`);
  if (decision) {
    const probs = decision.logits ? networkProbabilities(decision.logits) : null;
    const pAct = probs && Number.isInteger(decision.action) ? probs[decision.action] : null;
    const parts = [];
    if (pAct != null) parts.push(`P=${(pAct * 100).toFixed(1)}%`);
    if (Number.isFinite(decision.value)) parts.push(`V=${decision.value.toFixed(2)}`);
    if (Number.isFinite(decision.reward)) parts.push(`R=${decision.reward >= 0 ? '+' : ''}${decision.reward.toFixed(3)}`);
    if (parts.length) lines.push(`决策：${parts.join(' · ')}`);
  } else if (mask != null) {
    const bits = [];
    if (mask & 1) bits.push('油门');
    if (mask & 2) bits.push('刹车');
    if (mask & 4) bits.push('左转');
    if (mask & 8) bits.push('右转');
    if (mask & 16) bits.push('漂移');
    if (mask & 32) bits.push('氮气');
    if (mask & 64) bits.push('EX');
    const overlap = (mask & 4) && (mask & 8) && (mask & 16) ? ' · 叠键反打' : '';
    lines.push(`决策：mask ${mask} (${bits.join('+') || '滑行'}${overlap})`);
  }

  ctx.font = '600 13px system-ui, sans-serif';
  const padX = 12, padY = 8, lineH = 19;
  const boxW = Math.min(440, Math.max(...lines.map(t => ctx.measureText(t).width)) + padX * 2);
  const boxH = lines.length * lineH + padY * 2;
  const boxX = vw - boxW - 12;
  const boxY = vh - boxH - 12;

  ctx.fillStyle = 'rgba(16, 25, 30, 0.88)';
  ctx.fillRect(boxX, boxY, boxW, boxH);
  ctx.strokeStyle = 'rgba(201, 244, 89, 0.35)';
  ctx.lineWidth = 1;
  ctx.strokeRect(boxX + 0.5, boxY + 0.5, boxW - 1, boxH - 1);

  ctx.textAlign = 'left';
  for (let i = 0; i < lines.length; i++) {
    ctx.fillStyle = i === 0 ? '#c9f459' : i === 1 ? '#ffffff' : '#cfe0e8';
    ctx.fillText(lines[i], boxX + padX, boxY + padY + 13 + i * lineH);
  }
  ctx.restore();
}
async function startVideoExport() {
  if (videoExport) { cancelVideoExport('已取消 3D 视频导出'); return; }
  if (liveMode || !replay?.frames?.length) { toast('请先打开一条回放，再导出 3D 视频。', true); return; }
  if (typeof window.MediaRecorder !== 'function' || !HTMLCanvasElement.prototype.captureStream) {
    toast('当前浏览器不支持视频录制，请使用新版 Chrome / Edge / Safari。', true); return;
  }
  if (document.hidden) { toast('请保持当前页面可见后再导出视频。', true); return; }
  clearExportedVideo();
  const btn = $('export-video');
  const exportReplay = replay;
  const savedClock = replayClock;
  const trackId = exportReplay.signature?.trackId ?? selectedExperiment?.track ?? selectedTrack;
  const vehicleId = exportReplay.signature?.vehicleId ?? 1587;
  const rawName = (selectedExperiment?.name || currentTask()?.name || `replay-${replayTaskId || '3d'}`)
    .replace(/[\\/:*?"<>|\s]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  playing = false; $('play-pause').textContent = '▶';
  btn.textContent = '准备 3D 场景…';
  let videoTrack = null, audioTrack = null;
  try {
    await gameView.ready();
    if (replay !== exportReplay) return;
    if ($('game-sound').getAttribute('aria-pressed') === 'true' && typeof gameAudio.startCapture === 'function') {
      try { audioTrack = await gameAudio.startCapture(trackId, vehicleId); } catch { audioTrack = null; }
    }
    seekReplay(0);
    await new Promise(r => requestAnimationFrame(r));
    if (replay !== exportReplay) return;
    seekReplay(0);
    const stream = gameView.captureStream(EXPORT_FPS, drawDashboardVideoOverlay);
    videoTrack = stream.getVideoTracks()[0];
    if (audioTrack) stream.addTrack(audioTrack);
    // Record in WebM VP8/VP9 first (avoids Chrome macOS MediaRecorder MP4 black-frame bug), then transcode to standard H.264 MP4 via /api/export-mp4.
    const mimeType = ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4']
      .find(t => MediaRecorder.isTypeSupported(t));
    const recorderOpts = mimeType ? { mimeType, videoBitsPerSecond: 6_000_000 } : { videoBitsPerSecond: 6_000_000 };
    const recorder = new MediaRecorder(stream, recorderOpts);
    const chunks = [];
    const cleanup = (keepBusyLabel = false) => {
      if (videoExport?.recorder === recorder) videoExport = null;
      videoTrack?.stop();
      audioTrack?.stop();
      gameAudio.stopCapture?.();
      gameView.stopCapture();
      if (!keepBusyLabel) {
        btn.textContent = '导出 MP4 视频';
        btn.disabled = !replay?.frames?.length || liveMode;
      }
    };
    const session = {
      recorder, videoTrack, replay: exportReplay, origin: null, frame: -1,
      duration: Math.max(100, exportReplay.result?.timeMs ?? exportReplay.frames.at(-1)?.[0] ?? 0),
      complete: false, failed: false, cleanup, savedClock,
    };
    recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    recorder.onerror = e => { session.failed = true; toast('视频录制失败：' + (e.error?.message || '未知错误'), true); };
    recorder.onstop = async () => {
      const ok = !session.failed && session.complete && chunks.length > 0;
      cleanup(ok);
      if (replay === exportReplay) seekReplay(session.savedClock);
      if (session.failed || !session.complete) return;
      if (!chunks.length) { toast('浏览器未生成视频数据，请重试。', true); return; }
      const rawBlob = new Blob(chunks, { type: recorder.mimeType || mimeType || 'video/webm' });
      let finalBlob = rawBlob;
      let ext = rawBlob.type.includes('mp4') ? 'mp4' : 'webm';
      try {
        btn.disabled = true;
        btn.textContent = '正在封装标准 MP4…';
        const resp = await fetch(apiPath('/api/export-mp4'), {
          method: 'POST',
          headers: { 'Content-Type': rawBlob.type || 'video/webm', 'X-Kart-AI': '1' },
          body: rawBlob,
        });
        if (!resp.ok) throw new Error(await resp.text());
        finalBlob = await resp.blob();
        ext = 'mp4';
      } catch (err) {
        if (ext !== 'mp4') toast('MP4 转码暂不可用，已回退导出原始 WebM：' + err.message, true);
      } finally {
        btn.textContent = '导出 MP4 视频';
        btn.disabled = !replay?.frames?.length || liveMode;
      }
      const fileName = `${rawName || 'kart-3d'}-3d.${ext}`;
      exportedVideoUrl = URL.createObjectURL(finalBlob);
      const dl = $('download-video');
      dl.href = exportedVideoUrl; dl.download = fileName; dl.hidden = false;
      const a = document.createElement('a');
      a.href = exportedVideoUrl; a.download = fileName; a.click();
      toast(`已导出 3D 视频：${fileName}`);
    };
    videoExport = session;
    btn.textContent = '正在录制 0%（点击取消）';
    recorder.start(500);
  } catch (e) {
    videoTrack?.stop(); audioTrack?.stop(); gameAudio.stopCapture?.(); gameView.stopCapture();
    videoExport = null; btn.textContent = '导出 MP4 视频';
    toast('无法导出 MP4 视频：' + e.message, true);
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden && videoExport) cancelVideoExport('页面切到后台，3D 视频导出已中止');
});
function animate(now) {
  if (videoExport) {
    if (videoExport.recorder.state === 'recording' && replay === videoExport.replay) {
      videoExport.origin ??= now;
      const elapsed = Math.max(0, now - videoExport.origin);
      const index = Math.floor(elapsed * EXPORT_FPS / 1000);
      if (elapsed >= videoExport.duration) {
        seekReplay(videoExport.duration);
        videoExport.videoTrack?.requestFrame?.();
        videoExport.complete = true;
        videoExport.recorder.stop();
      } else if (index !== videoExport.frame) {
        videoExport.frame = index;
        seekReplay(Math.min(videoExport.duration, Math.round(index * 1000 / EXPORT_FPS)));
        videoExport.videoTrack?.requestFrame?.();
        const pct = Math.min(99, Math.round((elapsed / videoExport.duration) * 100));
        $('export-video').textContent = `正在导出 ${pct}%（点击取消）`;
      }
    }
  } else if (liveMode && replay?.frames?.length) {
    seekReplay(Math.min(replay.frames.at(-1)?.[0] ?? 0, replayClock + liveSpeed * Math.min(now - (lastAnimation || now), 200)));
  } else if (playing && replay?.frames?.length && !liveMode) {
    seekReplay(replayClock + Math.min(now - (lastAnimation || now), 200) * Number($('playback-speed').value));
    if (replayClock >= replay.result.timeMs) { playing = false; $('play-pause').textContent = '▶'; drawReplay(); }
  }
  lastAnimation = now; requestAnimationFrame(animate);
}

$('track-search').addEventListener('input', () => state && renderTracks());
$('track-list').addEventListener('click', e => { const b = e.target.closest('[data-track]'); if (b) { chooseTrack(b.dataset.track); if (trackToggle.offsetWidth) { trackToggle.setAttribute('aria-expanded', 'false'); trackToggle.focus(); } } });
document.querySelectorAll('[data-track-filter]').forEach(b => b.addEventListener('click', () => { trackFilter = b.dataset.trackFilter; document.querySelectorAll('[data-track-filter]').forEach(n => n.classList.toggle('active', n === b)); renderTracks(); }));
document.querySelectorAll('[data-task-filter]').forEach(b => b.addEventListener('click', () => { taskFilter = b.dataset.taskFilter; document.querySelectorAll('[data-task-filter]').forEach(n => n.classList.toggle('active', n === b)); refreshHistory(true); }));
$('workspace-nav').addEventListener('click', event => {
  const link = event.target.closest('[data-page]');
  if (!link || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  showPage(link.dataset.page);
  closeMenu();
  const heading = $(`${link.dataset.page}-page`).querySelector('h1');
  heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
  window.scrollTo(0, 0);
});
for (const id of ['vehicle', 'laps', 'ex-policy']) $(id).addEventListener('change', renderParents);
function trainingDraft() {
  const [parentId, parentCheckpoint] = $('parent').value.split(':');
  const [referenceId = '', referencePlayer = '0'] = $('reference').value.split(':');
  return { parentId, parentCheckpoint,
    config: { trackId: selectedTrack, exceedPolicy: $('ex-policy').value !== 'off', exceedFadeSteps: $('ex-policy').value === 'fade' ? Math.ceil(Number($('budget').value) / 2) : 0, vehicleId: Number($('vehicle').value), laps: Number($('laps').value), totalSteps: Number($('budget').value), seed: Number($('seed').value), learningRate: Number($('learning-rate').value), evaluationEpisodes: Number($('eval-episodes').value), guidance: Number($('guidance').value), referenceId, referencePlayer: Number(referencePlayer) } };
}
function invalidatePreview() {
  if (previewKey !== null && previewKey !== JSON.stringify(trainingDraft())) {
    previewKey = null;
    $('preview-result').replaceChildren();
    $('preview-result').hidden = true;
  }
}
$('train-form').addEventListener('input', invalidatePreview);
$('train-form').addEventListener('change', invalidatePreview);
$('preview-first').onclick = async () => {
  if (previewPending || !state || !currentTrack()?.available || !$('train-form').reportValidity()) return;
  previewPending = true;
  $('preview-first').disabled = true;
  const draft = trainingDraft(), key = JSON.stringify(draft);
  previewKey = key;
  const result = $('preview-result');
  result.hidden = false;
  result.textContent = '正在试算起跑后的第一次决策…';
  try {
    const data = await api('/api/tasks/preview', draft);
    if (previewKey !== key || JSON.stringify(trainingDraft()) !== key) return;
    const d = data.decision, raw = networkProbabilities(d, data.guidance);
    const percent = n => (n * 100).toFixed(2) + '%';
    const origin = data.checkpoint ? '继承「' + data.checkpoint.name + '」' +
      (data.checkpoint.kind === 'best' ? '最佳' : '最近') + '检查点' +
      (Number.isInteger(data.checkpoint.steps) ? '（' + data.checkpoint.steps.toLocaleString() + ' 步）' : '') :
      '种子 ' + data.seed + ' 随机初始化';
    const lines = [origin + ' · PPO 策略网络',
      '路线建议“' + policyNames[d.guide] + '”，引导强度 ' + data.guidance + '，概率 ' +
        percent(raw[d.guide]) + ' → ' + percent(d.probabilities[d.guide]) + '。',
      '按概率抽到“' + policyNames[d.action] + '”（' + percent(d.probabilities[d.action]) + '），执行 ' +
        (d.endMs - d.timeMs) + ' ms，本步奖励 ' + d.reward.toFixed(4) + '。'];
    if (data.exceedImitation) lines.push('EX 预训练取自参考路线上的模拟驾驶，得到 ' +
      data.exceedImitation.releaseLabels + ' 个释放样本，完成 ' + data.exceedImitation.batches + ' 批模仿更新。');
    if (data.checkpoint?.savedAt && ['running', 'loading', 'pausing', 'stopping'].includes(state.tasks.find(t => t.id === draft.parentId)?.status)) {
      lines.push('预览使用 ' + new Date(data.checkpoint.savedAt).toLocaleString('zh-CN') + ' 保存的检查点。训练开始时会读取所选检查点的当时版本。');
    }
    if (draft.config.referenceId) {
      const parts = d.rewardParts;
      lines.push('示范权重 ' + data.imitationWeight + '，走线奖励 ' +
        (Number.isFinite(parts?.referenceLine) ? parts.referenceLine.toFixed(4) : '未计入') + '，速度奖励 ' +
        (Number.isFinite(parts?.referenceSpeed) ? parts.referenceSpeed.toFixed(4) : '未计入') + '。');
    }
    result.replaceChildren(...lines.map(line => { const p = document.createElement('p'); p.textContent = line; return p; }));
    const details = document.createElement('details'), title = document.createElement('summary');
    title.textContent = '查看 ' + d.probabilities.length + ' 个动作的起跑概率';
    const table = document.createElement('table'), head = table.createTHead().insertRow(), rows = table.createTBody();
    table.setAttribute('aria-label', '起跑首步动作分布');
    for (const name of ['动作', '网络输出', '加入引导后']) {
      const th = document.createElement('th');
      th.scope = 'col'; th.textContent = name; head.append(th);
    }
    d.probabilities.forEach((prob, i) => {
      const row = rows.insertRow();
      row.insertCell().textContent = policyNames[i] + (i === d.action ? '（已采样）' : '');
      row.insertCell().textContent = percent(raw[i]);
      row.insertCell().textContent = percent(prob);
    });
    details.append(title, table); result.append(details);
  } catch (error) {
    if (previewKey === key) result.textContent = error.message;
  } finally {
    previewPending = false;
    $('preview-first').disabled = !currentTrack()?.available;
  }
};
$('train-form').addEventListener('submit', e => {
  e.preventDefault(); if (!state || !currentTrack().available) return;
  busy($('start-button'), async () => {
    const task = await api('/api/tasks', { ...trainingDraft(), name: $('task-name').value });
    updateTask(task); chooseTask(task.id); liveMode = true; $('live-toggle').textContent = '● 实时中'; toast('训练已加入队列');
  }, '创建任务…');
});
$('tasks-body').addEventListener('click', async e => {
  const row = e.target.closest('[data-history-index]');
  const record = row && recordAt(Number(row.dataset.historyIndex));
  if (!record) return;
  const link = e.target.closest('a');
  if (link) {
    if (!link.hasAttribute('data-history-play') || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
  }
  const task = state.tasks.find(item => item.id === record.taskId);
  if (!task) return chooseExperiment(record);
  const button = e.target.closest('[data-action]');
  const action = button?.dataset.action;
  if (!action || action === 'replay') return chooseTask(task.id, { scroll: true });
  if (action === 'model') return download(task, task.hasBest ? 'best' : 'latest');
  await busy(button, async () => updateTask(await api(`/api/tasks/${task.id}/control`, { action })));
});
$('models-list').addEventListener('click', e => {
  const exp = e.target.closest('[data-export]'), open = e.target.closest('[data-open-task]');
  if (exp) download(state.tasks.find(t => t.id === exp.dataset.export), exp.dataset.kind);
  if (open) { chooseTask(open.dataset.openTask); showPage('dashboard'); }
});
$('import-model').addEventListener('click', () => $('model-file').click());
$('model-file').addEventListener('change', async () => {
  const file = $('model-file').files[0]; if (!file) return;
  await busy($('import-model'), async () => { if (file.size > 4 * 1024 * 1024) throw new Error('模型文件不能超过 4 MB');
    let checkpoint; try { checkpoint = JSON.parse(await file.text()); } catch { throw new Error('不是有效的 JSON 模型文件'); }
    updateTask(await api('/api/models/import', { name: file.name.replace(/\.json$/i, ''), checkpoint })); toast('模型已导入，已验证规则兼容性');
  }); $('model-file').value = '';
});
$('live-toggle').addEventListener('click', () => {
  if (!currentTask()) return toast('请先选择或创建一个训练任务');
  if (!liveMode && !running(currentTask())) return loadReplay(currentTask(), 'latest').catch(e => toast(e.message, true));
  replayRequest++; monitorMessage = '';
  liveMode = !liveMode; playing = false; $('play-pause').textContent = '▶';
  $('live-toggle').textContent = liveMode ? '实时中' : '看实时训练';
  if (liveMode) $('replay-label').textContent = '实时训练 · 最近轨迹';
  renderReplayDetails(); drawReplay();
});
$('play-pause').addEventListener('click', () => {
  if (!replay?.frames?.length) return toast('请先打开任务回放');
  if (liveMode) return loadReplay(currentTask(), 'latest').catch(e => toast(e.message, true));
  if (replayClock >= replay.result.timeMs) seekReplay(0);
  playing = !playing; $('play-pause').textContent = playing ? 'Ⅱ' : '▶'; drawReplay();
});
for (const [id, key] of [['next-drift', 'drifts'], ['next-boost', 'nitro']]) {
  $(id).addEventListener('click', () => {
    const starts = effectTimeline(replay)?.[key];
    if (liveMode || !starts?.length) return;
    playing = true;
    $('play-pause').textContent = 'Ⅱ';
    seekReplay(starts.find(t => t > replayClock) ?? starts[0]);
  });
}
$('replay-seek').addEventListener('input', () => {
  if (!replay?.frames?.length) return;
  playing = false; $('play-pause').textContent = '▶';
  if (liveMode) return toast('实时训练只显示现场片段；点击「查看结果」后可拖动完整时间轴');
  seekReplay(Number($('replay-seek').value));
});
for (const [id, direction] of [['previous-frame', -1], ['following-frame', 1]]) {
  $(id).onclick = () => {
    if (liveMode) return;
    const target = adjacentFrameTime(reviewFrames(), replayClock, direction);
    if (target === null) return;
    playing = false; $('play-pause').textContent = '▶'; seekReplay(target);
  };
}
function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob), link = document.createElement('a');
  link.href = url; link.download = filename; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
function filenameFromDisposition(response, fallback) {
  const header = response.headers.get('Content-Disposition') || '';
  const match = /filename="([^"]+)"/i.exec(header);
  return match ? match[1] : fallback;
}
$('replay-download').addEventListener('click', () => busy($('replay-download'), async () => {
  if (liveMode || !replay) throw new Error('请先打开回放再导出录像');
  let response, fallback;
  if (selectedExperiment?.ksvReplayId) {
    response = await fetch(apiPath(`/api/replays/${selectedExperiment.ksvReplayId}/original`));
    fallback = selectedExperiment.filename || `${selectedExperiment.ksvReplayId}.ksv`;
  } else if (replayTaskId && replay?.artifactId) {
    const id = replayTaskId, kind = replayKind, version = replay.artifactId;
    response = await fetch(apiPath(`/api/tasks/${id}/ksv?kind=${kind}&version=${version}`));
    fallback = buildExportFilename(replay, '.ksv', `${id}-${kind}`);
  } else {
    const expFile = experimentFileParam(selectedExperiment);
    if (!expFile) throw new Error('当前回放不支持服务端封装 .ksv');
    response = await fetch(apiPath('/api/experiment-ksv?' + new URLSearchParams({ file: expFile })));
    fallback = buildExportFilename(replay, '.ksv');
  }
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `导出失败 (${response.status})`);
  const filename = filenameFromDisposition(response, fallback);
  triggerBlobDownload(await response.blob(), filename);
  toast(`已导出标准 v12 录像：${filename}`);
}));
$('export-trajectory').addEventListener('click', () => busy($('export-trajectory'), async () => {
  if (liveMode || !replay) throw new Error('请先打开回放再导出 kartweb 轨迹');
  const audit = auditKartwebCompatibility(replay);
  if (!audit.canExportTrajectory) throw new Error('这份回放缺少原始按键边沿记录，无法导出 kartweb 轨迹 JSON');
  let blob, filename;
  if (replayTaskId && replay?.artifactId) {
    const id = replayTaskId, kind = replayKind, version = replay.artifactId;
    const response = await fetch(apiPath(`/api/tasks/${id}/trajectory?kind=${kind}&version=${version}`));
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `导出失败 (${response.status})`);
    filename = filenameFromDisposition(response, buildExportFilename(replay, '.trajectory.json', `${id}-${kind}`));
    blob = await response.blob();
  } else {
    const expFile = experimentFileParam(selectedExperiment);
    if (expFile) {
      const response = await fetch(apiPath('/api/experiment-trajectory?' + new URLSearchParams({ file: expFile })));
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `导出失败 (${response.status})`);
      filename = filenameFromDisposition(response, buildExportFilename(replay, '.trajectory.json'));
      blob = await response.blob();
    } else {
      const doc = buildKartwebTrajectory(replay, {
        generator: 'popkart-lab',
        context: { experiment: selectedExperiment?.name || null },
      });
      filename = buildExportFilename(replay, '.trajectory.json');
      blob = new Blob([JSON.stringify(doc)], { type: 'application/json' });
    }
  }
  triggerBlobDownload(blob, filename);
  toast(audit.eligible
    ? `已导出 kartweb 轨迹 JSON：${filename}（${audit.tickMs}ms · 可直接上传）`
    : `已导出轨迹 JSON：${filename}（注意：${audit.warnings[0] || '非标准排位配置'}）`);
}));
$('export-video').addEventListener('click', () => startVideoExport());
$('actions-json').addEventListener('click', () => exportControls(false));
$('actions-csv').addEventListener('click', () => exportControls(true));
$('replay-kind').addEventListener('change', () => { if (currentTask()?.hasReplay) loadReplay(currentTask(), $('replay-kind').value).catch(e => toast(e.message, true)); });
$('evaluate-model').addEventListener('click', () => busy($('evaluate-model'), async () => {
  const task = currentTask(); if (!task) return;
  updateTask(await api(`/api/tasks/${task.id}/evaluate`, { kind: $('replay-kind').value, realtime: true }));
  clearReplay(); liveMode = true; $('live-toggle').textContent = '实时中';
  toast('开始模型试跑，完成后自动显示结果与完整操作记录');
}));
$('controls-body').addEventListener('click', e => {
  const button = e.target.closest('[data-control-seek]'); if (!button) return;
  if (liveMode) return toast('请打开任务结果后定位完整操作');
  playing = false; $('play-pause').textContent = '▶'; seekReplay(Number(button.dataset.controlSeek));
});
for (const [id, delta] of [['controls-prev', -1], ['controls-next', 1]]) $(id).addEventListener('click', () => {
  $('follow-controls').checked = false; controlsPage += delta; renderControlsTable(); updateControls(); $('control-table-wrap').scrollTop = 0;
});
$('follow-controls').addEventListener('change', () => { activeControl = -2; updateControls(); });
$('reference').addEventListener('change', () => {
  referenceDrafts.set(selectedTrack, $('reference').value);
  renderParents();
});
async function loadKsvReplay(id, playerIndex) {
  const request = ++replayRequest;
  cancelVideoExport();
  clearExportedVideo();
  liveMode = false; playing = false; replay = null; replayTaskId = null;
  const meta = state.replays.find(r => r.id === id);
  selectedExperiment = { name: `KSV 录像 · ${meta?.filename || id}`, track: meta?.trackId, kind: 'KSV 录像' };
  monitorMessage = '正在读取原生 KSV 轨迹…';
  $('replay-label').textContent = 'KSV 3D 回放';
  renderReplayDetails(); drawReplay();
  scrollToMonitor();
  try {
    const dataset = await api(`/api/replays/${id}/dataset`);
    if (request !== replayRequest) return;
    const player = dataset.players.find(p => p.index === playerIndex) ?? dataset.players[0];
    if (!player) throw new Error('录像中没有可播放的车手');
    const run = trajectoryRun(dataset, player);
    if (!state.resources.vehicles.some(v => v.id === player.kart) && state.resources.vehicles.some(v => v.id === 373)) {
      run.signature.vehicleId = 373;
    }
    const track = state.resources.tracks.find(t => t.id === dataset.trackId);
    replay = { ...run, route: track?.route || currentTrack()?.route, artifactId: `ksv-${id}-${player.index}` };
    selectedExperiment = { name: `${player.name} · ${dataset.filename}`, track: dataset.trackId, kind: 'KSV 录像', ksvReplayId: id, filename: dataset.filename };
    monitorMessage = `车型 ${player.kart} · KSV 原生轨迹`;
    replayClock = 0; replayFrame = 0;
    $('replay-seek').max = replay.result.timeMs || 0;
    $('replay-seek').value = 0;
    renderReplayDetails(); drawReplay();
    playing = true; lastAnimation = performance.now(); $('play-pause').textContent = '❚❚';
  } catch (e) {
    if (request !== replayRequest) return;
    monitorMessage = `无法播放这份录像 · ${e.message}`;
    renderReplayDetails();
    toast(e.message, true);
  }
}

$('import-replay').addEventListener('click', () => $('replay-file').click());
$('replay-file').addEventListener('change', async () => {
  const file = $('replay-file').files[0]; if (!file) return;
  await busy($('import-replay'), async () => {
    if (file.size > 8 * 1024 * 1024) throw new Error('录像不能超过 8 MB');
    const response = await fetch(apiPath(`/api/replays/import?name=${encodeURIComponent(file.name)}`), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Kart-AI': '1' }, body: file });
    const data = await response.json(); if (!response.ok) throw new Error(data.error);
    state.replays = [data, ...(state.replays || []).filter(r => r.id !== data.id)];
    renderReferences(); renderParents(); renderReplays(); loadKsvReplay(data.id); toast(`已读取 ${data.players.length} 位车手的录像轨迹`);
  }, '读取原生录像…'); $('replay-file').value = '';
});
function useRecordedSetup(r, player) {
  if (state.resources.vehicles.some(v => v.id === player.kart)) $('vehicle').value = player.kart;
  if (r.laps && [...$('laps').options].some(o => Number(o.value) === r.laps)) $('laps').value = r.laps;
}
function selectLearningReference(r, index) {
  const player = r.players.find(p => p.index === index);
  if (!player || !state.resources.tracks.some(t => t.id === r.trackId && t.available)) return;
  referenceDrafts.set(r.trackId, r.id + ':' + player.index);
  $('parent').value = '';
  chooseTrack(r.trackId);
  useRecordedSetup(r, player);
  $('task-name').value = `学习 ${player.name} 的跑法`; renderParents(); showPage('dashboard');
  $('new-training').open = true;
  $('train-form').scrollIntoView({ behavior: 'smooth', block: 'center' }); toast('已选好参考车手，请设置圈数和预算后开始训练');
}
$('replays-list').addEventListener('click', e => {
  const watch=e.target.closest('[data-watch]');
  if (watch) return loadKsvReplay(watch.dataset.watch, Number(watch.dataset.player));
  const button = e.target.closest('[data-learn]');
  if (button) selectLearningReference(state.replays.find(r => r.id === button.dataset.learn), Number(button.dataset.player));
});
setInterval(async () => {
  if (!liveMode || !currentTask() || livePending) return;
  livePending = true; const id = selectedTask, request = replayRequest;
  try {
    const data = await api(`/api/tasks/${id}/live`);
    if (data?.frames?.length && request === replayRequest && id === selectedTask && liveMode &&
        (data.liveId !== replay?.liveId || data.result.timeMs !== replay?.result?.timeMs)) {
      const timing = liveWindow(replay, data, replayClock, currentTask()?.pendingEvaluation?.realtime);
      liveSpeed = timing.speed; replayClock = timing.from;
      replay = { ...data, route: currentTrack().route }; replayTaskId = id;
      renderReplayDetails(); seekReplay(replayClock);
    }
  }
  catch { /* Connection state is reported by the SSE channel. */ } finally { livePending = false; }
}, 300);
new ResizeObserver(drawReplay).observe($('replay-canvas'));
requestAnimationFrame(animate);

function openSettings() {
  if (!state) return;
  const s = state.settings; $('api-url').value = s.baseUrl; $('api-model').value = s.model; $('api-key').value = '';
  $('api-key').placeholder = s.hasKey ? '已保存，留空保持不变' : '输入你的 API Key';
  $('key-status').textContent = s.keyFromEnvironment ? '使用环境变量中的 Key' : s.hasKey ? '✓ 已保存' : '未配置';
  $('clear-key').checked = false; $('clear-key').disabled = s.keyFromEnvironment;
  $('settings-message').textContent = ''; $('settings-dialog').showModal();
}
$('settings-open').addEventListener('click', openSettings);
$('settings-close').addEventListener('click', () => $('settings-dialog').close());
document.querySelectorAll('[data-provider]').forEach(b => b.addEventListener('click', () => {
  $('api-url').value = { deepseek: 'https://api.deepseek.com', openai: 'https://api.openai.com/v1', custom: '' }[b.dataset.provider];
  $('api-model').value = ''; $('api-model').focus();
}));
$('settings-form').addEventListener('submit', e => {
  e.preventDefault(); busy($('save-settings'), async () => {
    state.settings = await api('/api/settings', { baseUrl: $('api-url').value, model: $('api-model').value, apiKey: $('api-key').value, clearKey: $('clear-key').checked });
    $('api-key').value = ''; $('clear-key').checked = false; $('api-key').placeholder = state.settings.hasKey ? '已保存，留空保持不变' : '输入你的 API Key';
    $('key-status').textContent = state.settings.hasKey ? '✓ 已保存' : '未配置'; $('settings-message').classList.remove('error');
    $('settings-message').textContent = '设置已保存。可以测试连接。'; renderSettings();
  }, '保存中…');
});
$('test-api').addEventListener('click', () => busy($('test-api'), async () => {
  $('settings-message').textContent = '正在请求已保存的模型…'; $('settings-message').classList.remove('error');
  try { const result = await api('/api/settings/test', {}); $('settings-message').textContent = `✓ ${result.content}`; }
  catch (e) { $('settings-message').textContent = e.message; $('settings-message').classList.add('error'); throw e; }
}, '连接中…'));
$('coach-form').addEventListener('submit', e => {
  e.preventDefault(); const task = currentTask();
  if (!task) return toast('请先选择一个训练任务');
  if (!state.settings.hasKey) { openSettings(); return; }
  busy($('coach-submit'), async () => {
    $('coach-output').textContent = `正在分析「${task.name}」的训练统计…`;
    try { const result = await api(`/api/tasks/${task.id}/coach`, { question: $('coach-question').value }); $('coach-output').textContent = result.content; }
    catch (e) { $('coach-output').textContent = e.message; throw e; }
  }, '分析中…');
});

try {
  const health = await api('/api/health');
  if (health.online) {
    let token;
    try { token = localStorage.getItem('kartsim.multiplayer.session:' + location.origin); } catch {}
    if (token) {
      const response = await fetch(apiPath('/api/session'), { method: 'POST',
        headers: { 'X-Kart-AI': '1', Authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error((await response.json()).error);
    }
  }
  const url = new URL(location.href), query = url.searchParams;
  state = await api('/api/state' + (query.has('task') ? '?task=' + encodeURIComponent(query.get('task')) : ''));
  const archive = archivedTaskLink(state, url);
  if (archive?.task) history.replaceState(null, '', url);
  if (state.online) {
    $('environment-label').textContent = '自主驾驶 · 在线训练实验室';
    $('node-label').textContent = '云端训练节点';
    $('storage-label').textContent = '网页版模拟成绩 · 账号独立存储';
    $('privacy-note').textContent = '配置只属于当前游戏账号。API Key 保存在服务器受限目录，不返回浏览器。线上支持公网 HTTPS 模型接口。';
    $('game-link').hidden = false;
  }
  $('vehicle').innerHTML = state.resources.vehicles.map(v => `<option value="${v.id}">${escape(v.name)}</option>`).join('');
  const activeTask = state.tasks.find(t => running(t) && (!archive || t.config.trackId === archive.track.id));
  if (archive) selectedTrack = archive.track.id;
  const requested = state.tasks.find(t => t.id === query.get('task'));
  if (requested || activeTask) selectedTrack = (requested || activeTask).config.trackId;
  selectedTask = requested?.id || activeTask?.id || state.tasks.find(t => t.config.trackId === selectedTrack)?.id || null;
  const initialConfig = currentTask()?.config;
  if (initialConfig) {
    $('ex-policy').value = initialConfig.exceedFadeSteps ? 'fade' : initialConfig.exceedPolicy ? 'on' : 'off';
    $('vehicle').value = initialConfig.vehicleId;
    $('laps').value = initialConfig.laps;
    if (requested || activeTask) referenceDrafts.set(selectedTrack, initialConfig.referenceId
      ? initialConfig.referenceId + ':' + (initialConfig.referencePlayer ?? 0) : '');
  }
  if (!initialConfig) {
    renderReferences();
    const [id, index] = $('reference').value.split(':');
    const demo = state.replays.find(r => r.id === id);
    const player = demo?.players.find(p => p.index === Number(index));
    if (player) useRecordedSetup(demo, player);
  }
  syncPage(); render(); drawReplay(); setConnection(true);
  refreshHistory();
  setInterval(()=>{ if(!document.hidden)refreshHistory(); },15000);
  document.addEventListener('visibilitychange',()=>{ if(!document.hidden)refreshHistory(); });
  if (archive) toast(archive.message);
  else if (query.has('task') && !requested) toast('链接中的历史任务已移出训练台，当前显示可用任务。');
  const learn = state.replays.find(r => r.id === query.get('learn'));
  if (learn) selectLearningReference(learn, 0);
  else if (activeTask && (!requested || requested === activeTask && !requested.hasReplay)) { liveMode = true; $('live-toggle').textContent = '实时中'; }
  else if (currentTask()?.hasReplay) {
    const start = requested && query.has('at') ? Number(query.get('at')) : null;
    loadReplay(currentTask(), requested && query.get('kind') === 'best' ? 'best' : 'latest', {
      autoplay: false, scroll: location.hash === '#race-monitor', at: Number.isFinite(start) ? start : null,
    }).catch(e => toast(e.message, true));
  }
  const events = new EventSource(apiPath('/api/events'));
  events.onopen = async () => {
    setConnection(true);
    try {
      const fresh = await api('/api/state');
      state.tasks = fresh.tasks; state.settings = fresh.settings; state.replays = fresh.replays;
      if (selectedTask && !currentTask()) chooseTrack(selectedTrack);
      else render();
    } catch {}
  };
  events.onerror = () => setConnection(false);
  events.onmessage = e => { const event = JSON.parse(e.data); if (event.type === 'task') updateTask(event.task); };
} catch (e) { $('global-error').hidden = false; $('global-error').textContent = `无法加载训练台：${e.message}。${APP_BASE ? '登录游戏后，请返回此页刷新。' : '请确认本机服务正在运行。'}`; setConnection(false); if (APP_BASE) {
  $('game-link').hidden = false; $('login-panel').hidden = false; $('dashboard-page').hidden = true;
  $('environment-label').textContent = '自主驾驶 · 在线训练实验室';
  $('settings-open').disabled = true; $('workspace-nav').hidden = true; menuToggle.hidden = true;
} }
