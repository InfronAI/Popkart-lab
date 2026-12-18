import { trainingMethods } from '../../src/training-methods.mjs';
import { $, escape, running, labels, count, time, percentage } from './presentation.js';

function recordLink(href, label) {
  return href ? `<a class="button small" href="${escape(href)}" target="_blank" rel="noopener">${label}</a>` : '';
}

export function historyReplayLink(record) {
  return record.replay || (record.kind === '回放' ? record.href : null);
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
    ? `<button class="button small" data-action="pause" ${pending}>暂停</button>
       <button class="button small danger" data-action="stop" ${pending}>停止</button>`
    : '<button class="button small" data-action="resume">接着练</button>';
  return `${train}
    <button class="button small" data-action="replay" ${task.hasReplay ? '' : 'disabled'}>查看结果</button>
    <button class="button small" data-action="model" ${task.hasModel ? '' : 'disabled'}>导出</button>`;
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
  for (const [id, label] of Object.entries({ '': '全部方案', ...trainingMethods, other: '其他资料与导入记录' })) {
    methodControl.add(new Option(label, id));
  }

  function renderMethods(methods) {
    const container = $('method-summary');
    const markup = methods.map(({id, count: total, active, example}) => {
      const scope = [trackLabel(example?.track), example?.laps && example.laps + ' 圈'].filter(Boolean).join(' · ');
      const result = example?.ms != null ? time(example.ms, 3) + ' · ' + example.metric : example?.name;
      return `<div class="method-row"><a class="method-title" href="#method-${escape(id)}">${escape(trainingMethods[id])}</a>
        <span class="method-status${active ? ' is-running' : ''}">${active ? count(active) + ' 项运行中' : total ? '已有记录' : '暂无记录'}</span>
        <div class="method-result">${escape(result || '—')}<small>${escape([scope, example?.progress].filter(Boolean).join(' · '))}</small></div>
        <a class="method-records" href="#experiments-${escape(id)}">${count(total)} 条记录 ↗</a></div>`;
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
    const collisions = evaluation ? `平均碰撞 ${evaluation.collisions.toFixed(1)} 次` : '尚未评估';
    const selected = !selection().selectedExperiment && task.id === selection().selectedTask;
    return `<tr data-history-index="${index}" class="${selected ? 'selected' : ''}">
      <td>${recordName(task.name, selected)}<small>PPO · ${escape(trackLabel(config.trackId))} · 车型 ${config.vehicleId} · ${config.laps} 圈 · seed ${config.seed}</small></td>
      <td><span class="badge ${badge}" title="${escape(task.message)}">${labels[status] || escape(status)}</span>${error}</td>
      <td>${count(task.steps)} <span style="color:#647d87">/ ${count(config.totalSteps)}</span><div class="progress"><i style="width:${progress}%"></i></div></td>
      <td class="best-value">${time(task.bestMs, 3)}<small>${task.bestMs == null ? '等待完整完赛' : '任务最佳'}</small></td>
      <td>${percentage(evaluation?.completionRate)}<small>${collisions}</small></td>
      <td><div class="task-actions">${taskActions(task)}</div></td>
    </tr>`;
  }

  function experimentRow(record, index) {
    if (record.taskId) {
      const task = selection().state.tasks.find(task => task.id === record.taskId);
      if (task) return ppoRow(task, index);
    }
    const origin = [record.kind, trackLabel(record.track), record.laps && record.laps + ' 圈'].filter(Boolean).join(' · ');
    const updated = record.updated ? new Date(record.updated).toLocaleString('zh-CN', { hour12: false }) : '';
    const selected = historyRecordId(record) === selection().selectedExperiment;
    const playback = historyReplayLink(record);
    return `<tr data-history-index="${index}" class="${selected ? 'selected' : ''}">
      <td>${recordName(record.name, selected)}<small>${escape(origin)}</small><small>${escape(record.detail)}</small></td>
      <td><span class="badge ${record.active || record.completed ? '' : 'muted'}">${escape(record.status)}</span></td>
      <td>${escape(record.progress || '—')}<small>${escape(updated)}</small></td>
      <td class="best-value">${time(record.ms, 3)}<small>${escape(record.metric)}</small></td>
      <td>${record.hits == null ? '—' : count(record.hits) + ' 次碰撞'}</td>
      <td><div class="task-actions">${playback ? `<a class="button small" data-history-play href="${escape(playback)}" target="_blank" rel="noopener">查看结果</a>` : ''}${recordLink(record.review, '看复盘')}${record.href !== playback ? recordLink(record.href, '查看记录') : ''}</div></td>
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
      const labelsMap = { all: '全部', completed: '已完赛', incomplete: '非完赛 / 分段', running: '进行中' };
      for (const btn of document.querySelectorAll('[data-task-filter]')) {
        const key = btn.dataset.taskFilter;
        if (labelsMap[key] && Number.isFinite(historyData.counts[key])) {
          btn.textContent = `${labelsMap[key]} (${count(historyData.counts[key])})`;
        }
      }
    }
    $('task-count').textContent = count(total);
    const score = $('history-score');
    score.textContent = sort === 'recent' ? '成绩 · 用时' : '成绩 · 用时 ↑';
    if (sort === 'recent') score.removeAttribute('aria-sort');
    else score.setAttribute('aria-sort', 'ascending');
    $('tasks-empty').hidden = Boolean(rows.length);
    $('tasks-empty').querySelector('strong').textContent = '没有符合筛选条件的记录';
    $('history-prev').disabled = page <= 1;
    $('history-next').disabled = page >= pages;
    $('history-range').textContent = matched
      ? `第 ${count((page - 1) * size + 1)}–${count(Math.min(page * size, matched))} 条，共 ${count(matched)} 条` : '0 条记录';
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
      $('history-range').textContent = '实验记录读取失败 · ' + error.message;
      if (!historyData) $('method-summary').textContent = '实验概况暂时无法读取';
      if (!historyData) $('tasks-empty').querySelector('strong').textContent = '实验记录暂时无法读取';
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
