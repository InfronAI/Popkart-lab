import { createRaceView } from '../../public/telemetry-scene.js';
import { time } from './presentation.js';
import { resultDir, tickMs } from './search-history.js';
import { guideHash, guideSource, lapEnds, laps, sections } from './race-sections.js';

const clock = row => time(row * tickMs, 3);
const num = n => String(n).padStart(2, '0');
const range = part => `${clock(part.start)} – ${clock(part.end)}`;
const eventNames = { gain: 'Replenish one nitro', nitro: 'Use nitro', short: 'Mini-boost', dual: 'Double boost', ex: 'EX',
  graze: 'Charge and light graze', drift: 'Drift initiation', grip: 'Drift end', jump: 'Takeoff', land: 'Landing' };
const keys = { 1: '↑', 2: '↓', 4: '←', 8: '→', 16: 'Shift', 32: 'Ctrl', 64: 'Space' };
const file = ext => './api/experiment-file?' + new URLSearchParams({file: `${resultDir}/${guideSource}.${ext}`});
const video = (p, t) => `https://www.bilibili.com/video/BV1cQCQzrEGd/?p=${p}&t=${t}`;
const videoLink = (p, t, text) => `<a class="rg-link" href="${video(p,t)}" target="_blank" rel="noopener noreferrer">${text} ↗</a>`;
const lapName = n => n ? 'Second lap' : 'First lap';
const other = part => laps[1 - part.lap][part.index];
const labels = new Map([[0, 'Start'], [lapEnds[0] - 1, 'First lap finish line'], [lapEnds[0], 'Next lap start'], [lapEnds[1] - 1, 'Finish line']]);

function playerNote(part) {
  const lap = part.lap, i = part.index;
  if (!lap && i < 2) return [2, 5, 'P2 left car leads right car by 23 ms at 2.000 seconds into the race, 87 ms at 4.000 seconds. Note the lateral movement and correction positions of both cars at the start.'];
  if (!lap && i === 4) return [2, 11, 'P2 left car leads right car by 169 ms at 8.992 seconds into the race. P1 screen has two nitros around 7.5 seconds into the race, this page reaches two nitros at 9.112 seconds.'];
  if (!lap && i === 5) return [1, 13, 'P1 drops from two nitros to one around 14.17 seconds in the player, then back to two at 16.03 seconds. Locally using two nitros at the same point here allows comparison of uphill speed with separate nitro usage.'];
  if (i === 22 || i === 23) return [1, lap ? 88 : 44, lap
    ? 'P1 follows the pink steps at 1:29.8, returning to the main road by 1:31.3. Verify the first jump angle, descent angle, and corner boost together.'
    : 'P1 drives along the left sidewalk at 0:45.3, returning to the main road at 0:46.8. First lap still needs comparison of finish line stock and next corner time.'];
  if (lap && i === 24) return [2, 90, 'P2’s left car leads by 238 ms at 1:30, shrinks to 137 ms at 1:33, and expands to 304 ms at finish. Direction after descent and finish speed should be tracked.'];
  if (lap && i === 25) return [1, 92, 'Player has one nitro about one second from the finish line at approx. 282 km/h, used about 0.2 seconds later. This page’s demonstration is at approx. 267 km/h about one second from the finish line, with the last nitro already used. Align them roughly by remaining time.'];
  return null;
}

// P1 is aligned approximately by its on-screen finish, not by our input clock.
function stockChart() {
  const rows = [
    ['Player’s screen', 91633, 93133, 94000],
    ['This page’s demonstration', (11041 + 1) * tickMs, (11104 + 1) * tickMs, lapEnds[1] * tickMs],
  ];
  return `<figure class="rg-stock-chart">
    <figcaption>3 seconds before finish line · Time with last nitro in hand</figcaption>
    ${rows.map(([label,start,end,finish]) => `<div><span>${label}</span>
      <div><i style="left:${(3000 + start - finish) / 30}%;width:${(end - start) / 30}%"></i></div>
      <b>${((end-start)/1000).toFixed(2)} s</b></div>`).join('')}
    <div><span></span><div><small>-3 seconds</small><small>-2 sec</small><small>-1 sec</small><small>Lap Complete</small></div></div>
  </figure>`;
}

