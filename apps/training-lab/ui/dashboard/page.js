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
  if (!response.ok) throw new Error(result.error || `Request Failed ${response.status}`);
  return result;
}
function toast(message, error = false) {
  clearTimeout(toastTimer); $('toast').textContent = message; $('toast').classList.toggle('error', error); $('toast').hidden = false;
  toastTimer = setTimeout(() => $('toast').hidden = true, error ? 7000 : 3500);
}
async function busy(button, fn, label = 'Processing…') {
  const original = button.textContent; button.disabled = true; button.textContent = label;
  try { return await fn(); } catch (e) { toast(e.message, true); }
  finally { button.disabled = false; button.textContent = original; }
}
function setConnection(connected) {
  $('connection-dot').classList.toggle('online', connected);
  $('connection-text').textContent = connected ? (state?.online ? `${state.user.name} · Online` : 'Local Service Online') : 'Connection Lost · Reconnecting';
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
  $('track-list').innerHTML = tracks.length ? tracks.map(t => `<button class="track-card ${t.id === selectedTrack ? 'active' : ''} ${t.available ? '' : 'unavailable'}" data-track="${t.id}" title="${escape(t.reason || t.note)}"><span class="track-thumb">${mapSvg(t, t.id === selectedTrack ? '#d5f778' : '#859c96')}</span><span class="track-copy"><strong>${escape(t.name)}</strong><small>${t.id}</small><span class="track-status">${t.available ? '● Ready for training' : '○ Unsupported'}</span></span></button>`).join('') : '<div class="loading">No matching tracks</div>';
  $('track-count').textContent = `${state.resources.tracks.filter(t => t.available).length} / ${state.resources.tracks.length} Available`;
  $('worker-info').textContent = `${state.tasks.filter(running).length} Tasks · ${state.capacity} Training Slots`;
}
function renderTrack() {
  const t = currentTrack(); if (!t) return;
  $('mobile-track-name').textContent = t.name;
  $('bend-training-link').hidden = t.id !== 'village_R01';
  $('track-title').textContent = t.name; $('hero-map').innerHTML = mapSvg(t);
  $('track-meta').textContent = `${t.id} · Speed level 7 · ${t.sections || '—'} sections`;
  $('track-admission').textContent = t.available ? '✓ Track geometry, loop and starting grid verified' : `Unavailable: ${t.reason}`;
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
  $('parent').innerHTML = '<option value="">New model · Random initialization by seed</option>' + matches.map(t => `<option value="${t.id}:latest">${escape(t.name)} · Latest Model</option>${t.hasBest ? `<option value="${t.id}:best">${escape(t.name)} · Best Model</option>` : ''}`).join('');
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
  $('models-list').innerHTML = tasks.length ? tasks.map(t => `<section class="panel model-card"><span class="model-tag">${t.hasBest ? 'BEST + LATEST' : 'LATEST CHECKPOINT'}</span><h3>${escape(t.name)}</h3><p>${t.id}</p><dl><dt>Track / Car</dt><dd>${t.config.trackId} / ${t.config.vehicleId}</dd><dt>Training steps</dt><dd>${count(t.steps)}</dd><dt>Best full race</dt><dd class="best-value">${time(t.bestMs)}</dd><dt>Source</dt><dd>${escape(policyOrigin(t))}</dd><dt>Rule Version</dt><dd>${escape(t.signature?.rules || 'Pending Retraining Validation')}</dd></dl><div class="actions"><button class="button small" data-export="${t.id}" data-kind="latest">Latest Model ↓</button>${t.hasBest ? `<button class="button small" data-export="${t.id}" data-kind="best">Best Model ↓</button>` : ''}<button class="button small" data-open-task="${t.id}">View Task ↗</button><a class="button small" href="${APP_BASE}/api/tasks/${t.id}/log">Round Log ↓</a></div></section>`).join('') : '<section class="panel empty-small"><span>◇</span><strong>Model Library is Empty</strong><p>Checkpoints will automatically appear here after the first training round is completed.</p></section>';
}
function renderSettings() {
  const s = state.settings; $('key-dot').classList.toggle('ready', s.hasKey);
  $('coach-state').textContent = s.hasKey ? s.model || 'Configure Model' : 'Built-in API Key';
}
function render() {
  renderTracks(); renderTrack(); renderReferences(); renderParents(); renderChart(currentTask()); renderTasks(); renderModels(); renderSettings(); renderReplays();
  renderMonitorActions();
}

