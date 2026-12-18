import { createRaceView } from '../../public/telemetry-scene.js';
import { time } from './presentation.js';
import { resultDir, tickMs } from './search-history.js';
import { guideHash, guideSource, lapEnds, laps, sections } from './race-sections.js';

const clock = row => time(row * tickMs, 3);
const num = n => String(n).padStart(2, '0');
const range = part => `${clock(part.start)} – ${clock(part.end)}`;
const eventNames = { gain: '补到一罐', nitro: '开氮', short: '小喷', dual: '双加速', ex: 'EX',
  graze: '充能轻擦', drift: '起漂', grip: '收漂', jump: '起飞', land: '落地' };
const keys = { 1: '↑', 2: '↓', 4: '←', 8: '→', 16: 'Shift', 32: 'Ctrl', 64: '空格' };
const file = ext => './api/experiment-file?' + new URLSearchParams({file: `${resultDir}/${guideSource}.${ext}`});
const video = (p, t) => `https://www.bilibili.com/video/BV1cQCQzrEGd/?p=${p}&t=${t}`;
const videoLink = (p, t, text) => `<a class="rg-link" href="${video(p,t)}" target="_blank" rel="noopener noreferrer">${text} ↗</a>`;
const lapName = n => n ? '第二圈' : '第一圈';
const other = part => laps[1 - part.lap][part.index];
const labels = new Map([[0, '起步'], [lapEnds[0] - 1, '首圈过线'], [lapEnds[0], '次圈开始'], [lapEnds[1] - 1, '冲线']]);

function playerNote(part) {
  const lap = part.lap, i = part.index;
  if (!lap && i < 2) return [2, 5, 'P2 中左车在比赛 2.000 秒领先右车 23 ms，4.000 秒领先 87 ms。注意两台车起步时的横移和回正位置。'];
  if (!lap && i === 4) return [2, 11, 'P2 中左车在比赛 8.992 秒已领先右车 169 ms。P1 画面在比赛约 7.5 秒有两罐，本页到 9.112 秒才满两罐。'];
  if (!lap && i === 5) return [1, 13, 'P1 在播放器 14.17 秒左右从两罐降为一罐，16.03 秒又有两罐。本地在这里同一步用掉两罐，可比较分开用氮的上坡出速。'];
  if (i === 22 || i === 23) return [1, lap ? 88 : 44, lap
    ? 'P1 在 1:29.8 沿粉色台阶走，1:31.3 已回主路。把第一跳靠左、下阶角度和末弯补气一起验证。'
    : 'P1 在 0:45.3 沿左侧人行道行驶，0:46.8 切回主路。首圈还需比较过线库存和下一弯用时。'];
  if (lap && i === 24) return [2, 90, 'P2 的左车在 1:30 时领先 238 ms，1:33 缩到 137 ms，完赛扩大至 304 ms。应跟踪下阶后的方向和冲线速度。'];
  if (lap && i === 25) return [1, 92, '玩家距终点约一秒时还有一罐，车速约 282 km/h，约 0.2 秒后用掉。本页示范距终点约一秒时为 267 km/h，最后一罐已经用出。两者按剩余时间粗对齐。'];
  return null;
}

// P1 is aligned approximately by its on-screen finish, not by our input clock.
function stockChart() {
  const rows = [
    ['玩家画面', 91633, 93133, 94000],
    ['本页示范', (11041 + 1) * tickMs, (11104 + 1) * tickMs, lapEnds[1] * tickMs],
  ];
  return `<figure class="rg-stock-chart">
    <figcaption>冲线前 3 秒 · 最后一罐在手的时间</figcaption>
    ${rows.map(([label,start,end,finish]) => `<div><span>${label}</span>
      <div><i style="left:${(3000 + start - finish) / 30}%;width:${(end - start) / 30}%"></i></div>
      <b>${((end-start)/1000).toFixed(2)} 秒</b></div>`).join('')}
    <div><span></span><div><small>−3 秒</small><small>−2 秒</small><small>−1 秒</small><small>过线</small></div></div>
  </figure>`;
}