function layout() {
  return `<header class="rg-head">
    <div><h1 id="race-guide-title">Race Guide</h1>
    <p>Village Highway · Light Knight Xun  <a class="rg-link" href="#race-guide-rival">Player Compare ↓</a>  <a class="rg-link" href="#search-map">Search Tech Tree ↗</a></p></div>
    <div class="rg-best"><div>Demo Time<b>${clock(lapEnds.at(-1))}</b></div><div>Split<b>${sections.length}</b></div><div>Practice Hint<b>${sections.reduce((count, part) => count + part.cues.length, 0)} <small>Records</small></b></div></div>
  </header>
  <div class="rg-trace">${laps.map((lap,n) => `<section>
    <div><button data-lap="${n}" title="Switch to${lapName(n)}same section of">${lapName(n)} <b>${clock(lapEnds[n]-lap[0].start)}</b></button><small>Speed 0–340 km/h · ${lap.length} Segment</small></div>
    <div class="rg-chart" aria-label="${lapName(n)}speed trend, select section">
      <svg aria-hidden="true" viewBox="0 0 1000 75" preserveAspectRatio="none"></svg>
      ${lap.map(p => `<button data-part="${p.number}" style="flex:${p.end-p.start}" title="${p.title} · ${range(p)}" aria-label="${lapName(n)} ${p.title}"></button>`).join('')}
      <i hidden></i>
    </div></section>`).join('')}
  </div>
  <div class="rg-grid">
    <aside class="rg-directory rg-card">
      <div class="rg-aside-head"><strong>Section List</strong><small id="rg-count"></small></div>
      <div id="rg-list"></div>
    </aside>
    <div class="rg-center">
      <section class="rg-card rg-film">
        <div class="rg-heading"><button data-move="-1" aria-label="Previous Section">‹</button>
          <h2 id="rg-name"></h2><select id="rg-picker" aria-label="SELECT SECTION">${laps.map((list,n)=>`<optgroup label="${lapName(n)}">${list.map(p=>`<option value="${p.number}">${num(p.number)}  ${p.title}</option>`).join('')}</optgroup>`).join('')}</select>
          <button data-move="1" aria-label="Next Section">›</button><button id="rg-view">Top-down Route</button></div>
        <div class="rg-screen">
          <canvas id="rg-canvas" aria-label="Current Track Replay"></canvas>
          <div id="rg-overhead"><svg viewBox="50 -1340 880 1240" role="img" aria-label="Full Lap Route and Current Section">
            <path id="rg-route"/><path id="rg-path"/><circle id="rg-pin" r="20"/></svg>
            <span id="rg-status" role="status">Loading local replay…</span></div>
        </div>
        <div class="rg-controls">
          <div class="rg-scrub"><span id="rg-in"></span><input type="range" id="rg-seek" aria-label="Section Step Positioning" step="1"><span id="rg-out"></span></div>
          <div class="rg-buttons"><button id="rg-play">▶ Play</button><button data-step="-1" aria-label="Rewind 8 ms">−8 ms</button>
            <button data-step="1" aria-label="Forward 8 ms">+8 ms</button>
            <select id="rg-rate" aria-label="Playback Speed"><option value=".25">0.25×</option><option value=".5" selected>0.5×</option><option value="1">1×</option></select>
            <label><input type="checkbox" id="rg-all"> Continuous Play</label></div>
        </div>
      </section>
      <section id="rg-current" class="rg-card">
        <div class="rg-readouts"><div>Section Run<b id="rg-elapsed"></b></div><div>Race Timer<b id="rg-clock"></b></div><div>Speed km/h<b id="rg-speed"></b></div><div>Slide Angle<b id="rg-slip"></b></div><div>Nitro<b id="rg-stock"></b></div></div>
        <div class="rg-row"><small>Key Sequence</small><span id="rg-edges"></span></div>
        <div class="rg-row"><small>Held Key</small><span id="rg-held"></span><strong id="rg-state"></strong></div>
      </section>
    </div>
    <article class="rg-card rg-notes">
      <div id="rg-section"></div>
      <div id="rg-events"></div>
    </article>
  </div>
  <details class="rg-card rg-info" id="rg-rival"><summary>Player Compare  <span>Shadow Xun · Two Laps Left Sidewalk</span></summary>
    <p>whoiszero_’s ${videoLink(1,98,'P1 Finish')} Display 1:29.96.${videoLink(2,96,'P2 Official Time')} Left Car 45.584 + 44.400 = 1:29.984, Right Car 45.808 + 44.480 = 1:30.288. Left Car used 48 and 160 ms less per lap than this page. Car model, replay, and timing conditions were not unified, so the difference cannot be directly calculated as transferable gain.</p>
    <p>${videoLink(2,5,'Start to First Turn')} Left Car led Right Car by 169 ms at 8.992 seconds into the race.${videoLink(1,44,'First Lap Two Jumps')} and ${videoLink(1,88,'Second Lap Two Jumps')} can be seen on the left line.${videoLink(2,90,'End Section Compare')} Lead margin first shrinks then expands. Replays can only determine visible lines, not confirm four-wheel touchdown moments or recreate same-frame inputs.</p>
    ${stockChart()}
    <p>${videoLink(1,91,'P1 After Next Stage')} Video shows one nitro at 91.633 sec, depleted at 93.133 sec, crossing the line around 94 sec. Counting back from crossing the line, player got one nitro about half a second earlier and used it about half a second later. Player line in the graph is estimated from stock icons at 30 fps. Holding time is about 1 sec, this difference cannot be directly calculated as saved time.</p>
    <p>${videoLink(1,92,'Before Using Last Nitro')} Player speed was already about 282 km/h. Previously, using 65i1 for comparison, maintaining original steering, only delaying nitro and double boost. Out of 48 test runs, 37 hard crashed, 11 finished slower than before.</p>
    <p>Previously tested from the same slope front position, both jumps on the gray main road took 1:30.224. Second jump onto the left steps, following the steps to the end took 1:30.352, descending the steps mid-way took 1:30.488. Fastest on the left for both jumps was 1:30.424. During practice, aim for the gray main road for both jumps. <a class="rg-link" href="./api/experiment-file?file=${resultDir}/v59-heading-search.json" download>End Slope and Boost Compare ↓</a></p>
    <p><button class="rg-link" data-part="49">Position Second Lap First Jump →</button>     <button class="rg-link" data-part="52">Position Last Nitro →</button>     <a class="rg-link" href="./api/experiment-file?file=${resultDir}/v59-windows-final-nitro.json" download>Compare Data ↓</a>     <a class="rg-link" href="./api/experiment-file?file=${resultDir}/v59-windows-whoiszero-hud.json" download>Stock Estimate ↓</a></p>
  </details>
  <details class="rg-card rg-info"><summary>Data Source and Reading  <span>980a1 · stock 1636 · 8 ms</span></summary>
    <p>This page interprets 980a1’s two consecutive real laps section by section. Theoretical optimum was not calculated for each section. stock (3955.56), speed tier 7, 0 m start, manual double boost, no air wall. Two replays ended with 0.000000 m difference, 6 charges with light contact, 0 hard crashes, 0 resets.</p>
    <p>Current Race Timer <b id="rg-tick"></b>Speed and keys update every 8 ms. Trajectory pose recorded at 16 ms, frames interpolated. Speed is horizontal component, slide angle includes direction, drift marker from simulator state. For light taps, press and release may occur in the same update.</p>
    <p>Throttle ↑ Brake ↓ Steer ← → Drift Shift Nitro Ctrl EX Space. Total 83 mini-boosts triggered, 31 nitro cans consumed, 21 dual-boosts entered, 4 EX. Mini-boosts counted by physical state. Blue reference box cites local experiment; parts not referenced in operational reasons explain current run.</p>
    <p>${[['json','Replay Summary'],['trajectory.json','Full Keybinds'],['guide.json','Step-by-step Car State'],['replay.json','Replay Data']].map(([ext,name])=>`<a class="rg-link" href="${file(ext)}" download>${name} ↓</a>`).join('     ')}</p>
  </details>`;
}