function replayName(r) {
  return (r.supersededBy ? 'Legacy · ' : '') + escape(r.filename);
}
function renderReferences() {
  const rows = (state.replays || []).filter(r => r.trackId === selectedTrack);
  $('reference').innerHTML = '<option value="">No replay · Default track route</option>' + rows.flatMap(r => r.players.map(p =>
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
    const referenceLinks = video ? `<a class="button small" href="${APP_BASE}/drive.html?reference=${video.id}">3D Estimation Replay ↗</a><a class="button small" href="${APP_BASE}/api/replays/${video.id}/video">WATCH ORIGINAL AUDIO RECORDING ↗</a>` : '';
    const sourceNote = r.reconstruction === 'video-lane-estimate' ? escape(r.note || 'Lateral line estimation based on original video markers.') : r.videoReference ? 'Vehicle speed and key presses from video. Spatial trajectory estimated along track centerline.' : '';
    return `<section id="replay-${r.id}" class="panel model-card" tabindex="-1"><span class="model-tag">KSV v${r.headerVersion} · ${r.players.length} Driver</span><h3>${replayName(r)}</h3><p>${escape(r.trackId)} · File Marked Score ${time(r.recordedBestMs > 0 ? r.recordedBestMs : null)}</p>${sourceNote ? `<p>${sourceNote}</p>` : ''}${r.players.map(p => `<div class="replay-person"><div><strong>${escape(p.name)}</strong><small>Car Model ${p.kart} · ${count(p.frameCount)} Frame · ${time(p.durationMs)} · ${(p.distance / 1000).toFixed(2)} km</small></div><div class="actions"><button class="button small" data-watch="${r.id}" data-player="${p.index}">Watch 3D Run</button><button class="button small" data-learn="${r.id}" data-player="${p.index}" ${supported ? '' : 'disabled'}>${supported ? 'Learn This Driver ↗' : 'Map Unsupported for Training'}</button></div></div>`).join('')}<div class="actions">${referenceLinks}<a class="button small" href="${APP_BASE}/api/replays/${r.id}/dataset">Trajectory Data JSON ↓</a><a class="button small" href="${APP_BASE}/api/replays/${r.id}/original">Raw .ksv ↓</a><a class="button small" href="${APP_BASE}/api/replays/${r.id}/repack">Repackaged .ksv ↓</a></div></section>`;
  }).join('') : '<section class="panel empty-small"><span>↝</span><strong>Import First Player Replay</strong><p>Supports .ksv exported from web, and native v8 / v9 / v11 / v12 replays.</p></section>';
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
  $('replay-label').textContent = 'Actual trajectory'; $('live-toggle').textContent = 'Watch live training';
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
      $('live-toggle').textContent = 'Live';
      $('replay-label').textContent = 'Live Training · Latest Trajectory';
    }
    renderReplayDetails();
    scrollToMonitor();
  }
}
renderMethodGuide();
const pageNames = { 'training-methods': 'Training Methods', 'search-map': 'Search Methods', 'race-guide': 'Race Guide', dashboard: 'Dashboard', models: 'Model Library' };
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
  return loadMonitorReplay(path, kind === 'best' ? 'Best Finish' : 'Last Run', { task, kind, autoplay, scroll, at, inline });
}
async function loadMonitorReplay(path, label, { task, kind, autoplay, scroll, at, inline }) {
  const request = ++replayRequest;
  if (inline) {
    monitorMessage = 'Reading Replay…';
    renderReplayDetails();
    if (scroll) scrollToMonitor();
  }
  try {
    const data = await api(path);
    if (request !== replayRequest || (task && (selectedTask !== task.id || selectedExperiment))) return;
    if (!data?.result || !data.frames?.length) throw new Error('Replay Data Incomplete');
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
    monitorMessage = `Replay Read Failed · ${error.message}${loc ? ` (${loc})` : ''}`;
    renderReplayDetails();
  }
}
function displayReplay(data, label, { autoplay = false, at = 0 } = {}) {
  monitorMessage = '';
  replay = data; replayFrame = 0; replayClock = 0;
  controlsPage = 0; activeControl = -2; $('follow-controls').checked = true;
  playing = autoplay; liveMode = false; $('live-toggle').textContent = 'Watch live training';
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
  $('replay-label').textContent = 'Experiment Results';
  renderMonitorActions(); renderTasks(); drawReplay();
  if (path) return loadMonitorReplay(path, 'Experiment Replay', { inline: true, scroll: true });
  monitorMessage = 'This record did not save a playable run and key presses.';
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
function reasonLabel(reason) { return { finished: 'Full Finish', 'off-track': 'Off Track', stuck: 'Stop Advancement', timeout: 'Time Limit Reached', 'invalid-state': 'Abnormal state' }[reason] || 'Incomplete'; }
function renderReplayDetails() {
  const result = replay?.result, trace = replay?.controls?.samples ? replay.controls : null;
  const task = currentTask();
  $('replay-seek').max = result?.timeMs ?? 0;
  const savedTime = liveMode ? null : selectedExperiment ? selectedExperiment.ms : task?.bestMs;
  $('run-summary').hidden = !result && savedTime == null;
  $('run-outcome').textContent = result?.completed ? 'Full Finish' : liveMode ? 'Trial Run' : replay?.controls?.source === 'ksv' ? 'KSV Replay' : result ? reasonLabel(result.reason) : selectedExperiment?.metric || (task && !selectedExperiment ? 'Run best' : 'Record Score');
  $('run-outcome').classList.toggle('complete', !!result?.completed);
  $('run-time').textContent = time(result?.timeMs ?? savedTime, 3);
  $('run-progress').textContent = percentage(result?.progress);
  const hits = result?.collisions ?? selectedExperiment?.hits;
  $('run-collisions').textContent = hits == null ? '—' : `${hits} times`;
  const phases = { training: 'Training Sample', evaluation: 'Full race evaluation', 'model-run': 'Model Trial Run' };
  const taskPhase = !replay && !liveMode ? 'No Replay Available' : phases[replay?.run?.phase] ||
    (liveMode ? (task?.pendingEvaluation ? 'Live trial run' : 'Training Live') : 'History Replay');
  $('replay-task-name').textContent = selectedExperiment || task
    ? [selectedExperiment?.name ?? task?.name, monitorMessage || (selectedExperiment ? '' : taskPhase),
      replay?.run && `${count(replay.run.trainingSteps)} Training Step`].filter(Boolean).join(' · ')
    : 'After training, view trial run results directly here.';
  $('replay-empty-message').textContent = monitorMessage || (liveMode ? 'Waiting for Live Training Trajectory…'
    : task ? 'This task has no playable run and key presses available.' : 'Select a training task or experiment to view actual trajectories.');
  const telemetry = $('full-telemetry');
  const experimentLink = selectedExperiment && historyReplayLink(selectedExperiment);
  telemetry.hidden = !experimentLink;
  if (experimentLink) telemetry.href = experimentLink;
  telemetry.textContent = 'Open in new window ↗';
  const timeline = effectTimeline(replay);
  const motionCounts = timeline ? 'Drift ' + timeline.drifts.length + ' Segment · Nitro Boost ' + timeline.nitro.length + ' Segment' : 'Missing drift and acceleration states in this recording';
  $('boost-count').textContent = !replay ? '' : liveMode ? 'Live driving state' : motionCounts;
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
      const extra = audit.warnings.length > 1 ? `(Also:${audit.warnings.slice(1).join(', ')})` : '';
      noteEl.hidden = false;
      noteEl.className = `kartweb-export-note ${audit.level}`;
      noteEl.textContent = `kartweb.app Upload Check:${icon} ${audit.headline}${extra}`;
    }
  }
  const canExportVideo = !!replay?.frames?.length && !liveMode && typeof window.MediaRecorder === 'function' && !!HTMLCanvasElement.prototype.captureStream;
  $('export-video').disabled = !canExportVideo && !videoExport;
  $('controls-note').textContent = trace ? (liveMode ? 'Live segment, export full record by opening task results.' : 'Display actual inputs with default keybinds. Ctrl indicates nitro attempt.') : replay ? 'This replay is missing full keypress records.' : 'Key record not loaded.';
  $('controls-count').textContent = `${count(trace?.samples.length)} Records${liveMode ? ' · Live segment' : ''}`;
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
    return `<tr data-control-index="${i + offset}"><td>${time(start)}<small>${start} ms</small></td><td>${end - start} ms</td><td><strong>${escape(action.name)}</strong><small>${escape(keys.map(k => KEY_LABELS[k]).join(' + ') || 'Release all')}</small></td><td><button class="button small" data-control-seek="${start}" aria-label="Go to ${start} ms">Locate</button></td></tr>`;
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
    key.classList.toggle('pressed', active); key.setAttribute('aria-label', `${KEY_LABELS[key.dataset.key]}: ${active ? 'Press' : 'Release'}`);
  });
  $('playback-time').textContent = `${time(replayClock, 3)} / ${time(replay?.result.timeMs || 0, 3)}`;
  const f = replay?.frames?.[replayFrame];
  $('replay-action').textContent = `${trace ? action?.name || 'Key released' : f && replay.actions ? `${replay.actions[f[5]] || '—'}(Sampled)` : replay?.controls?.source === 'ksv' ? 'KSV Trajectory Replay' : '—'}${f && f[8] != null ? ` · Collision ${f[8]}` : ''}`;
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
    if (liveMode || !replay) throw new Error('Please open replay first, then export keys.');
    const context = selectedExperiment
      ? { experiment: selectedExperiment.name, replayUrl: historyReplayLink(selectedExperiment) }
      : { taskId: replayTaskId, replayKind, artifactId: replay.artifactId };
    const document = controlDocument(replay, context);
    const blob = new Blob([csv ? controlsCsv(document) : JSON.stringify(document, null, 2)], { type: csv ? 'text/csv;charset=utf-8' : 'application/json' });
    const link = window.document.createElement('a'), url = URL.createObjectURL(blob);
    const filename = buildExportFilename(replay, `-actions.${csv ? 'csv' : 'json'}`, selectedExperiment ? '' : `${replayTaskId}-${replayKind}`);
    link.href = url; link.download = filename;
    link.click(); setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast(`Exported ${filename} (${count(document.operations.length)} operation records)`);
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
  if (actionLabel && actionLabel !== '—') lines.push(`Action:${actionLabel}`);
  if (decision) {
    const probs = decision.logits ? networkProbabilities(decision.logits) : null;
    const pAct = probs && Number.isInteger(decision.action) ? probs[decision.action] : null;
    const parts = [];
    if (pAct != null) parts.push(`P=${(pAct * 100).toFixed(1)}%`);
    if (Number.isFinite(decision.value)) parts.push(`V=${decision.value.toFixed(2)}`);
    if (Number.isFinite(decision.reward)) parts.push(`R=${decision.reward >= 0 ? '+' : ''}${decision.reward.toFixed(3)}`);
    if (parts.length) lines.push(`Decision:${parts.join(' · ')}`);
  } else if (mask != null) {
    const bits = [];
    if (mask & 1) bits.push('Throttle');
    if (mask & 2) bits.push('Brake');
    if (mask & 4) bits.push('Turn Left');
    if (mask & 8) bits.push('Turn Right');
    if (mask & 16) bits.push('Drift');
    if (mask & 32) bits.push('Nitro');
    if (mask & 64) bits.push('EX');
    const overlap = (mask & 4) && (mask & 8) && (mask & 16) ? ' · Counter-steer oversteer' : '';
    lines.push(`Decision: mask ${mask} (${bits.join('+') || 'Coast'}${overlap})`);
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
  if (videoExport) { cancelVideoExport('3D video export cancelled'); return; }
  if (liveMode || !replay?.frames?.length) { toast('Please open a replay first, then export 3D video.', true); return; }
  if (typeof window.MediaRecorder !== 'function' || !HTMLCanvasElement.prototype.captureStream) {
    toast('Current browser does not support video recording, please use new Chrome / Edge / Safari.', true); return;
  }
  if (document.hidden) { toast('Please keep the current page visible while exporting video.', true); return; }
  clearExportedVideo();
  const btn = $('export-video');
  const exportReplay = replay;
  const savedClock = replayClock;
  const trackId = exportReplay.signature?.trackId ?? selectedExperiment?.track ?? selectedTrack;
  const vehicleId = exportReplay.signature?.vehicleId ?? 1587;
  const rawName = (selectedExperiment?.name || currentTask()?.name || `replay-${replayTaskId || '3d'}`)
    .replace(/[\\/:*?"<>|\s]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  playing = false; $('play-pause').textContent = '▶';
  btn.textContent = 'Preparing 3D scene…';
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
        btn.textContent = 'Export MP4 video';
        btn.disabled = !replay?.frames?.length || liveMode;
      }
    };
    const session = {
      recorder, videoTrack, replay: exportReplay, origin: null, frame: -1,
      duration: Math.max(100, exportReplay.result?.timeMs ?? exportReplay.frames.at(-1)?.[0] ?? 0),
      complete: false, failed: false, cleanup, savedClock,
    };
    recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    recorder.onerror = e => { session.failed = true; toast('Video recording failed:' + (e.error?.message || 'Unknown error'), true); };
    recorder.onstop = async () => {
      const ok = !session.failed && session.complete && chunks.length > 0;
      cleanup(ok);
      if (replay === exportReplay) seekReplay(session.savedClock);
      if (session.failed || !session.complete) return;
      if (!chunks.length) { toast('Browser did not generate video data, please retry.', true); return; }
      const rawBlob = new Blob(chunks, { type: recorder.mimeType || mimeType || 'video/webm' });
      let finalBlob = rawBlob;
      let ext = rawBlob.type.includes('mp4') ? 'mp4' : 'webm';
      try {
        btn.disabled = true;
        btn.textContent = 'Packaging standard MP4…';
        const resp = await fetch(apiPath('/api/export-mp4'), {
          method: 'POST',
          headers: { 'Content-Type': rawBlob.type || 'video/webm', 'X-Kart-AI': '1' },
          body: rawBlob,
        });
        if (!resp.ok) throw new Error(await resp.text());
        finalBlob = await resp.blob();
        ext = 'mp4';
      } catch (err) {
        if (ext !== 'mp4') toast('MP4 transcoding unavailable, falling back to original WebM export:' + err.message, true);
      } finally {
        btn.textContent = 'Export MP4 video';
        btn.disabled = !replay?.frames?.length || liveMode;
      }
      const fileName = `${rawName || 'kart-3d'}-3d.${ext}`;
      exportedVideoUrl = URL.createObjectURL(finalBlob);
      const dl = $('download-video');
      dl.href = exportedVideoUrl; dl.download = fileName; dl.hidden = false;
      const a = document.createElement('a');
      a.href = exportedVideoUrl; a.download = fileName; a.click();
      toast(`Exported 3D video:${fileName}`);
    };
    videoExport = session;
    btn.textContent = 'Recording 0% (Click to cancel)';
    recorder.start(500);
  } catch (e) {
    videoTrack?.stop(); audioTrack?.stop(); gameAudio.stopCapture?.(); gameView.stopCapture();
    videoExport = null; btn.textContent = 'Export MP4 video';
    toast('Cannot export MP4 video:' + e.message, true);
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden && videoExport) cancelVideoExport('Page switched to background, 3D video export aborted');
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
        $('export-video').textContent = `Exporting ${pct}% (Click to cancel)`;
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
  result.textContent = 'Simulating first decision after start…';
  try {
    const data = await api('/api/tasks/preview', draft);
    if (previewKey !== key || JSON.stringify(trainingDraft()) !== key) return;
    const d = data.decision, raw = networkProbabilities(d, data.guidance);
    const percent = n => (n * 100).toFixed(2) + '%';
    const origin = data.checkpoint ? 'Inherit from ”' + data.checkpoint.name + '”' +
      (data.checkpoint.kind === 'best' ? 'Best' : 'Recent') + 'Checkpoint' +
      (Number.isInteger(data.checkpoint.steps) ? ' (' + data.checkpoint.steps.toLocaleString() + ' step)' : '') :
      'Seed ' + data.seed + ' Random initialization';
    const lines = [origin + ' · PPO policy network',
      'Route suggestion ”' + policyNames[d.guide] + '”, guidance strength ' + data.guidance + ', probability ' +
        percent(raw[d.guide]) + ' → ' + percent(d.probabilities[d.guide]) + '.',
      'Drawn by probability ”' + policyNames[d.action] + '” (' + percent(d.probabilities[d.action]) + '), execute ' +
        (d.endMs - d.timeMs) + ' ms, step reward ' + d.reward.toFixed(4) + '.'];
    if (data.exceedImitation) lines.push('EX pre-training from simulated driving on reference routes, yielding ' +
      data.exceedImitation.releaseLabels + ' release samples, completing ' + data.exceedImitation.batches + ' batch imitation updates.');
    if (data.checkpoint?.savedAt && ['running', 'loading', 'pausing', 'stopping'].includes(state.tasks.find(t => t.id === draft.parentId)?.status)) {
      lines.push('Preview uses ' + new Date(data.checkpoint.savedAt).toLocaleString('en-US') + ' saved checkpoint. The version at the time of the selected checkpoint will be read at the start of training.');
    }
    if (draft.config.referenceId) {
      const parts = d.rewardParts;
      lines.push('Demonstration weight ' + data.imitationWeight + ', line reward ' +
        (Number.isFinite(parts?.referenceLine) ? parts.referenceLine.toFixed(4) : 'Not Counted') + ', speed reward ' +
        (Number.isFinite(parts?.referenceSpeed) ? parts.referenceSpeed.toFixed(4) : 'Not Counted') + '.');
    }
    result.replaceChildren(...lines.map(line => { const p = document.createElement('p'); p.textContent = line; return p; }));
    const details = document.createElement('details'), title = document.createElement('summary');
    title.textContent = 'View start probability for ' + d.probabilities.length + ' actions';
    const table = document.createElement('table'), head = table.createTHead().insertRow(), rows = table.createTBody();
    table.setAttribute('aria-label', 'Start first action distribution');
    for (const name of ['Action', 'Network output', 'After adding guidance']) {
      const th = document.createElement('th');
      th.scope = 'col'; th.textContent = name; head.append(th);
    }
    d.probabilities.forEach((prob, i) => {
      const row = rows.insertRow();
      row.insertCell().textContent = policyNames[i] + (i === d.action ? '(Sampled)' : '');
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
    updateTask(task); chooseTask(task.id); liveMode = true; $('live-toggle').textContent = '● Live'; toast('Training added to queue');
  }, 'Creating task…');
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
  await busy($('import-model'), async () => { if (file.size > 4 * 1024 * 1024) throw new Error('Model file cannot exceed 4 MB');
    let checkpoint; try { checkpoint = JSON.parse(await file.text()); } catch { throw new Error('Not a valid JSON model file'); }
    updateTask(await api('/api/models/import', { name: file.name.replace(/\.json$/i, ''), checkpoint })); toast('Model imported, rule compatibility verified');
  }); $('model-file').value = '';
});
$('live-toggle').addEventListener('click', () => {
  if (!currentTask()) return toast('Please select or create a training task first');
  if (!liveMode && !running(currentTask())) return loadReplay(currentTask(), 'latest').catch(e => toast(e.message, true));
  replayRequest++; monitorMessage = '';
  liveMode = !liveMode; playing = false; $('play-pause').textContent = '▶';
  $('live-toggle').textContent = liveMode ? 'Live' : 'Watch live training';
  if (liveMode) $('replay-label').textContent = 'Live Training · Latest Trajectory';
  renderReplayDetails(); drawReplay();
});
$('play-pause').addEventListener('click', () => {
  if (!replay?.frames?.length) return toast('Please open task replay first');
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
  if (liveMode) return toast('Live training only shows live segments; drag the full timeline after clicking ”View Results”');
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
  if (liveMode || !replay) throw new Error('Please open replay first then export recording');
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
    if (!expFile) throw new Error('Current replay does not support server-side packaging .ksv');
    response = await fetch(apiPath('/api/experiment-ksv?' + new URLSearchParams({ file: expFile })));
    fallback = buildExportFilename(replay, '.ksv');
  }
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `Export failed (${response.status})`);
  const filename = filenameFromDisposition(response, fallback);
  triggerBlobDownload(await response.blob(), filename);
  toast(`Exported standard v12 recording:${filename}`);
}));
$('export-trajectory').addEventListener('click', () => busy($('export-trajectory'), async () => {
  if (liveMode || !replay) throw new Error('Please open replay first then export kartweb trajectory');
  const audit = auditKartwebCompatibility(replay);
  if (!audit.canExportTrajectory) throw new Error('This replay lacks original input edge data, cannot export kartweb trajectory JSON');
  let blob, filename;
  if (replayTaskId && replay?.artifactId) {
    const id = replayTaskId, kind = replayKind, version = replay.artifactId;
    const response = await fetch(apiPath(`/api/tasks/${id}/trajectory?kind=${kind}&version=${version}`));
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `Export failed (${response.status})`);
    filename = filenameFromDisposition(response, buildExportFilename(replay, '.trajectory.json', `${id}-${kind}`));
    blob = await response.blob();
  } else {
    const expFile = experimentFileParam(selectedExperiment);
    if (expFile) {
      const response = await fetch(apiPath('/api/experiment-trajectory?' + new URLSearchParams({ file: expFile })));
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `Export failed (${response.status})`);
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
    ? `Exported kartweb trajectory JSON:${filename} (${audit.tickMs}ms · Directly uploadable)`
    : `Exported trajectory JSON:${filename}(Note:${audit.warnings[0] || 'Non-standard ranking configuration'})`);
}));
$('export-video').addEventListener('click', () => startVideoExport());
$('actions-json').addEventListener('click', () => exportControls(false));
$('actions-csv').addEventListener('click', () => exportControls(true));
$('replay-kind').addEventListener('change', () => { if (currentTask()?.hasReplay) loadReplay(currentTask(), $('replay-kind').value).catch(e => toast(e.message, true)); });
$('evaluate-model').addEventListener('click', () => busy($('evaluate-model'), async () => {
  const task = currentTask(); if (!task) return;
  updateTask(await api(`/api/tasks/${task.id}/evaluate`, { kind: $('replay-kind').value, realtime: true }));
  clearReplay(); liveMode = true; $('live-toggle').textContent = 'Live';
  toast('Starting model trial run, results and full operation record will be displayed automatically upon completion');
}));
$('controls-body').addEventListener('click', e => {
  const button = e.target.closest('[data-control-seek]'); if (!button) return;
  if (liveMode) return toast('Please locate the full operation after opening the task results');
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
  selectedExperiment = { name: `KSV Recording · ${meta?.filename || id}`, track: meta?.trackId, kind: 'KSV Replay' };
  monitorMessage = 'Reading native KSV trajectory…';
  $('replay-label').textContent = 'KSV 3D Replay';
  renderReplayDetails(); drawReplay();
  scrollToMonitor();
  try {
    const dataset = await api(`/api/replays/${id}/dataset`);
    if (request !== replayRequest) return;
    const player = dataset.players.find(p => p.index === playerIndex) ?? dataset.players[0];
    if (!player) throw new Error('No playable drivers in recording');
    const run = trajectoryRun(dataset, player);
    if (!state.resources.vehicles.some(v => v.id === player.kart) && state.resources.vehicles.some(v => v.id === 373)) {
      run.signature.vehicleId = 373;
    }
    const track = state.resources.tracks.find(t => t.id === dataset.trackId);
    replay = { ...run, route: track?.route || currentTrack()?.route, artifactId: `ksv-${id}-${player.index}` };
    selectedExperiment = { name: `${player.name} · ${dataset.filename}`, track: dataset.trackId, kind: 'KSV Replay', ksvReplayId: id, filename: dataset.filename };
    monitorMessage = `Car Model ${player.kart} · KSV Native Trajectory`;
    replayClock = 0; replayFrame = 0;
    $('replay-seek').max = replay.result.timeMs || 0;
    $('replay-seek').value = 0;
    renderReplayDetails(); drawReplay();
    playing = true; lastAnimation = performance.now(); $('play-pause').textContent = '❚❚';
  } catch (e) {
    if (request !== replayRequest) return;
    monitorMessage = `Cannot play this recording · ${e.message}`;
    renderReplayDetails();
    toast(e.message, true);
  }
}

$('import-replay').addEventListener('click', () => $('replay-file').click());
$('replay-file').addEventListener('change', async () => {
  const file = $('replay-file').files[0]; if (!file) return;
  await busy($('import-replay'), async () => {
    if (file.size > 8 * 1024 * 1024) throw new Error('Video cannot exceed 8 MB');
    const response = await fetch(apiPath(`/api/replays/import?name=${encodeURIComponent(file.name)}`), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Kart-AI': '1' }, body: file });
    const data = await response.json(); if (!response.ok) throw new Error(data.error);
    state.replays = [data, ...(state.replays || []).filter(r => r.id !== data.id)];
    renderReferences(); renderParents(); renderReplays(); loadKsvReplay(data.id); toast(`Read ${data.players.length} drivers’ recording trajectories`);
  }, 'Reading native recording…'); $('replay-file').value = '';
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
  $('task-name').value = `Learn ${player.name} ’s run`; renderParents(); showPage('dashboard');
  $('new-training').open = true;
  $('train-form').scrollIntoView({ behavior: 'smooth', block: 'center' }); toast('Reference driver selected, please set laps and budget then start training');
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
  $('api-key').placeholder = s.hasKey ? 'Saved, leave blank to keep unchanged' : 'Enter your API Key';
  $('key-status').textContent = s.keyFromEnvironment ? 'Use Key from environment variables' : s.hasKey ? '✓ Saved' : 'Not configured';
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
    $('api-key').value = ''; $('clear-key').checked = false; $('api-key').placeholder = state.settings.hasKey ? 'Saved, leave blank to keep unchanged' : 'Enter your API Key';
    $('key-status').textContent = state.settings.hasKey ? '✓ Saved' : 'Not configured'; $('settings-message').classList.remove('error');
    $('settings-message').textContent = 'Settings saved. Connection can be tested.'; renderSettings();
  }, 'Saving…');
});
$('test-api').addEventListener('click', () => busy($('test-api'), async () => {
  $('settings-message').textContent = 'Requesting saved model…'; $('settings-message').classList.remove('error');
  try { const result = await api('/api/settings/test', {}); $('settings-message').textContent = `✓ ${result.content}`; }
  catch (e) { $('settings-message').textContent = e.message; $('settings-message').classList.add('error'); throw e; }
}, 'Connecting…'));
$('coach-form').addEventListener('submit', e => {
  e.preventDefault(); const task = currentTask();
  if (!task) return toast('Please select a training task first');
  if (!state.settings.hasKey) { openSettings(); return; }
  busy($('coach-submit'), async () => {
    $('coach-output').textContent = `Analyzing training statistics for ”${task.name}”…`;
    try { const result = await api(`/api/tasks/${task.id}/coach`, { question: $('coach-question').value }); $('coach-output').textContent = result.content; }
    catch (e) { $('coach-output').textContent = e.message; throw e; }
  }, 'Analyzing…');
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
    $('environment-label').textContent = 'Autonomous Driving · Online Training Lab';
    $('node-label').textContent = 'Cloud Training Node';
    $('storage-label').textContent = 'Web Simulation Results · Account Independent Storage';
    $('privacy-note').textContent = 'Configuration belongs only to the current game account. API Key is stored in a server-restricted directory and is not returned to the browser. Online support for public network HTTPS model interfaces.';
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
  else if (query.has('task') && !requested) toast('Historical tasks in the link have been moved from the training platform, currently displaying available tasks.');
  const learn = state.replays.find(r => r.id === query.get('learn'));
  if (learn) selectLearningReference(learn, 0);
  else if (activeTask && (!requested || requested === activeTask && !requested.hasReplay)) { liveMode = true; $('live-toggle').textContent = 'Live'; }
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
} catch (e) { $('global-error').hidden = false; $('global-error').textContent = `Failed to load training platform:${e.message}.${APP_BASE ? 'After logging into the game, please return to this page to refresh.' : 'Please confirm that the local service is running.'}`; setConnection(false); if (APP_BASE) {
  $('game-link').hidden = false; $('login-panel').hidden = false; $('dashboard-page').hidden = true;
  $('environment-label').textContent = 'Autonomous Driving · Online Training Lab';
  $('settings-open').disabled = true; $('workspace-nav').hidden = true; menuToggle.hidden = true;
} }
