import { $, labels, count, time, percentage } from './presentation.js';

export function renderChart(task) {
  const history = task?.history || [];
  $('active-task-label').textContent = task?.name || 'Waiting for New Task';
  $('chart-status').textContent = task ? `${labels[task.status]} · ${task.message || ''}${task.lastResult ? ` · Recent progress ${percentage(task.lastResult.progress)}` : ''}` : 'Select a map, start your first experiment';
  $('chart-loss').textContent = history.length ? `LOSS ${Number(history.at(-1).loss).toFixed(3)} · ${Math.round(task.stepsPerSecond || 0)} steps/sec` : task?.config.exceedPolicy ? 'PPO · 33-dim observation / 15 actions' : 'PPO · 28-dim Observation / 12 Actions';
  const timed = history.some(h => h.bestMs != null);
  document.querySelector('.chart-panel .panel-header p').textContent = timed ? 'Total evaluation time and cumulative best, lower is better.' : 'Currently displays average reward per step; switches to time curve after completion.';
  document.querySelector('.legend').innerHTML = timed ? '<span><i class="lime"></i>Best</span><span><i class="blue"></i>Evaluation Median</span>' : '<span><i class="lime"></i>Average reward per step</span>';
  const W = 700, H = 285, left = 58, right = 24, top = 25, bottom = 35;
  const values = history.flatMap(h => timed ? [h.bestMs, h.medianMs].filter(x => x != null) : [h.reward]);
  let min = values.length ? Math.min(...values) : 0, max = values.length ? Math.max(...values) : 1;
  const pad = (max - min || Math.max(Math.abs(max) * 0.1, 0.05)) * 0.2; min -= pad; max += pad;
  const maxStep = Math.max(1, ...history.map(h => h.steps));
  const x = step => left + (W - left - right) * step / maxStep, y = v => H - bottom - (v - min) / (max - min) * (H - bottom - top);
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Actual training progress curve">`;
  for (let i = 0; i <= 4; i++) {
    const value = min + (max - min) * i / 4;
    svg += `<line x1="${left}" x2="${W - right}" y1="${y(value)}" y2="${y(value)}" stroke="#28363d" stroke-dasharray="3 5"/><text x="${left - 12}" y="${y(value) + 3}" text-anchor="end" fill="#6a818e" font-size="9" font-family="monospace">${history.length ? timed ? time(value) : value.toFixed(2) : ''}</text>`;
  }
  if (history.length) {
    for (let i = 0; i <= 4; i++) { const step = maxStep * i / 4; svg += `<text x="${x(step)}" y="${H - 10}" text-anchor="middle" fill="#6a818e" font-size="9" font-family="monospace">${count(Math.round(step))}</text>`; }
    for (const [key, color] of timed ? [['medianMs', '#62b6ff'], ['bestMs', '#d5f778']] : [['reward', '#d5f778']]) {
      const points = history.filter(h => h[key] != null);
      svg += `<polyline fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" points="${points.map(h => `${x(h.steps)},${y(h[key])}`).join(' ')}"/>`;
      for (const h of points) svg += `<circle cx="${x(h.steps)}" cy="${y(h[key])}" r="3" fill="${color}"><title>${count(h.steps)} Steps:${timed ? time(h[key]) : h[key].toFixed(4)}</title></circle>`;
    }
  }
  svg += '</svg>';
  if (!history.length) svg += '<div class="chart-empty"><span class="empty-icon">⌁</span><strong>First curve, starting from the first trial run</strong><p>After starting training, real data for each model update will be displayed here.</p></div>';
  $('chart').innerHTML = svg;
}