function layout() {
  return `<header class="rg-head">
    <div><h1 id="race-guide-title">分段跑法</h1>
    <p>城镇高速公路 · 光明骑士 迅　<a class="rg-link" href="#race-guide-rival">玩家对照 ↓</a>　<a class="rg-link" href="#search-map">搜索技术图谱 ↗</a></p></div>
    <div class="rg-best"><div>示范用时<b>${clock(lapEnds.at(-1))}</b></div><div>分段<b>${sections.length}</b></div><div>跟练提示<b>${sections.reduce((count, part) => count + part.cues.length, 0)} <small>条</small></b></div></div>
  </header>
  <div class="rg-trace">${laps.map((lap,n) => `<section>
    <div><button data-lap="${n}" title="切到${lapName(n)}的相同路段">${lapName(n)} <b>${clock(lapEnds[n]-lap[0].start)}</b></button><small>车速 0–340 km/h · ${lap.length} 段</small></div>
    <div class="rg-chart" aria-label="${lapName(n)}的车速走势，选择分段">
      <svg aria-hidden="true" viewBox="0 0 1000 75" preserveAspectRatio="none"></svg>
      ${lap.map(p => `<button data-part="${p.number}" style="flex:${p.end-p.start}" title="${p.title} · ${range(p)}" aria-label="${lapName(n)} ${p.title}"></button>`).join('')}
      <i hidden></i>
    </div></section>`).join('')}
  </div>
  <div class="rg-grid">
    <aside class="rg-directory rg-card">
      <div class="rg-aside-head"><strong>路段目录</strong><small id="rg-count"></small></div>
      <div id="rg-list"></div>
    </aside>
    <div class="rg-center">
      <section class="rg-card rg-film">
        <div class="rg-heading"><button data-move="-1" aria-label="上一段">‹</button>
          <h2 id="rg-name"></h2><select id="rg-picker" aria-label="选择路段">${laps.map((list,n)=>`<optgroup label="${lapName(n)}">${list.map(p=>`<option value="${p.number}">${num(p.number)}　${p.title}</option>`).join('')}</optgroup>`).join('')}</select>
          <button data-move="1" aria-label="下一段">›</button><button id="rg-view">俯视路线</button></div>
        <div class="rg-screen">
          <canvas id="rg-canvas" aria-label="当前赛道回放"></canvas>
          <div id="rg-overhead"><svg viewBox="50 -1340 880 1240" role="img" aria-label="整圈线路和当前路段">
            <path id="rg-route"/><path id="rg-path"/><circle id="rg-pin" r="20"/></svg>
            <span id="rg-status" role="status">正在读取本地回放…</span></div>
        </div>
        <div class="rg-controls">
          <div class="rg-scrub"><span id="rg-in"></span><input type="range" id="rg-seek" aria-label="段内逐步定位" step="1"><span id="rg-out"></span></div>
          <div class="rg-buttons"><button id="rg-play">▶ 播放</button><button data-step="-1" aria-label="后退 8 毫秒">−8 ms</button>
            <button data-step="1" aria-label="前进 8 毫秒">+8 ms</button>
            <select id="rg-rate" aria-label="播放速度"><option value=".25">0.25×</option><option value=".5" selected>0.5×</option><option value="1">1×</option></select>
            <label><input type="checkbox" id="rg-all"> 连播</label></div>
        </div>
      </section>
      <section id="rg-current" class="rg-card">
        <div class="rg-readouts"><div>本段已跑<b id="rg-elapsed"></b></div><div>比赛计时<b id="rg-clock"></b></div><div>车速 km/h<b id="rg-speed"></b></div><div>侧滑角<b id="rg-slip"></b></div><div>氮气<b id="rg-stock"></b></div></div>
        <div class="rg-row"><small>按键顺序</small><span id="rg-edges"></span></div>
        <div class="rg-row"><small>按住的键</small><span id="rg-held"></span><strong id="rg-state"></strong></div>
      </section>
    </div>
    <article class="rg-card rg-notes">
      <div id="rg-section"></div>
      <div id="rg-events"></div>
    </article>
  </div>
  <details class="rg-card rg-info" id="rg-rival"><summary>玩家对照　<span>疾影迅 · 两圈左侧人行道</span></summary>
    <p>whoiszero_ 的 ${videoLink(1,98,'P1 结算')} 显示 1:29.96。${videoLink(2,96,'P2 正式计时')} 左车 45.584 + 44.400 = 1:29.984，右车 45.808 + 44.480 = 1:30.288。左车比本页两圈分别少用 48 和 160 ms。车型、重放和计时条件未统一，不能把差值直接算成可移植的收益。</p>
    <p>${videoLink(2,5,'起步至首弯')} 左车在比赛 8.992 秒时已领先右车 169 ms。${videoLink(1,44,'首圈两跳')} 和 ${videoLink(1,88,'次圈两跳')} 都能看到左线。${videoLink(2,90,'末段对照')} 中领先幅度先缩小再扩大。录像只能判断可见走线，无法确认四轮触地时刻或还原同一步内的按键。</p>
    ${stockChart()}
    <p>${videoLink(1,91,'P1 下阶后')} 视频 91.633 秒出现一罐，93.133 秒清空，过线约在 94 秒。按过线倒推，玩家早约半秒拿到一罐，晚约半秒用出。图中玩家一行按 30 fps 的库存图标估读。持有时间长约 1 秒，不能把这段差值直接算成节省的用时。</p>
    <p>${videoLink(1,92,'用掉最后一罐之前')} 玩家表速已约 282 km/h。此前用 65i1 做对照，保持原来的转向，只推迟开氮和双加速。48 次试跑中 37 次硬撞，11 次完赛都比原来慢。</p>
    <p>此前从同一坡前位置试跑，两跳都走灰色主路用了 1:30.224。第二跳才上左台阶，沿台阶走到头用了 1:30.352，中途下台阶用了 1:30.488。两跳都走左边最快 1:30.424。练习时，两跳都瞄准灰色主路。 <a class="rg-link" href="./api/experiment-file?file=${resultDir}/v59-heading-search.json" download>末坡与接喷对照 ↓</a></p>
    <p><button class="rg-link" data-part="49">定位次圈第一跳 →</button>　　 <button class="rg-link" data-part="52">定位末罐 →</button>　　 <a class="rg-link" href="./api/experiment-file?file=${resultDir}/v59-windows-final-nitro.json" download>对照数据 ↓</a>　　 <a class="rg-link" href="./api/experiment-file?file=${resultDir}/v59-windows-whoiszero-hud.json" download>库存估读 ↓</a></p>
  </details>
  <details class="rg-card rg-info"><summary>数据来源与读法　<span>980a1 · 原厂 1636 · 8 ms</span></summary>
    <p>本页逐段解读 980a1 的两圈连续实跑。各段未单独求出理论最优。原厂 stock（3955.56），速度档 7，0 m 起步，手动双加速，无空气墙。两次复跑终点差 0.000000 m，6 次充能轻擦，0 硬撞，0 复位。</p>
    <p>当前比赛计时 <b id="rg-tick"></b>。每隔 8 ms 更新一次车速和按键。轨迹姿态按 16 ms 记录，画面在两帧间插值。车速取水平分量，侧滑角带方向，漂移标记取自模拟器状态。轻点按键时，按下和松开可能发生在同一次更新里。</p>
    <p>油门 ↑　刹车 ↓　转向 ← →　漂移 Shift　氮气 Ctrl　EX 空格。全程实际触发 83 次小喷，消耗 31 罐，21 次进入双加速，4 次 EX。小喷按物理状态计数。蓝色对照框引用本地实验，操作原因中未做对照的部分是对当前跑法的解释。</p>
    <p>${[['json','复跑摘要'],['trajectory.json','完整按键'],['guide.json','逐步车态'],['replay.json','回放数据']].map(([ext,name])=>`<a class="rg-link" href="${file(ext)}" download>${name} ↓</a>`).join('　　 ')}</p>
  </details>`;
}