function sectionNote(p, samples) {
  const external = playerNote(p);
  const a = samples?.[p.start - 1], b = samples?.[p.end - 1];
  return `<div class="rg-note-head"><span>${lapName(p.lap)} · Round ${num(p.index+1)} Segment</span><button class="rg-link" data-part="${other(p).number}">View${lapName(1-p.lap)}Same Segment ⇄</button></div>
    <h2>${p.title}</h2><p class="rg-span">${range(p)}  ·  ${((p.end-p.start)*tickMs/1000).toFixed(3)} s</p>
    ${b ? `<div class="rg-transition"><span>Speed <b>${Math.round((a?.[2]??0)/10)} → ${Math.round(b[2]/10)}</b> km/h</span>
      <span>Nitro <b>${a?.[5]??0} → ${b[5]}</b> Tank</span></div>` : ''}
    <h3>How to Run <small>Click to View Corresponding Footage</small></h3>
    <ol class="rg-cues">${p.cues.map(([t, text]) =>
      `<li><button class="rg-jump" data-row="${t}" title="first arrival at the same progress mark ${clock(t + 1)}">${text}</button></li>`).join('')}</ol>
    <h3>Why Run This Way</h3><p>${p.why}</p>
    ${p.proof ? `<div class="rg-proof"><b>Replay Comparison</b>${p.proof}</div>` : ''}
    ${external ? `<div class="rg-external"><b>Recording Observation · Pending Verification</b>${external[2]} ${videoLink(external[0],external[1],'View Original Footage')}</div>` : ''}`;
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
  return [...frames].sort(([a],[b]) => a - b).map(([t, names]) => [t, names.join(' · ') || 'Segment Start']);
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
    get('view').textContent = overhead ? 'Chase Camera' : 'Top-down Route';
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
    play.textContent = '▶ Play';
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
    seek.setAttribute('aria-valuetext', `Race Timer ${absolute(t)}`);
    const lap = active.lap, start = laps[lap][0].start;
    charts[lap].querySelector('i').style.left = ((t+1-start)/(lapEnds[lap]-start)*100) + '%';
    get('tick').textContent = absolute(t);
    const sample = data?.samples[t];
    if (sample) {
      const [, , kmh, slip, , stock, mask, mode, flags] = sample;
      get('elapsed').textContent = ((t + 1 - active.start) * tickMs / 1000).toFixed(2) + ' s';
      get('clock').textContent = absolute(t);
      get('speed').textContent = (kmh / 10).toFixed(1);
      get('slip').textContent = (slip / 10).toFixed(1) + '°';
      get('stock').textContent = stock + ' Tank';
      get('edges').textContent = data.changes[t]?.map(key => keys[Math.abs(key)] + (key > 0 ? 'Press' : 'Release')).join(' › ') || 'Maintain';
      get('held').textContent = Object.entries(keys).filter(([bit]) => bit & mask).map(([,k])=>k).join(' + ') || 'Release all';
      get('state').textContent = [flags & 2 ? 'Airborne' : 'Grounded', flags & 1 && 'Drift', flags & 8 && 'Charging',
        flags & 4 && 'EX', ({2:'Mini-boost', 3:'Nitro', 10:'Double boost'})[mode]].filter(Boolean).join(' · ');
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
      get('events').innerHTML = `<h3>Keyframe <small>Click to Locate · Race Timer</small></h3><div>${frames.map(([t,name]) =>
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
    play.textContent = 'II Pause';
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
    get('status').textContent = 'Loading local replay…';
    try {
      if (!data) {
        const obs = await read('guide.json');
        if (obs.sourceSHA256 !== guideHash || obs.samples.length !== lapEnds[1] || obs.summary.finishMs !== lapEnds[1]*tickMs)
          throw new Error('980a1 Step-by-step data mismatch with annotations');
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
        throw new Error('980a1 Replay mismatch with car state archive');
      if (!root.isConnected) return;
      view = createRaceView(get('canvas'), () => { get('status').textContent = '3D View Unavailable · Displaying Actual Run Trajectory'; draw(); },
        null, { redraw: draw, liveKeyMask: () => data.samples[row][6], fallbackPaint: () => {} });
      run = replay;
      draw();
      get('status').textContent = 'Actual Run Route · Loading 3D Scene';
      if (!root.hidden) await view.ready();
      draw();
      if (view.is3D()) get('status').textContent = 'Green is this segment · White dot is current position';
    } catch (e) {
      console.warn('Segmented Run Data Load Failed', e);
      get('status').textContent = data ? '3D Replay not loaded, displaying actual run trajectory.' : 'Local car state not loaded, segment annotations still viewable.';
      const retry = document.createElement('button');
      retry.textContent = 'Retry';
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
