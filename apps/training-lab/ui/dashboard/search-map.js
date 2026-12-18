import { escape, time } from './presentation.js';
import { nodes, stages, lanes, edges, techniques } from './search-techniques.js';
import { phases, records, targetMs, tickMs, snapshotDay, sameTick, gateGroups, gateSource } from './search-history.js';

const icons = {
  archive: 'M4 6a8 3 0 1 0 16 0a8 3 0 1 0-16 0 M4 6v12c0 4 16 4 16 0V6 M4 12c0 4 16 4 16 0',
  branch: 'M3 12h5c6 0 3-7 9-7h3M8 12c6 0 3 7 9 7h3M8 12h12m-3-3 3 3-3 3M18 3l2 2-2 2m0 10 2 2-2 2',
  route: 'M7 5a2 2 0 1 0-4 0a2 2 0 1 0 4 0M17 19a2 2 0 1 0 4 0a2 2 0 1 0-4 0 M7 5h10a3.5 3.5 0 0 1 0 7H7a3.5 3.5 0 0 0 0 7h10',
  check: 'M20 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h10M8 11l4 4L21 4',
  plot: 'M3 4v16h18M6 14l4-6 4 4 7-9M6 17l4-3 4 2 7-5',
  tune: 'M3 6h4m4 0h10M3 12h10m4 0h4M3 18h6m4 0h8M7 4h4v4H7zM13 10h4v4h-4zM9 16h4v4H9z',
  target: 'M21 12a9 9 0 1 1-9-9M17 12a5 5 0 1 1-5-5M12 12l8-8m-3 3V3l3-2v3h3l-3 3z',
  gate: 'M3 20V5h18v15M8 20V10h8v10M3 10h5m8 0h5M8 5v5m4-5v5m4-5v5',
  film: 'M3 4h18v16H3zM9 9l6 3-6 3zM3 8h2m-2 4h2m-2 4h2m14-8h2m-2 4h2m-2 4h2',
  keys: 'M2 5h20v14H2zM6 9h.1m4 0h.1m4 0h.1m4 0h.1M6 12h.1m4 0h.1m4 0h.1m4 0h.1M8 15h8',
  net: 'M3 6l9 6-9 6M21 5l-9 7 9 7M3 6l9-3 9 2M3 18l9 3 9-2M12 4v16M2 5h2v2H2zM20 4h2v2h-2zM2 17h2v2H2zM20 18h2v2h-2zM10 10h4v4h-4z',
  shield: 'M12 2l8 3v6c0 5-4 9-8 11-4-2-8-6-8-11V5zM8 12l3 3 5-6',
  find: 'M17 10a7 7 0 1 1-14 0a7 7 0 0 1 14 0M16 16l5 5',
  left: 'M15 5l-7 7 7 7', right: 'M9 5l7 7-7 7', down: 'M5 9l7 7 7-7',
};
const glyph = id => `<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"><path d="${icons[id]}"/></svg>`;
const fmt = ms => time(ms, 3);
const best = records.at(-1);
const gap = best.ms - targetMs;
const used = techniques.filter(item => item.node !== 'coverage');
const num = i => String(i).padStart(2, '0');
const highlights = new Map([
  ['WR00', '原生基线'], ['Mirror', '两圈桥前改线'], ['Switch', '先喷后氮'],
  ['Maple', '借线重接'], ['Lark', '上坡联调'], [best.name, '跨圈保住领先'],
]);