function sectionNote(p, samples) {
  const external = playerNote(p);
  const a = samples?.[p.start - 1], b = samples?.[p.end - 1];
  return `<div class="rg-note-head"><span>${lapName(p.lap)} · 第 ${num(p.index+1)} 段</span><button class="rg-link" data-part="${other(p).number}">看${lapName(1-p.lap)}同段 ⇄</button></div>
    <h2>${p.title}</h2><p class="rg-span">${range(p)}　·　${((p.end-p.start)*tickMs/1000).toFixed(3)} 秒</p>
    ${b ? `<div class="rg-transition"><span>速度 <b>${Math.round((a?.[2]??0)/10)} → ${Math.round(b[2]/10)}</b> km/h</span>
      <span>氮气 <b>${a?.[5]??0} → ${b[5]}</b> 罐</span></div>` : ''}
    <h3>怎么跑 <small>点一句看对应画面</small></h3>
    <ol class="rg-cues">${p.cues.map(([t, text]) =>
      `<li><button class="rg-jump" data-row="${t}" title="回看 ${clock(t + 1)}">${text}</button></li>`).join('')}</ol>
    <h3>为什么这样跑</h3><p>${p.why}</p>
    ${p.proof ? `<div class="rg-proof"><b>复跑对照</b>${p.proof}</div>` : ''}
    ${external ? `<div class="rg-external"><b>录像观察 · 待验证</b>${external[2]} ${videoLink(external[0],external[1],'看原片')}</div>` : ''}`;
}

