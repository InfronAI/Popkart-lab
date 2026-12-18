import { trainingMethods } from '../../src/training-methods.mjs';
import { $, escape, running, labels, count, time, percentage } from './presentation.js';

function recordLink(href, label) {
  return href ? `<a class="button small" href="${escape(href)}" target="_blank" rel="noopener">${label}</a>` : '';
}

export function historyReplayLink(record) {
  return record.replay || (record.kind === 'Replay' ? record.href : null);
}

export function historyRecordId(record) {
  return record.href || record.key || `${record.kind}/${record.name}/${record.detail ?? ''}`;
}

function recordName(name, selected) {
  return `<button type="button" class="history-record-name" aria-controls="race-monitor" aria-pressed="${selected}">${escape(name)}</button>`;
}

function taskActions(task) {
  const pending = ['pausing', 'stopping'].includes(task.status) ? 'disabled' : '';
  const train = running(task)
    ? `<button class="button small" data-action="pause" ${pending}>PAUSE</button>
       <button class="button small danger" data-action="stop" ${pending}>Stop</button>`
    : '<button class="button small" data-action="resume">Continue Practice</button>';
  return `${train}
    <button class="button small" data-action="replay" ${task.hasReplay ? '' : 'disabled'}>View results</button>
    <button class="button small" data-action="model" ${task.hasModel ? '' : 'disabled'}>Export</button>`;
}