function trendShortcut() {
  const path = records.map((r, i) => {
    const x = 2 + i * 104 / (records.length - 1);
    const y = 3 + 27 * (records[0].ms - r.ms) / (records[0].ms - best.ms);
    return (i ? 'L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1);
  }).join('');
  return `<button class="sm-trend" data-record="${records.length - 1}" aria-label="跳到成绩突破路线">
    <svg viewBox="0 0 111 34" width="111" height="34" aria-hidden="true">
      <path d="${path}V34H2Z" fill="#c6ec7016"/><path d="${path}" fill="none" stroke="currentColor" stroke-width="2"/>
      <circle cx="106" cy="30" r="3.2" fill="currentColor"/>
    </svg>突破路线 ↓</button>`;
}

function flowTemplate() {
  return `<section class="sm-panel sm-flow" aria-labelledby="sm-flow-title">
    <div class="sm-main">
      <div class="sm-section-head">
        <h2 id="sm-flow-title">技术协作流程</h2>
        <div class="sm-key"><span>已实践</span><span>当前重点</span><span>下一步</span></div>
      </div>
      <div class="sm-canvas">
        <div class="sm-stages">${stages.map((s, i) => `<span><b>${num(i + 1)}</b>${s}</span>`).join('')}</div>
        <div class="sm-graph">
          <svg class="sm-links" aria-hidden="true"></svg>
          ${lanes.map((lane, i) => `<div class="sm-lane">
            <span class="sm-lane-name">${['两圈计时', '走线探索', '教师与训练'][i]}</span>
            ${lane.map(id => {
              const node = nodes[id];
              return `<button type="button" class="sm-node" data-node="${id}" aria-controls="sm-detail" aria-pressed="false">
                <span class="sm-symbol">${glyph(node.icon)}</span>
                <span><strong>${node.title}</strong><small>${node.label}</small></span>
                ${node.status ? `<b>${node.status}</b>` : ''}
              </button>`;
            }).join('')}</div>`).join('')}
          <span class="sm-feedback">1636 刷圈 · 复验后回存历史库</span>
          <span class="sm-native">1636 原生教师直接蒸馏</span>
          <span class="sm-retrain">偏移样本回训</span>
        </div>
      </div>
    </div>
    <aside id="sm-detail" aria-live="polite" aria-atomic="true"></aside>
  </section>`;
}

function showNode(container, id) {
  const node = nodes[id];
  const related = side => edges.filter(edge => edge[1 - side] === id).map(edge => edge[side]);
  const links = side => related(side).map(key => `<button data-link="${key}">${nodes[key].title}</button>`).join('') || '项目原始数据';
  const method = node.method || 'evolution';
  const status = node.status === '下一步' ? '待验证' : node.status ? '当前重点' : '技术环节';
  const example = records.findLastIndex(r => r.node === id);
  const record = records[example];
  container.innerHTML = `<div class="sm-kicker">${glyph(node.icon)} ${status}</div>
    <h3>${node.title}</h3><p>${node.intro}</p>
    <dl><dt>上游</dt><dd>${links(0)}</dd><dt>产出</dt><dd>${node.output}</dd><dt>下游</dt><dd>${links(1)}</dd></dl>
    ${record ? `<button class="sm-example" data-record="${example}">${example ? '相关突破' : '导入基线'}　${record.name} · ${fmt(record.ms)} ↓</button>` : ''}
    <div class="sm-foot"><button data-filter="${id}">查看 ${node.methods.length} 项${id === 'coverage' ? '计划' : '技术'} ↓</button>
    <a href="#${id === 'coverage' ? 'training-methods' : 'experiments-' + method}">${id === 'coverage' ? '训练方案' : '相关实验'} ↗</a></div>`;
  container.dataset.tone = id;
}

// Connect the actual DOM centers so the same graph fits the mobile two-column layout.
function drawLinks(graph, selected) {
  if (!graph.clientWidth) return;
  const svg = graph.querySelector('svg.sm-links');
  const small = getComputedStyle(graph).getPropertyValue('--fold').trim() === '1';
  const rect = graph.getBoundingClientRect();
  const boxes = {};
  graph.querySelectorAll('[data-node]').forEach(button => {
    const { x, y, width, height } = button.getBoundingClientRect();
    const left = x - rect.x, top = y - rect.y;
    boxes[button.dataset.node] = { left, top, x: left + width / 2, y: top + height / 2, right: left + width, bottom: top + height };
  });
  const colors = { normal: '#57717e', focus: '#cbe97f', proposed: '#70c4ff' };
  const markers = Object.entries(colors).map(([key, color]) =>
    `<marker id="sm-${key}" markerWidth="6" markerHeight="6" viewBox="0 0 8 8" refX="7" refY="4" orient="auto"><path d="M0 0L8 4L0 8Z" fill="${color}"/></marker>`);
  svg.innerHTML = `<defs>${markers.join('')}</defs>` + edges.map(([from, to, type]) => {
    const a = boxes[from], b = boxes[to];
    const key = type === 'proposed' ? type : [from, to].includes(selected) ? 'focus' : 'normal';
    let d;
    if (small) {
      if (type === 'return' || !lanes.some(lane => lane.includes(from) && lane.includes(to))) return '';
      if (a.top !== b.top) d = `M${a.x} ${a.bottom}V${b.top - 2}`;
      else d = a.x < b.x ? `M${a.right} ${a.y}H${b.left - 3}` : `M${a.left} ${a.y}H${b.right + 3}`;
    } else if (type === 'teacher') {
      d = `M${a.left} ${a.y}h-5q-6 0 -6 6V${b.y-6}q0 6 6 6H${b.left-2}`;
    } else if (type === 'native') {
      d = `M${a.x} ${a.bottom}v13q0 8 8 8H${b.x-27}q8 0 8 -8V${b.bottom+4}`;
    } else if (type === 'return') {
      const sign = from === 'verify' ? -1 : 1;
      const y = sign === -1 ? 12 : rect.height - 12;
      d = `M${a.x} ${sign === -1 ? a.top : a.bottom}V${y - sign*8}q0 ${sign*8} -8 ${sign*8}H${b.x+8}q-8 0 -8 ${-sign*8}V${sign === -1 ? b.top-4 : b.bottom+4}`;
    } else if (a.x === b.x) {
      d = a.y < b.y ? `M${a.x} ${a.bottom}V${b.top-4}` : `M${a.x} ${a.top}V${b.bottom+4}`;
    } else {
      const mid = (a.right + b.left) / 2;
      d = `M${a.right} ${a.y}C${mid+10} ${a.y} ${mid-10} ${b.y} ${b.left-4} ${b.y}`;
    }
    return `<path d="${d}" fill="none" stroke="${colors[key]}" stroke-width="${key === 'normal' ? 1.4 : 1.9}" ${type === 'proposed' ? 'stroke-dasharray="5 4"' : ''} marker-end="url(#sm-${key})"/>`;
  }).join('');
}

function historyTemplate() {
  return `<section class="sm-panel sm-history" aria-labelledby="sm-history-title">
    <div class="sm-main">
      <div class="sm-section-head"><h2 id="sm-history-title">成绩突破路线</h2>
        <span class="sm-context">WR00 以来快了 <b>${records[0].ms - best.ms} ms</b> · ${records.length} 个成绩点</span></div>
      <div class="sm-periods" role="group" aria-label="按技术阶段跳转">
        ${phases.map(([title], index) => {
          const start = records.findIndex(r => r.phase === index);
          const end = records.findLast(r => r.phase === index);
          const delta = (records[start-1] || records[0]).ms - end.ms;
          return `<button data-phase="${index}"><b>${num(index+1)}</b>${title}<span>−${delta} ms</span></button>`;
        }).join('')}
      </div>
      <p id="sm-takeaway"></p>
      <div class="sm-plot">
        <svg aria-hidden="true"></svg>
        <input type="range" min="0" max="${records.length - 1}" step="1" value="${records.length - 1}" aria-label="拖动或用左右键选择历史成绩">
      </div>
      <div class="sm-plot-note">点击曲线或用方向键逐条查看。横轴按突破先后等距排列，越低越快。阶段差值从上一阶段末次成绩算起，首段从 WR00 算起。</div>
    </div>
    <aside class="sm-record">
      <div class="sm-record-nav">
        <button data-step="-1" aria-label="上一条成绩">${glyph('left')}</button>
        <select id="sm-pick" aria-label="按名称或成绩定位记录">
        ${records.map(({ name, ms }, i) => `<option value="${i}">${name} · ${fmt(ms)}</option>`).join('')}</select>
        <button data-step="1" aria-label="下一条成绩">${glyph('right')}</button>
      </div>
      <div id="sm-record-details" aria-live="polite" aria-atomic="true"></div>
    </aside>
    <details class="sm-log">
      <summary>逐次突破与所用技术 <span>${records.length} 条 · 含导入基线</span>${glyph('down')}</summary>
      <div class="sm-sequence" tabindex="0" aria-label="按成绩先后排列的技术明细">
        ${records.map((r, i) => `${records[i-1]?.phase !== r.phase ? `<h3>${num(r.phase+1)}　${phases[r.phase][0]}</h3>` : ''}
          <button data-record="${i}"><strong>${r.name}</strong>
            <span>${fmt(r.ms)}</span><b>${i ? '−' + (records[i-1].ms - r.ms) + ' ms' : '基线'}</b>
            <em>${nodes[r.node].title}</em><span>${r.change}</span></button>`).join('')}
      </div>
    </details>
  </section>`;
}

function drawPlot(plot, index) {
  const { clientWidth: width, clientHeight: height } = plot;
  if (!width) return;
  const left = 68, right = width - 14, bottom = height - 27;
  const x = i => left + (right - left) * i / (records.length - 1);
  const y = ms => bottom - (ms - targetMs) / (91000 - targetMs) * (bottom - 21);
  const cy = i => y(records[i].ms);
  const phase = records[index].phase;
  const first = records.findIndex(r => r.phase === phase);
  const last = records.findLastIndex(r => r.phase === phase);
  const axes = [91000, 90720, 90440, 90160, targetMs].map(ms =>
    `<g class="${ms === targetMs ? 'sm-goal' : 'sm-axis'}">
      <path d="M${left} ${y(ms)}H${right}"/><text x="${left - 9}" y="${y(ms)+4}" text-anchor="end">${fmt(ms)}</text>
    </g>`).join('');
  const line = records.map((r, i) => i ? `H${x(i)}V${y(r.ms)}` : `M${left} ${cy(0)}`).join('');
  const points = records.map(({ name, ms, phase: at }, i) => {
    const isLabel = highlights.has(name) && (width > 665 || ['WR00', 'Switch', best.name].includes(name));
    const anchor = i === 0 ? 'start' : i === records.length - 1 ? 'end' : 'middle';
    const below = name === 'Mirror' || name === 'Maple';
    const offset = i === 0 ? -12 : below ? 31 : -28;
    const tip = width < 475 ? highlights.get(name) : name + ' · ' + highlights.get(name);
    return `<circle cx="${x(i)}" cy="${cy(i)}" r="${isLabel ? 3.7 : 2.1}" fill="${at === phase ? 'var(--lime)' : '#89abb9'}"/>
      ${isLabel ? `<path d="M${x(i)} ${cy(i)}v${offset + (below ? -12 : 5)}" stroke="#7f9da9"/>
        <text class="sm-tag" x="${x(i)}" y="${cy(i)+offset}" text-anchor="${anchor}">${tip}</text>` : ''}`;
  }).join('');
  plot.querySelector('svg').innerHTML = `<defs>
    <linearGradient id="sm-shade" x2="0" y2="1"><stop stop-color="#93c6cb" stop-opacity=".16"/><stop offset="1" stop-color="#93c6cb" stop-opacity="0"/></linearGradient></defs>
    <rect x="${x(first)-4}" y="4" width="${x(last) - x(first)+8}" height="${bottom-4}" fill="#c8ef750a" rx="4"/>
    ${axes}<text x="${right}" y="${bottom+17}" text-anchor="end" fill="#72c9ff">目标 ${fmt(targetMs)}</text>
    <path d="${line}V${bottom}H${left}Z" fill="url(#sm-shade)"/>
    <path d="${line}" fill="none" stroke="#81a7b5" stroke-width="1.6"/>
    <path d="M${x(first)} ${cy(first)}${records.slice(first+1,last+1).map((r,i) => `H${x(first+i+1)}V${y(r.ms)}`).join('')}" stroke="var(--lime)" stroke-width="2.4" fill="none"/>
    <path d="M${x(index)} ${cy(index)}V${bottom}" stroke="#d5f778aa" stroke-dasharray="3 4"/>
    ${points}
    <circle cx="${x(index)}" cy="${cy(index)}" r="10" fill="#d5f77833"/>
    <circle cx="${x(index)}" cy="${cy(index)}" r="5.5" fill="var(--lime)" stroke="#18251d" stroke-width="2"/>`;
}

function recentTemplate() {
  const current = sameTick.at(-1);
  return `<div class="sm-focus">
    <button data-link="relay"><strong>${glyph('route')} 当前 · 从出弯追到下一喷</strong>
      <span>${best.name} 借用首圈上桥转向，超过 CUDA v64，跑出 ${fmt(best.ms)}。${current.name} 追平纪录。飞坡新路线一度更快，补气和第二喷接上后仍慢 16 毫秒。</span></button>
    <button data-link="coverage"><strong>${glyph('target')} 下一步 · ${nodes.coverage.title}</strong>
      <span>参考次圈的收漂节奏，观察首圈五喷后的优势能否保留到上桥。按终点门插值估算，还需提前约 ${(current.gate - best.ms + tickMs).toFixed(2)} 毫秒才能跑到 ${fmt(best.ms - tickMs)}。</span></button>
  </div>`;
}

function catalogTemplate() {
  return `<section class="sm-panel sm-catalog" aria-labelledby="sm-library-title">
    <div class="sm-section-head"><h2 id="sm-library-title">技术索引</h2>
      <div class="sm-tools">
        <label>${glyph('find')}<input id="sm-query" type="search" aria-label="搜索技术、说明或来源" placeholder="搜索技术或源文件"></label>
        <select id="sm-filter" aria-label="筛选技术环节"><option value="">全部环节</option>
          ${Object.entries(nodes).map(([id, n]) => `<option value="${id}">${n.title} · ${n.methods.length}</option>`).join('')}
        </select>
        <button id="sm-clear">重置</button>
      </div>
    </div>
    <p id="sm-count" role="status"></p>
    <div id="sm-cards"></div>
  </section>`;
}

export function renderSearchMap(root) {
  if (root.querySelector('.sm-flow')) return;
  root.innerHTML = `<div class="sm-title">
    <div><h1 id="search-map-title">搜索技术图谱</h1><p>城镇高速公路 <i>·</i> ${snapshotDay} 实验快照 <i>·</i> ${used.length} 项已实践技术 <i>·</i> <a href="#race-guide" class="rg-link">查看分段跑法 →</a></p></div>
    <div class="sm-stats">
      ${trendShortcut()}
      <div><small>原厂 1636 · 两圈最佳</small><strong>${fmt(best.ms)}</strong></div>
      <div><small>目标用时</small><strong>${fmt(targetMs)}</strong></div>
      <div><small>距目标 ${gap / tickMs} 帧</small><strong>${gap} <span>ms</span></strong></div>
    </div>
  </div>
  ${flowTemplate()}${recentTemplate()}${historyTemplate()}${catalogTemplate()}
  <p class="sm-notes">计时口径为原厂 1636、7 档、0 m 起跑、8 ms、手动双加速、无空气墙。按相邻代表成绩计算差值，同帧路线只记一次。资料来自项目决策记录和本地复验文件。</p>`;
  const get = selector => root.querySelector(selector);
  const graph = get('.sm-graph'), plot = get('.sm-plot'), range = get('.sm-plot input');
  const search = get('#sm-query'), filter = get('#sm-filter');
  let selected = 'relay', index = records.length - 1;

  function chooseNode(id) {
    selected = id;
    graph.querySelectorAll('[data-node]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.node === id)));
    showNode(get('#sm-detail'), id);
    drawLinks(graph, selected);
  }

  function chooseRecord(i) {
    index = Math.max(0, Math.min(records.length-1, i));
    const r = records[index], gain = index ? records[index - 1].ms - r.ms : 0;
    const variants = gateGroups.get(r.name) || [];
    const text = `${r.name} · ${fmt(r.ms)}`;
    range.value = String(index);
    range.setAttribute('aria-valuetext', text);
    root.querySelector('.sm-sequence [aria-current]')?.removeAttribute('aria-current');
    root.querySelector(`.sm-sequence [data-record="${index}"]`).setAttribute('aria-current', 'step');
    get('#sm-pick').value = String(index);
    root.querySelectorAll('[data-step]').forEach(btn => btn.disabled = !records[index + Number(btn.dataset.step)]);
    root.querySelectorAll('[data-phase]').forEach(btn => btn.setAttribute('aria-pressed', String(+btn.dataset.phase === r.phase)));
    get('#sm-takeaway').textContent = phases[r.phase][1];
    get('#sm-record-details').innerHTML = `<div class="sm-record-title"><strong>${fmt(r.ms)}</strong>
      <span>${gain ? '快 ' + gain + ' ms · ' + gain/tickMs + ' 帧' : '导入基线'}</span></div>
      <h3>${r.name}<small>${num(index+1)} / ${records.length}</small></h3>
      <p>${r.change}</p>
      ${r === best ? `<p class="sm-delta">比 CUDA v9（1:30.928）快 ${records.find(p => p.name === 'CUDA v9').ms - best.ms} ms</p>` : ''}
      <button class="sm-jump" data-link="${r.node}">${glyph(nodes[r.node].icon)}${nodes[r.node].title} ↗</button>
      <details><summary>复验文件与口径</summary><code>${r.file}</code>
      <p>独立两圈，0 硬撞、0 复位。差值含该次所有改动。${variants.length ? '以下路线整步计时相同，过门插值仅供诊断。' : ''}</p>
      ${variants.map(item => `<p>${item.name} · ${item.change} · ${item.gate.toFixed(3)} ms</p><code>${gateSource(item)}</code>`).join('')}</details>`;
    drawPlot(plot, index);
    chooseNode(r.node);
  }

  function listMethods() {
    const q = search.value.trim().toLowerCase();
    const items = techniques.filter(item => (!filter.value || item.node === filter.value)
      && [item.name, item.description, item.source, nodes[item.node].title].some(t => t.toLowerCase().includes(q)));
    const planned = items.filter(item => item.node === 'coverage').length;
    get('#sm-count').textContent = items.length
      ? `${items.length - planned} 项已实践 · ${planned} 项待验证　展开查看做法与项目来源`
      : '没有匹配的技术，试试其他关键词或重置筛选。';
    get('#sm-cards').innerHTML = items.map(item => `<details>
      <summary>${glyph(nodes[item.node].icon)}<span>${escape(item.name)}</span>${item.node === 'coverage' ? '<b>计划</b>' : ''}${glyph('down')}</summary>
      <div><p>${escape(item.description)}</p><code>${escape(item.source)}</code>
      <button data-link="${item.node}">定位到${nodes[item.node].title} ↑</button></div></details>`).join('');
  }

  function reveal(element) {
    element.focus({ preventScroll: true });
    element.scrollIntoView({ block: 'center' });
  }
  root.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    const { node, link, step, phase, record } = button.dataset;
    if (node || link) {
      chooseNode(node || link);
      if (link) reveal(graph.querySelector(`[data-node="${link}"]`));
      if (get('.sm-flow').clientWidth < 1020) get('#sm-detail').scrollIntoView({ block: 'nearest' });
    } else if (record !== undefined) {
      chooseRecord(Number(record));
      reveal(range);
    } else if (phase !== undefined) chooseRecord(records.findLastIndex(r => r.phase === Number(phase)));
    else if (step !== undefined) chooseRecord(index + Number(step));
    else if (button.dataset.filter || button.id === 'sm-clear') {
      search.value = '';
      filter.value = button.dataset.filter || '';
      listMethods();
      reveal(search);
    }
  });
  range.addEventListener('input', () => chooseRecord(+range.value));
  get('#sm-pick').addEventListener('change', event => chooseRecord(+event.target.value));
  search.addEventListener('input', listMethods);
  filter.addEventListener('change', listMethods);
  listMethods();
  chooseRecord(index);
  const observer = new ResizeObserver(() => { drawLinks(graph, selected); drawPlot(plot, index); });
  observer.observe(graph);
  observer.observe(plot);
}