function markers(p, events) {
  const frames = new Map([[p.start, []]]);
  const add = (t, name) => {
    if (t < p.start || t >= p.end) return;
    if (!frames.has(t)) frames.set(t, []);
    frames.get(t).push(name);
  };
  for (const [t, name] of labels) add(t, name);
  for (const [t, type, value] of events) {
    const extra = type === 'graze' ? ` −${value} km/h` : value > 1 ? ' ×' + value : '';
    add(t, eventNames[type] + extra);
  }
  return [...frames].sort(([a],[b]) => a - b).map(([t, names]) => [t, names.join(' · ') || '段首']);
}

function locationFor(hash) {
  const [, , id, t] = hash.split('-');
  const part = sections[Number(id)-1] ?? sections[0];
  return [part, t >= part.start && t < part.end ? Number(t) : part.start];
}

function drawTrace(chart, list, samples) {
  const start = list[0].start, length = list.at(-1).end - start;
  const points = [];
  for (let i = 0; i <= 600; i++) {
    const speed = samples[start + Math.round(i / 600 * (length - 1))][2] / 10;
    points.push(`${(i * 1000 / 600).toFixed(1)},${(74 - speed * 72 / 340).toFixed(1)}`);
  }
  chart.querySelector('svg').innerHTML = `<polygon points="0,75 ${points.join(' ')} 1000,75"/><polyline points="${points.join(' ')}"/>`;
}

async function read(ext) {
  const response = await fetch(file(ext));
  if (!response.ok) throw new Error(ext + ' ' + response.status);
  return response.json();
}

