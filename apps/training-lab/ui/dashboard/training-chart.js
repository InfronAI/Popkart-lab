import { $, labels, count, time, percentage } from './presentation.js';

export function renderChart(task) {
  const history = task?.history || [];
  $('active-task-label').textContent = task?.name || '等待新任务';
  $('chart-status').textContent = task ? `${labels[task.status]} · ${task.message || ''}${task.lastResult ? ` · 最近推进 ${percentage(task.lastResult.progress)}` : ''}` : '选择地图，开始你的第一个实验';
  $('chart-loss').textContent = history.length ? `LOSS ${Number(history.at(-1).loss).toFixed(3)} · ${Math.round(task.stepsPerSecond || 0)} 步/秒` : task?.config.exceedPolicy ? 'PPO · 33 维观测 / 15 个动作' : 'PPO · 28 维观测 / 12 个动作';
  const timed = history.some(h => h.bestMs != null);
  document.querySelector('.chart-panel .panel-header p').textContent = timed ? '完整评估用时与累计最佳，越低越好。' : '当前展示实际平均每步奖励；完赛后切换为用时曲线。';
  document.querySelector('.legend').innerHTML = timed ? '<span><i class="lime"></i>最佳</span><span><i class="blue"></i>评估中位数</span>' : '<span><i class="lime"></i>平均每步奖励</span>';
  const W = 700, H = 285, left = 58, right = 24, top = 25, bottom = 35;
  const values = history.flatMap(h => timed ? [h.bestMs, h.medianMs].filter(x => x != null) : [h.reward]);
  let min = values.length ? Math.min(...values) : 0, max = values.length ? Math.max(...values) : 1;
  const pad = (max - min || Math.max(Math.abs(max) * 0.1, 0.05)) * 0.2; min -= pad; max += pad;
  const maxStep = Math.max(1, ...history.map(h => h.steps));
  const x = step => left + (W - left - right) * step / maxStep, y = v => H - bottom - (v - min) / (max - min) * (H - bottom - top);
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="实际训练进度曲线">`;
  for (let i = 0; i <= 4; i++) {
    const value = min + (max - min) * i / 4;
    svg += `<line x1="${left}" x2="${W - right}" y1="${y(value)}" y2="${y(value)}" stroke="#28363d" stroke-dasharray="3 5"/><text x="${left - 12}" y="${y(value) + 3}" text-anchor="end" fill="#6a818e" font-size="9" font-family="monospace">${history.length ? timed ? time(value) : value.toFixed(2) : ''}</text>`;
  }
  if (history.length) {
    for (let i = 0; i <= 4; i++) { const step = maxStep * i / 4; svg += `<text x="${x(step)}" y="${H - 10}" text-anchor="middle" fill="#6a818e" font-size="9" font-family="monospace">${count(Math.round(step))}</text>`; }
    for (const [key, color] of timed ? [['medianMs', '#62b6ff'], ['bestMs', '#d5f778']] : [['reward', '#d5f778']]) {
      const points = history.filter(h => h[key] != null);
      svg += `<polyline fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" points="${points.map(h => `${x(h.steps)},${y(h[key])}`).join(' ')}"/>`;
      for (const h of points) svg += `<circle cx="${x(h.steps)}" cy="${y(h[key])}" r="3" fill="${color}"><title>${count(h.steps)} 步：${timed ? time(h[key]) : h[key].toFixed(4)}</title></circle>`;
    }
  }
  svg += '</svg>';
  if (!history.length) svg += '<div class="chart-empty"><span class="empty-icon">⌁</span><strong>第一条曲线，始于第一次试跑</strong><p>启动训练后，这里将展示模型每轮更新的真实数据。</p></div>';
  $('chart').innerHTML = svg;
}