export function createHistoryTable(api, selection) {
  let historyPage = 1;
  const initialQuery=new URLSearchParams(location.search).get('experiment');
  if(initialQuery)$('history-search').value=initialQuery;
  let historyData;
  let latestRequest = 0;
  let searchTimer;

  function trackLabel(id) {
    return selection().state?.resources.tracks.find(track => track.id === id)?.name || id || '';
  }

  const methodControl = $('history-method');
  for (const [id, label] of Object.entries({ '': 'All methods', ...trainingMethods, other: 'Other Data and Import Records' })) {
    methodControl.add(new Option(label, id));
  }

  function renderMethods(methods) {
    const container = $('method-summary');
    const markup = methods.map(({id, count: total, active, example}) => {
      const scope = [trackLabel(example?.track), example?.laps && example.laps + ' , side-by-side review'].filter(Boolean).join(' · ');
      const result = example?.ms != null ? time(example.ms, 3) + ' · ' + example.metric : example?.name;
      return `<div class="method-row"><a class="method-title" href="#method-${escape(id)}">${escape(trainingMethods[id])}</a>
        <span class="method-status${active ? ' is-running' : ''}">${active ? count(active) + ' Items Running' : total ? 'Existing Records' : 'No Records'}</span>
        <div class="method-result">${escape(result || '—')}<small>${escape([scope, example?.progress].filter(Boolean).join(' · '))}</small></div>
        <a class="method-records" href="#experiments-${escape(id)}">${count(total)} Records ↗</a></div>`;
    }).join('');
    if (container._markup !== markup) {
      container.innerHTML = markup;
      container._markup = markup;
    }
  }

  function ppoRow(task, index) {
    const { config, evaluation, status } = task;
    const badge = ['failed', 'evaluating'].includes(status) ? status : running(task) ? '' : 'muted';
    const error = status === 'failed'
      ? `<small title="${escape(task.message)}">${escape(task.message.slice(0, 25))}</small>` : '';
    const progress = Math.min(100, task.steps / config.totalSteps * 100);
    const collisions = evaluation ? `Average collision ${evaluation.collisions.toFixed(1)} times` : 'Not Yet Evaluated';
    const selected = !selection().selectedExperiment && task.id === selection().selectedTask;
    return `<tr data-history-index="${index}" class="${selected ? 'selected' : ''}">
      <td>${recordName(task.name, selected)}<small>PPO · ${escape(trackLabel(config.trackId))} · Vehicle Model ${config.vehicleId} · ${config.laps} Lap · Seed ${config.seed}</small></td>
      <td><span class="badge ${badge}" title="${escape(task.message)}">${labels[status] || escape(status)}</span>${error}</td>
      <td>${count(task.steps)} <span style="color:#647d87">/ ${count(config.totalSteps)}</span><div class="progress"><i style="width:${progress}%"></i></div></td>
      <td class="best-value">${time(task.bestMs, 3)}<small>${task.bestMs == null ? 'Waiting for Full Finish' : 'Run best'}</small></td>
      <td>${percentage(evaluation?.completionRate)}<small>${collisions}</small></td>
      <td><div class="task-actions">${taskActions(task)}</div></td>
    </tr>`;
  }

  function experimentRow(record, index) {
    if (record.taskId) {
      const task = selection().state.tasks.find(task => task.id === record.taskId);
      if (task) return ppoRow(task, index);
    }
    const origin = [record.kind, trackLabel(record.track), record.laps && record.laps + ' , side-by-side review'].filter(Boolean).join(' · ');
    const updated = record.updated ? new Date(record.updated).toLocaleString('en-US', { hour12: false }) : '';
    const selected = historyRecordId(record) === selection().selectedExperiment;
    const playback = historyReplayLink(record);
    return `<tr data-history-index="${index}" class="${selected ? 'selected' : ''}">
      <td>${recordName(record.name, selected)}<small>${escape(origin)}</small><small>${escape(record.detail)}</small></td>
      <td><span class="badge ${record.active || record.completed ? '' : 'muted'}">${escape(record.status)}</span></td>
      <td>${escape(record.progress || '—')}<small>${escape(updated)}</small></td>
      <td class="best-value">${time(record.ms, 3)}<small>${escape(record.metric)}</small></td>
      <td>${record.hits == null ? '—' : count(record.hits) + ' Collisions'}</td>
      <td><div class="task-actions">${playback ? `<a class="button small" data-history-play href="${escape(playback)}" target="_blank" rel="noopener">View results</a>` : ''}${recordLink(record.review, 'Watch Replay')}${record.href !== playback ? recordLink(record.href, 'View Record') : ''}</div></td>
    </tr>`;
  }

  function renderTasks() {
    if (!historyData) return;
    const { rows, total, page, pages, matched, size, sort } = historyData;
    const markup = rows.map(experimentRow).join('');
    const table = $('tasks-body');
    if (table._markup !== markup) {
      table.innerHTML = markup;
      table._markup = markup;
    }
    if (historyData.counts) {
      const labelsMap = { all: 'All', completed: 'Race finished', incomplete: 'Not finished / Split', running: 'In Progress' };
      for (const btn of document.querySelectorAll('[data-task-filter]')) {
        const key = btn.dataset.taskFilter;
        if (labelsMap[key] && Number.isFinite(historyData.counts[key])) {
          btn.textContent = `${labelsMap[key]} (${count(historyData.counts[key])})`;
        }
      }
    }
    $('task-count').textContent = count(total);
    const score = $('history-score');
    score.textContent = sort === 'recent' ? 'Score · Time' : 'Score · Time ↑';
    if (sort === 'recent') score.removeAttribute('aria-sort');
    else score.setAttribute('aria-sort', 'ascending');
    $('tasks-empty').hidden = Boolean(rows.length);
    $('tasks-empty').querySelector('strong').textContent = 'No records match the filter criteria';
    $('history-prev').disabled = page <= 1;
    $('history-next').disabled = page >= pages;
    $('history-range').textContent = matched
      ? `Lap ${count((page - 1) * size + 1)}–${count(Math.min(page * size, matched))} Records, Total ${count(matched)} Records` : '0 Records';
  }

  async function refreshHistory(reset = false) {
    const { state, taskFilter, selectedTrack } = selection();
    if (!state) return;
    if (reset) historyPage = 1;
    const serial = ++latestRequest;
    const params = new URLSearchParams({
      page: historyPage,
      status: taskFilter,
      q: $('history-search').value.trim(),
      kind: $('history-kind').value,
      method: methodControl.value,
      track: $('history-scope').value ? selectedTrack : '',
      sort: $('history-sort').value,
    });
    try {
      const data = await api('/api/experiments?' + params);
      if (serial !== latestRequest) return;
      historyData = data;
      historyPage = data.page;
      $('project-records').textContent = count(data.total);
      $('project-active').textContent = count(data.overview.active);
      $('project-methods').textContent = count(data.overview.methods);
      $('project-time').textContent = time(data.overview.officialMs, 3);
      renderMethods(data.methods);
      renderTasks();
    } catch (error) {
      if (serial !== latestRequest) return;
      $('history-range').textContent = 'Failed to read experiment record · ' + error.message;
      if (!historyData) $('method-summary').textContent = 'Experiment overview temporarily unavailable';
      if (!historyData) $('tasks-empty').querySelector('strong').textContent = 'Experiment records temporarily unavailable';
    }
  }

  methodControl.onchange = $('history-kind').onchange = $('history-scope').onchange =
    $('history-sort').onchange = () => refreshHistory(true);
  $('history-search').oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => refreshHistory(true), 180);
  };
  $('history-prev').onclick = () => { historyPage--; refreshHistory(); };
  $('history-next').onclick = () => { historyPage++; refreshHistory(); };
  function selectMethod(id) {
    methodControl.value = id;
    $('history-search').value = $('history-kind').value = $('history-scope').value = '';
    document.querySelector('[data-task-filter="all"]').click();
    methodControl.focus({ preventScroll:true });
    $('experiment-history').scrollIntoView({ block:'start' });
  }
  return { renderTasks, refreshHistory, selectMethod, recordAt: index => historyData?.rows[index] };
}