function init(root) {
  root.innerHTML = layout();
  const get = name => root.querySelector('#rg-' + name);
  const all = selector => [...root.querySelectorAll(selector)];
  const charts = all('.rg-chart'), buttons = all('.rg-chart button');
  const seek = get('seek'), play = get('play'), screen = root.querySelector('.rg-screen');
  let data, run, view, active, row, overhead = false, pending = false;
  let raf = 0, lastTime = 0, elapsed = 0, frameButtons = [], cueButtons = [];
  const absolute = t => clock(t + 1);

  function route(a, b, stride) {
    const points = [];
    for (let i = a; i < b; i += stride) {
      const [x,z] = data.samples[i];
      points.push(`${x/10} ${z/10}`);
    }
    return 'M' + points.join(' L');
  }

  function draw() {
    if (root.hidden || !active) return;
    const sample = data?.samples[row];
    if (sample) {
      get('pin').setAttribute('cx', sample[0] / 10);
      get('pin').setAttribute('cy', sample[1] / 10);
    }
    if (run && !overhead) view.paint({id: 'village_R01'}, run, (row + 1) * tickMs);
    const map = overhead || !view?.is3D();
    screen.classList.toggle('rg-map', map);
    get('overhead').hidden = !map;
    get('view').textContent = overhead ? '跟车视角' : '俯视路线';
    get('view').disabled = !view?.is3D();
  }

  function publish() {
    if (root.hidden) return;
    const target = '#race-guide-' + active.number + (row === active.start ? '' : '-' + row);
    if (location.hash !== target) history.replaceState(history.state, '', target);
  }

  function focusRival() {
    if (location.hash !== '#race-guide-rival' || root.hidden) return;
    get('rival').open = true;
    get('rival').scrollIntoView({block:'start'});
  }
  root.querySelector('[href="#race-guide-rival"]').addEventListener('click', focusRival);

  function pause(save = true) {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    play.textContent = '▶ 播放';
    if (save) publish();
  }

  function highlight(buttons, t) {
    const current = buttons.findLast(button => Number(button.dataset.row) <= t);
    for (const button of buttons) {
      if (button === current) {
        if (!button.hasAttribute('aria-current')) button.setAttribute('aria-current', 'step');
      } else if (button.hasAttribute('aria-current')) button.removeAttribute('aria-current');
    }
  }

  function show(t) {
    row = t;
    seek.value = t;
    seek.setAttribute('aria-valuetext', `比赛计时 ${absolute(t)}`);
    const lap = active.lap, start = laps[lap][0].start;
    charts[lap].querySelector('i').style.left = ((t+1-start)/(lapEnds[lap]-start)*100) + '%';
    get('tick').textContent = absolute(t);
    const sample = data?.samples[t];
    if (sample) {
      const [, , kmh, slip, , stock, mask, mode, flags] = sample;
      get('elapsed').textContent = ((t + 1 - active.start) * tickMs / 1000).toFixed(2) + ' 秒';
      get('clock').textContent = absolute(t);
      get('speed').textContent = (kmh / 10).toFixed(1);
      get('slip').textContent = (slip / 10).toFixed(1) + '°';
      get('stock').textContent = stock + ' 罐';
      get('edges').textContent = data.changes[t]?.map(key => keys[Math.abs(key)] + (key > 0 ? '按' : '松')).join(' › ') || '保持不变';
      get('held').textContent = Object.entries(keys).filter(([bit]) => bit & mask).map(([,k])=>k).join(' + ') || '全部松开';
      get('state').textContent = [flags & 2 ? '腾空' : '接地', flags & 1 && '漂移', flags & 8 && '充能',
        flags & 4 && 'EX', ({2:'小喷', 3:'氮气', 10:'双加速'})[mode]].filter(Boolean).join(' · ');
    }
    highlight(frameButtons, t);
    highlight(cueButtons, t);
    draw();
  }

  function select(p, t = p.start, save = true) {
    active = p;
    get('name').innerHTML = `<span>${num(p.number)}</span> ${p.title}`;
    get('picker').value = p.number;
    get('count').textContent = `${lapName(p.lap)} · ${num(p.index + 1)} / ${laps[p.lap].length}`;
    const list = get('list');
    if (list.dataset.lap !== String(p.lap)) {
      list.dataset.lap = p.lap;
      list.innerHTML = laps[p.lap].map(item => `<button data-part="${item.number}"><b>${num(item.number)}</b>
        <span>${item.title}<small>${range(item)}</small></span></button>`).join('');
    }
    for (const el of [...buttons, ...list.children]) {
      if (Number(el.dataset.part) === p.number) el.setAttribute('aria-current', 'step');
      else el.removeAttribute('aria-current');
    }
    const item = list.children[p.index];
    if (item.offsetTop < list.scrollTop || item.offsetTop + item.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = item.offsetTop - list.clientHeight / 3;
    for (const [i, chart] of charts.entries()) {
      chart.parentElement.classList.toggle('rg-chosen', i === p.lap);
      chart.querySelector('i').hidden = i !== p.lap;
    }
    get('in').textContent = clock(p.start);
    get('out').textContent = clock(p.end);
    seek.min = p.start;
    seek.max = p.end - 1;
    for (const el of all('[data-move]')) el.disabled = !sections[p.number - 1 + Number(el.dataset.move)];
    get('section').innerHTML = sectionNote(p, data?.samples);
    cueButtons = all('.rg-jump');
    if (data) {
      get('path').setAttribute('d', route(p.start, p.end, 2));
      const frames = markers(p, data.events);
      get('events').innerHTML = `<h3>关键帧 <small>点击定位 · 比赛计时</small></h3><div>${frames.map(([t,name]) =>
        `<button data-row="${t}"><span>${name}</span><small>${absolute(t)}</small></button>`).join('')}</div>`;
      frameButtons = all('#rg-events button');
    }
    show(t);
    if (save) publish();
  }

  function advance(now) {
    elapsed += (now - lastTime) * Number(get('rate').value);
    lastTime = now;
    const t = Math.floor(elapsed / tickMs);
    if (t >= active.end && (!get('all').checked || t >= lapEnds.at(-1))) {
      const last = get('all').checked ? sections.at(-1) : active;
      if (last !== active) select(last, last.end-1, false);
      else show(last.end - 1);
      pause();
      return;
    }
    if (t >= active.end) select(sections.find(p => t < p.end), t);
    else if (row !== t) show(t);
    raf = requestAnimationFrame(advance);
  }

  play.onclick = () => {
    if (raf) return pause();
    if (row === active.end - 1) show(active.start);
    elapsed = row * tickMs;
    lastTime = performance.now();
    play.textContent = 'Ⅱ 暂停';
    raf = requestAnimationFrame(advance);
  };
  seek.oninput = () => { pause(false); show(Number(seek.value)); publish(); };
  get('picker').onchange = e => { pause(false); select(sections[Number(e.target.value) - 1]); };
  get('view').onclick = () => { overhead = !overhead; draw(); };
  root.addEventListener('click', e => {
    const el = e.target.closest('[data-part],[data-move],[data-lap],[data-row],[data-step]');
    if (!el) return;
    pause(false);
    const d = el.dataset;
    if ('row' in d) {
      show(Number(d.row));
      publish();
      if (screen.getBoundingClientRect().top < 0) screen.closest('.rg-film').scrollIntoView({block:'start'});
    }
    else if ('step' in d) {
      const t = Math.min(lapEnds[1]-1, Math.max(0, row + Number(d.step)));
      if (t < active.start || t >= active.end) select(sections.find(p => t < p.end), t);
      else { show(t); publish(); }
    } else {
      const next = d.part ? sections[d.part-1] : d.move ? sections[active.number - 1 + Number(d.move)] : laps[d.lap][active.index];
      select(next);
      if (el.closest('#rg-rival')) get('section').closest('.rg-grid').scrollIntoView({block:'start'});
    }
  });
  new ResizeObserver(draw).observe(screen);
  document.addEventListener('visibilitychange', () => { if (document.hidden && raf) pause(); });

  async function load() {
    if (pending || (data && run)) return;
    pending = true;
    get('status').textContent = '正在读取本地回放…';
    try {
      if (!data) {
        const obs = await read('guide.json');
        if (obs.sourceSHA256 !== guideHash || obs.samples.length !== lapEnds[1] || obs.summary.finishMs !== lapEnds[1]*tickMs)
          throw new Error('980a1 逐步数据与注解不匹配');
        data = obs;
        charts.forEach((chart,n)=>drawTrace(chart, laps[n], data.samples));
        get('route').setAttribute('d', route(0, lapEnds[0], 8));
        get('current').hidden = false;
        select(active, row, false);
        focusRival();
      }
      const replay = await read('replay.json');
      if (replay.signature.vehicleId !== 1636 || replay.signature.trackId !== 'village_R01' ||
          replay.result.timeMs !== data.summary.finishMs || replay.signature.tickMs !== tickMs)
        throw new Error('980a1 回放与车态档案不匹配');
      if (!root.isConnected) return;
      view = createRaceView(get('canvas'), () => { get('status').textContent = '三维视图不可用 · 显示实跑轨迹'; draw(); },
        null, { redraw: draw, liveKeyMask: () => data.samples[row][6], fallbackPaint: () => {} });
      run = replay;
      draw();
      get('status').textContent = '实跑路线 · 正在加载三维场景';
      if (!root.hidden) await view.ready();
      draw();
      if (view.is3D()) get('status').textContent = '绿色为本段 · 白点为当前位置';
    } catch (e) {
      console.warn('分段跑法数据加载失败', e);
      get('status').textContent = data ? '三维回放未加载，显示实跑轨迹。' : '本地车态未加载，仍可查看分段注解。';
      const retry = document.createElement('button');
      retry.textContent = '重试';
      retry.onclick = load;
      get('status').append(retry);
    } finally { pending = false; }
  }
  get('current').hidden = true;
  return {
    open(hash) {
      pause(false);
      window.scrollTo(0, 0);
      const [part, t] = locationFor(hash === 'race-guide-rival' ? 'race-guide-51-11041' : hash);
      select(part, t, false);
      focusRival();
      load();
    },
    close() { pause(false); },
  };
}

let guide;
export function syncRaceGuide(root, hash) {
  if (!hash) return guide?.close();
  guide ??= init(root);
  guide.open(hash);
}
