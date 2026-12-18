import { actionIndexAt, actionKeys, adjacentFrameTime, atTime, KEY_LABELS, pairedClock } from './controls.js';
import { networkProbabilities, rewardDimensions, rewardText } from './decision-panel.js';
import { referenceAt } from './reference-map.js';
import { createRaceView } from './telemetry-scene.js';

const $ = id => document.getElementById(id);
const query = new URLSearchParams(location.search);
const task = query.get('task'), steps = query.get('steps');
const base = './api/tasks/' + encodeURIComponent(task) + '/';
const cueComparison = query.get('compare') === 'cue-window';
const exitComparison = query.get('compare') === 'brake-exit';
const isolated = exitComparison && query.get('brake')==='once';
const names = exitComparison ? ['原模型',isolated?'仅本次短刹':'固定短刹'] : cueComparison ? ['保留提示组', '局部关闭组'] : ['路线组', '同向组'];
const anchor = cueComparison ? '#cue-window' : '#sectors';
const seconds = ms => (ms / 1000).toFixed(3) + ' 秒';

async function read(endpoint) {
  const res = await fetch(base + endpoint);
  if (!res.ok) throw new Error('回放数据读取失败（HTTP ' + res.status + '）');
  return res.json();
}

function policyReadout(pane, run) {
  if (!exitComparison || !run.decisions?.length) return () => {};
  const section=pane.querySelector('.paired-policy'), detail=section.querySelector('details');
  const summary=section.querySelector('[data-field="choice-summary"]'), step=section.querySelector('[data-field="decision-step"]');
  const actions=section.querySelector('.action-rows'), rewards=section.querySelector('.reward-rows');
  const chance=p=>Number.isFinite(p)?(p*100).toFixed(2)+'%':'—';
  const guidance=run.policyGuidance ?? run.run?.config?.guidance;
  let current, displayed;
  section.hidden=false;
  function expand() {
    if (!detail.open || !current || current===displayed) return;
    const d=current, raw=networkProbabilities(d,guidance);
    const order=d.probabilities.map((_,i)=>i).sort((a,b)=>d.probabilities[b]-d.probabilities[a]);
    step.textContent='模型在 '+seconds(d.timeMs)+' 建议「'+run.actions[d.action]+'」，实际执行「'+
      run.actions[d.appliedAction ?? d.action]+'」。本步奖励在 '+seconds(d.endMs)+' 结算。';
    actions.replaceChildren(); rewards.replaceChildren();
    for (const i of order) {
      const row=actions.insertRow();
      const actual=i===(d.appliedAction ?? d.action);
      for (const v of [run.actions[i],chance(raw?.[i]),chance(d.probabilities[i]),actual?'✓':'']) row.insertCell().textContent=v;
    }
    for (const [key,label] of rewardDimensions) {
      const row=rewards.insertRow();
      row.insertCell().textContent=label; row.insertCell().textContent=rewardText(d.rewardParts,key);
    }
    displayed=d;
  }
  detail.addEventListener('toggle',expand);
  return time=>{
    const index=atTime(run.decisions,Math.max(0,time-1),'timeMs');
    const decision=run.decisions[index];
    if (decision===current) return;
    current=decision;
    if (!current) return;
    summary.textContent='建议动作概率 '+chance(current.probabilities[current.action])+' · 价值估计 '+
      current.value.toFixed(3)+' · 本步奖励 '+current.reward.toFixed(3);
    expand();
  };
}

function makePane(name, entry, run) {
  if (entry.impacts) run.countedImpacts = entry.impacts;
  const pane = $('pane').content.firstElementChild.cloneNode(true);
  pane.querySelector('h2').textContent = name;
  const canvas = pane.querySelector('canvas');
  canvas.setAttribute('aria-label', name + '驾驶回放');
  $('panes').append(pane);
  const view = createRaceView(canvas, message => {
    const status = pane.querySelector('.render-status');
    status.hidden = false;
    status.textContent = message;
  });
  const track = { id: run.signature.trackId, route: run.route };
  const fields = Object.fromEntries(Array.from(pane.querySelectorAll('[data-field]'), el => [el.dataset.field, el]));
  const decision = pane.querySelector('.decision-link'), nextUse = pane.querySelector('.next-use');
  const uses = (run.controls.commands ?? []).filter(c => c.kind === 'use-item-or-booster' && c.stockAfter < c.stockBefore);
  const detail = time => './telemetry.html?' + new URLSearchParams({ task, study: entry.hash, at: time, panel: 'policy' }) + anchor;
  const overrides = new Map(run.brakeOverrides || []);
  const showPolicy=policyReadout(pane,run);
  pane.querySelector('.proposed').hidden = !exitComparison;
  pane.querySelector('.paired-links').hidden = exitComparison;
  decision.setAttribute('aria-label', name + '，查看此帧决策');
  return time => {
    const car = view.paint(track, run, time);
    fields.time.textContent = seconds(time);
    showPolicy(time);
    fields.speed.textContent = car ? Math.round(car.speed) + ' km/h' : '—';
    fields.nitro.textContent = (car?.nitroStock == null ? '—' : car.nitroStock + ' 罐') + ' · ' +
      (car?.nitroCharge == null ? '—' : car.nitroCharge + '%');
    const match = referenceAt(run, time);
    fields.line.textContent = match?.inRange ? match.deviation.toFixed(2) + ' 米' : match ? '示范已结束' : '—';
    const index = actionIndexAt(run.controls.samples, exitComparison ? Math.max(0,time-1) : time);
    const action = index >= 0 && run.controls.definitions[run.controls.samples[index][2]];
    fields.keys.textContent = action ? actionKeys(action).map(key => KEY_LABELS[key]).join(' + ') || '松开' :
      time === run.result.timeMs ? '已完赛' : '—';
    if (exitComparison && index>=0) {
      const step = run.controls.samples[index];
      fields.proposed.textContent = run.actions[overrides.get(step[0]) ?? step[2]];
    }
    decision.href = detail(time);
    const next = uses[atTime(uses, time, 'timeMs') + 1];
    nextUse.hidden = !next;
    if (next) {
      nextUse.textContent = '回看下次放氮 · ' + seconds(next.timeMs);
      nextUse.href = detail(next.timeMs);
    }
    return car;
  };
}

function intervalTable(entries, sectorIndex, perLap, perSector, seek, showImpacts) {
  const [base, other] = entries.map(e => e.splits[sectorIndex].intervals);
  $('intervals').hidden = !base?.length || base.length !== other?.length;
  if ($('intervals').hidden) return;
  const body = $('interval-rows');
  body.replaceChildren();
  const lap = Math.floor(sectorIndex * perSector / perLap);
  const percent = tick => Number(((tick / perLap - lap) * 100).toFixed(1));
  const endTick = (sectorIndex + 1) * perSector;
  $('interval-title').textContent = '第 ' + (lap + 1) + ' 圈 ' + percent(base[0].tick) + '–' + percent(endTick) + '% 操作对照';
  let largest = 0, slowest = '';
  base.forEach((route, i) => {
    const aligned = other[i], row = body.insertRow();
    const span = percent(route.tick) + '–' + percent(base[i + 1]?.tick ?? endTick) + '%';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = span;
    button.setAttribute('aria-label', '回看第 ' + (lap + 1) + ' 圈 ' + span + ' 起点');
    button.onclick = () => {
      seek(route.tick);
      $('progress').focus({ preventScroll: true });
      $('player').scrollIntoView({ block: 'start' });
    };
    row.insertCell().append(button);
    const ms = route.end - route.start, otherMs = aligned.end - aligned.start, loss = otherMs - ms;
    if (loss > largest) { largest = loss; slowest = span; }
    const sec = ms => (ms / 1000).toFixed(3);
    const pair = (key, format) => format(route[key]) + ' / ' + format(aligned[key]);
    for (const value of [(loss > 0 ? '+' : '') + sec(loss), sec(ms), sec(otherMs), pair('brakeMs', sec),
      pair('driftMs', sec)]) row.insertCell().textContent = value;
    const collisions = row.insertCell();
    [route, aligned].forEach((interval, lane) => {
      if (lane) collisions.append(' / ');
      if (interval.collisions && showImpacts && entries[lane].impacts) {
        const review = document.createElement('button');
        review.type = 'button';
        review.textContent = interval.collisions;
        review.setAttribute('aria-label', names[lane] + ' ' + span + '，回看碰撞');
        review.onclick = () => showImpacts(lane, interval);
        collisions.append(review);
      } else collisions.append(String(interval.collisions));
    });
    for (const value of [pair('activations', String),
      aligned.cues == null ? '—' : aligned.adopted + ' / ' + aligned.cues]) row.insertCell().textContent = value;
  });
  $('interval-summary').textContent = (largest ? names[1] + '在 ' + slowest + ' 失时最多，慢 ' + seconds(largest) +
    '。' : names[1] + '在各小段用时均持平或更快。') + '刹车、漂移键、碰撞和放氮按' + names.join(' / ') + '排列。';
}

function impactTable(entries, runs, sectorIndex, tick, perLap, seek) {
  const picker = $('impact-picker'), section = $('impacts');
  const events = entries.flatMap((entry, lane) => {
    const split = entry.splits[sectorIndex];
    return (entry.impacts ?? []).filter(e => split.start < e.timeMs && e.timeMs <= split.end)
      .map(event => ({ ...event, lane }));
  }).sort((a, b) => a.tick - b.tick || a.lane - b.lane || a.timeMs - b.timeMs);
  section.hidden = !events.length;
  if (section.hidden) return;
  picker.replaceChildren();
  let nearest = 0;
  events.forEach((event, i) => {
    const lap = Math.floor(Math.min(event.tick, entries[0].arrivalTimes.length - 2) / perLap);
    const position = ((event.tick - lap * perLap) * 100 / perLap).toFixed(1);
    picker.add(new Option(names[event.lane] + ' · 第 ' + (lap + 1) + ' 圈约 ' + position + '% · ' + seconds(event.timeMs), i));
    if (Math.abs(event.tick - tick) < Math.abs(events[nearest].tick - tick)) nearest = i;
  });
  picker.selectedIndex = nearest;
  picker.onchange = () => {
    const { lane, timeMs, count, tick } = events[picker.selectedIndex];
    const run = runs[lane], body = $('impact-rows');
    body.replaceChildren();
    $('impact-summary').textContent = names[lane] + '在 ' + seconds(timeMs) + ' 这一物理帧新增 ' + count +
      ' 次碰撞。点击比赛用时可打开该帧回放。';
    const d = run.decisions?.[atTime(run.decisions, timeMs - 1, 'timeMs')];
    if (d?.endMs >= timeMs && Number.isFinite(d.rewardParts?.collision)) {
      const link = document.createElement('a');
      link.href = './telemetry.html?' + new URLSearchParams({ task, study: entries[lane].hash, at: d.timeMs, panel: 'rewards' }) + anchor;
      link.textContent = '查看本次决策的碰撞奖励（' + d.rewardParts.collision + '）';
      $('impact-summary').append(' ', link, '。');
    }
    const samples = run.controls.samples, active = actionIndexAt(samples, timeMs - 1);
    if (active >= 0) {
      let first = active;
      while (first > 0 && samples[first - 1][2] === samples[active][2] && samples[first - 1][1] === samples[first][0]) first--;
      const action = run.controls.definitions[samples[active][2]], start = samples[first][0];
      const before = referenceAt(run, start);
      $('impact-summary').append(' 碰撞帧的“' + (actionKeys(action).map(k => KEY_LABELS[k]).join(' + ') || '松开') +
        '”已连续执行 ' + seconds(timeMs - start) + (before?.sampleTime === start ? '，开始时水平车速 ' +
          before.actualSpeed.toFixed(1) + ' km/h。' : '。'));
    }
    const nextStock = run.nitroInventory?.find((sample, i, all) => sample[0] >= timeMs && i > 0 && sample[1] > all[i-1][1]);
    if (nextStock) {
      const link = document.createElement('a');
      link.href = './telemetry.html?' + new URLSearchParams({ task, study: entries[lane].hash, at: nextStock[0], panel: 'policy' }) + anchor;
      link.textContent = '回看下一笔氮气入库 · ' + seconds(nextStock[0]);
      $('impact-summary').append(' ', link, '。');
    }
    const otherLane = 1 - lane, other = runs[otherLane], otherTime = entries[otherLane].arrivalTimes[tick];
    const match = referenceAt(other, otherTime);
    const stock = other.nitroInventory?.[atTime(other.nitroInventory, otherTime)];
    if (match?.sampleTime === otherTime && stock) {
      const link = document.createElement('a');
      link.href = './telemetry.html?' + new URLSearchParams({ task, study: entries[otherLane].hash, at: otherTime, panel: 'policy' }) + anchor;
      link.textContent = '回看' + names[otherLane] + '首次到达同一进度刻度的画面';
      $('impact-summary').append(' ' + names[otherLane] + '此处水平车速 ' + match.actualSpeed.toFixed(1) +
        ' km/h，库存 ' + stock[1] + ' 罐，集气 ' + stock[2] + '%。', link);
    }
    for (const offset of [-1024, -512, -256, -64, -16, 0, 16, 64, 256, 512]) {
      const at = timeMs + offset;
      if (at <= 0 || at > run.result.timeMs) continue;
      const sample = referenceAt(run, at);
      const inventory = run.nitroInventory?.[atTime(run.nitroInventory, at)];
      // The recorded pose ends the physics tick. Use the action that drove it,
      // including when a new decision starts at precisely the displayed time.
      const actionIndex = actionIndexAt(run.controls.samples, at - 1);
      const action = actionIndex >= 0 && run.controls.definitions[run.controls.samples[actionIndex][2]];
      const row = body.insertRow();
      row.insertCell().textContent = offset === 0 ? '碰撞帧' : String(offset > 0 ? '+' + offset : offset);
      if (offset === 0) row.className = 'impact-frame';
      const link = document.createElement('a');
      link.href = './telemetry.html?' + new URLSearchParams({ task, study: entries[lane].hash, at, panel: 'policy' }) + anchor;
      link.textContent = (at / 1000).toFixed(3);
      row.insertCell().append(link);
      for (const v of [sample?.sampleTime === at ? sample.actualSpeed.toFixed(1) : '—',
        action ? actionKeys(action).map(k => KEY_LABELS[k]).join(' + ') || '松开' : '—',
        inventory ? inventory[1] + ' 罐' : '—', inventory ? inventory[2] + '%' : '—']) row.insertCell().textContent = v;
    }
  };
  picker.onchange();
  $('impact-seek').onclick = () => {
    seek(events[picker.selectedIndex].tick);
    $('progress').focus({preventScroll: true});
    $('player').scrollIntoView({block: 'start'});
  };
  return (lane, interval) => {
    const index = events.findIndex(e => e.lane === lane && interval.start < e.timeMs && e.timeMs <= interval.end);
    if (index < 0) return;
    picker.selectedIndex = index;
    picker.onchange();
    picker.focus({preventScroll: true});
    section.scrollIntoView({block: 'start'});
  };
}

function drawPaths(runs, entries, tick, reach, clocks) {
  const canvas = $('paths'), figure = canvas.parentElement;
  figure.hidden = runs.some(run => !run.poses?.length);
  if (figure.hidden) return;
  const lines = runs.map((run, i) => {
    const times = entries[i].arrivalTimes, poses = run.poses;
    const poseIndex = t => Math.max(0, atTime(poses, times[t]));
    const from = poseIndex(Math.max(0, tick - reach));
    const to = poseIndex(Math.min(times.length - 1, tick + reach));
    return { path: poses.slice(from, to + 1), now: poses[Math.max(0, atTime(poses, clocks[i]))] };
  });
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  for (const {path} of lines) for (const [, x, z] of path) {
    left = Math.min(left, x); right = Math.max(right, x);
    top = Math.min(top, z); bottom = Math.max(bottom, z);
  }
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (!width || !height) return;
  const dpr = devicePixelRatio || 1;
  if (canvas.width !== Math.round(width * dpr)) canvas.width = Math.round(width * dpr);
  if (canvas.height !== Math.round(height * dpr)) canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const scale = Math.min((width - 30) / Math.max(1, right - left), (height - 30) / Math.max(1, bottom - top));
  const xAt = x => width / 2 + (x - (right + left) / 2) * scale;
  const yAt = z => height / 2 - (z - (bottom + top) / 2) * scale;
  const colors = ['#b8e88c', '#8bcdf4'];
  lines.forEach(({path}, i) => {
    ctx.strokeStyle = colors[i]; ctx.lineWidth = i ? 2 : 4;
    ctx.setLineDash(i ? [5, 3] : []);
    ctx.beginPath();
    path.forEach((p, j) => { if (j) ctx.lineTo(xAt(p[1]), yAt(p[2])); else ctx.moveTo(xAt(p[1]), yAt(p[2])); });
    ctx.stroke();
  });
  ctx.setLineDash([]);
  lines.forEach(({now}, i) => {
    ctx.fillStyle = colors[i];
    const x = xAt(now[1]), y = yAt(now[2]);
    if (i) ctx.fillRect(x - 3, y - 3, 6, 6);
    else { ctx.beginPath(); ctx.arc(x, y, 6, 0, Math.PI * 2); ctx.fill(); }
  });
  const [a, b] = lines.map(l => l.now);
  $('separation').textContent = '两车当前画面的平面间距 ' + Math.hypot(a[1] - b[1], a[2] - b[2]).toFixed(2) + ' 米';
}

async function loadDriftStudy() {
  if (!task || !steps) throw new Error('请从实验报告的分段表打开对照回放。');
  $('back').href = './drift-study.html?' + new URLSearchParams({ task, steps }) + anchor;
  const report = await read('driftstudy');
  const checkpoint = report.checkpoints.find(c => String(c.steps) === steps);
  const sectors = checkpoint?.sectors;
  const entries = cueComparison ? [sectors?.aligned, checkpoint?.cueWindow?.offSplits] : [sectors?.route, sectors?.aligned];
  if (report.taskId !== task || entries.some(e => !e?.arrivalTimes))
    throw new Error('此训练步数没有按赛道位置对齐的回放。');
  const total = entries[0].arrivalTimes.length - 1, count = entries[0].splits.length;
  const perSector = total / count, perLap = perSector * sectors.perLap;
  const runs = await Promise.all(entries.map(e => read('studyreplay?trace=' + encodeURIComponent(e.hash))));
  if (!Number.isInteger(perSector) || perSector < 1 || runs[0].signature.trackId !== runs[1].signature.trackId ||
      entries.some(({arrivalTimes: times, splits}, i) => times.length !== total + 1 || times[0] !== 0 ||
        times.at(-1) !== runs[i].result.timeMs || splits.length !== count ||
        times.some((v, j) => !Number.isSafeInteger(v) || (j && v < times[j-1])) ||
        splits.some((s, j) => s.start !== times[j * perSector] || s.end !== times[(j + 1) * perSector])))
    throw new Error('回放时刻与分段记录不一致。');
  return { entries, runs, perLap, perSector, count, checkpoint, sectors };
}

async function loadExit() {
  if (!task) throw Error('请从碰撞对照页选择起点和圈次。');
  const report = await read('exceedcollisions');
  const matchingStart = r=>String(r.offset)===query.get('start');
  const example = report.braking?.lapValidation?.examples?.find(matchingStart);
  const race = example ?? report.braking?.races.find(matchingStart);
  const w = race?.exits?.find(w=>String(w.index)===query.get('point') && String(w.lap)===query.get('lap'));
  if (!w) throw Error('该起点与圈次没有已保存的出弯回放。');
  if (isolated && !w.isolated) throw Error('本次通过没有独立短刹对照。');
  const point = report.braking.points[w.index], lanes = [w.original,isolated?w.isolated:w.adjusted];
  if (w.isolated) {
    const switcher = $('exit-switch'), url = new URL(location.href);
    if (isolated) url.searchParams.delete('brake'); else url.searchParams.set('brake','once');
    url.searchParams.delete('ms');
    switcher.href=url; switcher.hidden=false;
    switcher.textContent=isolated?'对比每圈均短刹的回放':'对比仅本次通过短刹的回放';
  }
  const runs = await Promise.all(lanes.map(e=>read('collisionreplay?trace='+encodeURIComponent(e.hash))));
  const throughFinish = lanes.every(e=>e.finish);
  const sharedMeters = throughFinish ? Math.min(...lanes.map(e=>e.finish.arrivalTimes.length)) : 0;
  const entries = lanes.map(lane=>({...lane,exitTime:lane.arrivalTimes.at(-1),arrivalTimes:throughFinish
    ? [...lane.arrivalTimes,...lane.finish.arrivalTimes.slice(0,sharedMeters),lane.finish.time] : lane.arrivalTimes}));
  if (lanes.some(e=>e.arrivalTimes.length!==w.to-w.from+1) ||
      (throughFinish && entries.some((e,i)=>e.finish.time!==runs[i].result.timeMs)) ||
      entries.some((e,i)=>e.arrivalTimes.some((ms,j)=>
    !Number.isSafeInteger(ms) || ms%16!==0 || ms>runs[i].result.timeMs || (j && ms<e.arrivalTimes[j-1]))))
    throw Error('距离与物理帧记录不一致。');
  const site = race.sections?.find(s=>s.lap===w.lap && s.lap+','+s.section===query.get('site'));
  const params = new URLSearchParams({task,start:race.offset,site:w.lap+','+(site?.section ?? point.section)});
  $('back').href='./exceed-collisions.html?'+params+'#race-impact';
  $('back').textContent='返回逐圈走线';
  if (example) {
    $('back').href='./exceed-collisions.html?'+new URLSearchParams({task,arm:isolated?'second':'both'})+'#lap-validation';
    $('back').textContent='返回新起点验证';
  }
  $('title').textContent='路段 '+point.section+(throughFinish?' 出弯至终点对照':' 出弯回放对照');
  $('path-caption').textContent='当前位置前后各 20 米的实际走线';
  $('sector-label').textContent='跳至位置';
  return { entries,runs,window:w,point,throughFinish,offset:race.offset,trainingSteps:report.steps };
}

async function player() {
  const {entries,runs,perLap,perSector,count,checkpoint,sectors,window:w,point,throughFinish,offset,trainingSteps} =
    exitComparison ? await loadExit() : await loadDriftStudy();
  const total = entries[0].arrivalTimes.length-1;
  const paints = entries.map((e, i) => makePane(exitComparison ? names[i] : cueComparison ? ['保留同向漂移提示', '仅在第二圈 80%–85% 关闭提示'][i] : ['路线引导', '同向漂移引导'][i], e, runs[i]));
  $('time-a').textContent = names[0] + '用时（秒）';
  $('time-b').textContent = names[1] + '用时（秒）';
  $('cue-b').textContent = names[1] + '采纳 / 漂移提示';
  $('legend-a').textContent = names[0];
  $('legend-b').textContent = names[1];
  if (cueComparison) { $('back').textContent = '返回提示开关实验'; $('title').textContent = '漂移提示开关回放对照'; }
  const slider = $('progress'), selector = $('sector'), button = $('play');
  slider.max = total;
  const requested = Number(query.get('progress'));
  slider.value = Number.isSafeInteger(requested) ? Math.max(0, Math.min(total, requested)) : 0;
  if (w) {
    for (const d of [...new Set([w.from,0,25,50,75,100,w.to])].filter(d=>d>=w.from && d<=w.to))
      selector.add(new Option(d===w.to && throughFinish ? d+' m · 测量区终点' : d+' m',d-w.from));
    if (throughFinish) {
      for (let meters=Math.ceil(w.to/100)*100;meters<w.from+total;meters+=100)
        selector.add(new Option(meters+' m',meters-w.from));
      selector.add(new Option('比赛终点',total));
    }
  } else {
  for (let i = 0; i < count; i++) selector.add(new Option('第 ' + (Math.floor(i / sectors.perLap) + 1) +
    ' 圈 ' + (i % sectors.perLap * 100 / sectors.perLap) + '%', i * perSector));
  selector.add(new Option('终点', total));
  }
  const clockMode = $('play-clock');
  clockMode.add(new Option(names[0] + '原速', 'left'));
  clockMode.add(new Option(names[1] + '原速', 'right'));
  clockMode.add(new Option('按距离匀速', 'distance'));
  clockMode.value = ['left', 'right', 'distance'].includes(query.get('clock')) ? query.get('clock') : 'left';
  const leader = () => clockMode.value === 'distance' ? null : Number(clockMode.value === 'right');
  let clocks = entries.map(e => e.arrivalTimes[slider.valueAsNumber]);
  function setLeadTime(elapsed) {
    const i = leader(), other = 1 - i;
    const match = pairedClock(entries[i].arrivalTimes, entries[other].arrivalTimes, elapsed);
    slider.value = match.tick;
    clocks[i] = elapsed; clocks[other] = match.otherTime;
  }
  const initialLead = leader(), saved = query.get('ms');
  if (initialLead !== null && saved !== null) {
    const t = Number(saved), tick = slider.valueAsNumber, times = entries[initialLead].arrivalTimes;
    if (Number.isSafeInteger(t) && t > times[tick] && t < (times[tick + 1] ?? times[tick])) setLeadTime(t);
  }
  let frame = 0, lastSector = -1, playRequest = 0, preparing = false, audio;
  function modeControls() {
    $('sound').hidden = leader() === null;
    $('sound').disabled = !audio || leader() === null;
    if (w) {
      $('physical-steps').hidden = leader()===null;
      $('status').textContent = trainingSteps+' 步 · '+offset+' m 起点 · 第 '+w.lap+' 圈。'+(isolated?'两车直至本次短刹前的姿态逐帧一致。':'固定短刹组在每圈经过触发线时执行短刹。')+'两车按每米首次通过的物理帧对齐。'+
        (leader()===null?'静音，每秒推进 25 米。':names[leader()]+'按原速播放并提供声音，另一侧在相邻里程之间插值。');
      return;
    }
    $('status').textContent = Number(steps).toLocaleString('zh-CN') + ' 步 · 中央起点。' + (leader() === null
      ? '静音播放，每秒推进一圈的 2%，两侧显示首次到达对应进度的画面。'
      : names[leader()] + '按比赛原速播放，声音来自该车。另一侧按每 0.1% 圈长的首次通过时间插值对齐。');
  }
  await import('./race-assets/sound.js').then(({ createRaceAudio }) => {
    audio = createRaceAudio($('sound'), message => { $('sound-error').textContent = message; $('sound-error').hidden = false; });
    modeControls();
  }).catch(() => { $('sound-error').textContent = '游戏声音暂不可用'; $('sound-error').hidden = false; });
  function render() {
    const tick = slider.valueAsNumber;
    const lapStart = w ? 0 : Math.floor(Math.min(tick, total - 1) / perLap) * perLap;
    const pos = w ? (throughFinish && tick===total?'比赛终点':(tick+w.from)+' m') : '第 ' + (lapStart / perLap + 1) + ' 圈 ' + ((tick - lapStart) * 100 / perLap).toFixed(1) + '%';
    $('position').textContent = pos;
    if (w && leader()!==null) {
      const i=leader();
      $('previous-frame').disabled=clocks[i]<=entries[i].arrivalTimes[0];
      $('next-frame').disabled=clocks[i]>=entries[i].arrivalTimes.at(-1);
    }
    slider.setAttribute('aria-valuetext', pos);
    selector.value = w ? String(tick) : Math.floor(tick / perSector) * perSector;
    const sectorIndex = w ? -1 : Math.min(count - 1, Math.floor(tick / perSector));
    if (!w && sectorIndex !== lastSector) {
      const showImpacts = impactTable(entries, runs, sectorIndex, tick, perLap, seek);
      intervalTable(entries, sectorIndex, perLap, perSector, seek, showImpacts);
      const study = checkpoint.cueWindow;
      const at = study && (study.lap - 1 + study.startPct / 100) * perLap;
      $('window-link').hidden = !study || Math.floor(at / perSector) !== sectorIndex;
      $('window-link').querySelector('a').href = './drift-study.html?' + new URLSearchParams({ task, steps }) + '#cue-window';
      lastSector = sectorIndex;
    }
    const cars = paints.map((paint, i) => paint(clocks[i]));
    const i = leader();
    if (audio && i !== null) audio(cars[i], runs[i].signature.trackId, runs[i].signature.vehicleId,
      Boolean(frame), 1, false, entries[i].hash);
    drawPaths(runs, entries, tick, w ? 20 : Math.max(1,Math.round(perLap/100)), clocks);
    const [route, aligned] = clocks;
    $('delta').textContent = names[1] + '累计用时差 ' + (aligned > route ? '+' : '') + seconds(aligned - route);
  }
  function remember(anchorId) {
    const url = new URL(location.href);
    if (anchorId) url.hash=anchorId;
    url.searchParams.set('progress', slider.value);
    url.searchParams.set('clock', clockMode.value);
    const i = leader();
    if (i !== null && clocks[i] !== entries[i].arrivalTimes[slider.valueAsNumber]) url.searchParams.set('ms', clocks[i]);
    else url.searchParams.delete('ms');
    history.replaceState(null, '', url);
  }
  if (w?.isolated) {
    const switcher=$('exit-switch');
    const updateSwitch=()=>{
      const dest=new URL(switcher.href);
      dest.searchParams.set('progress',slider.value); dest.searchParams.set('clock',clockMode.value);
      switcher.href=dest;
    };
    switcher.addEventListener('pointerdown',updateSwitch);
    switcher.addEventListener('click',updateSwitch);
    switcher.addEventListener('focus',updateSwitch);
  }
  function stop() {
    playRequest++; preparing = false;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    button.textContent = '播放';
    audio?.(null, '', 0, false);
  }
  function pause() { stop(); remember(); }
  async function play(clipEnd) {
    if (slider.valueAsNumber === total && clipEnd===undefined) seek(0);
    const i = leader(), initial = slider.valueAsNumber;
    if (i !== null && audio) {
      const request = ++playRequest;
      preparing = true;
      button.textContent = '取消准备';
      await audio.prepare(runs[i].signature.trackId, runs[i].signature.vehicleId);
      if (request !== playRequest) return;
      preparing = false;
    }
    const startTime = performance.now();
    const initialMs = i === null ? 0 : clocks[i];
    button.textContent = '暂停';
    function advance(now) {
      const elapsed = Math.max(0, now - startTime);
      if (i === null) {
        const tick = Math.min(total, initial + Math.floor(elapsed * (w ? 0.025 : perLap/50000)));
        if (tick !== slider.valueAsNumber) {
          slider.value = tick; clocks = entries.map(e => e.arrivalTimes[tick]); render();
        }
      } else {
        setLeadTime(Math.min(clipEnd ?? entries[i].arrivalTimes.at(-1), initialMs + Math.floor(elapsed)));
        render();
      }
      if (slider.valueAsNumber === total || (clipEnd!==undefined && clocks[i]>=clipEnd)) pause();
      else frame = requestAnimationFrame(advance);
    }
    frame = requestAnimationFrame(advance);
  }
  button.onclick = () => frame || preparing ? pause() : play();
  function seek(tick) {
    stop();
    slider.value = tick;
    clocks = entries.map(e => e.arrivalTimes[slider.valueAsNumber]);
    remember(); render();
  }
  clockMode.onchange = () => {
    const wasPlaying = Boolean(frame) || preparing;
    stop();
    if (leader() === null) clocks = entries.map(e => e.arrivalTimes[slider.valueAsNumber]);
    else setLeadTime(clocks[leader()]);
    modeControls(); remember(); render();
    if (wasPlaying && slider.valueAsNumber < total) play();
  };
  if (w) {
    $('exit-hits').hidden=false;
    function focusPlayer() {
      slider.focus({preventScroll:true});
      $('player').scrollIntoView({block:'start'});
    }
    function showHit(lane,hit,clip) {
      stop();
      clockMode.value=lane?'right':'left';
      modeControls();
      const times=entries[lane].arrivalTimes;
      setLeadTime(clip?Math.max(times[0],hit.time-1000):hit.time);
      remember('player'); render(); focusPlayer();
      if (clip) play(Math.min(times.at(-1),hit.time+1000));
    }
    function addHit(body,lane,h) {
      const row=$(body).insertRow(), cell=row.insertCell();
      const jump=document.createElement('button'), clip=document.createElement('button');
      jump.textContent=names[lane]+' · '+seconds(h.time);
      jump.onclick=()=>showHit(lane,h,false);
      clip.textContent='播放前后 1 秒';
      clip.setAttribute('aria-label',jump.textContent+'，播放碰撞前后各一秒');
      clip.onclick=()=>showHit(lane,h,true);
      cell.append(jump,' ',clip);
      for (const v of [h.section,(h.meters-point.meters).toFixed(1)+' m',h.speedBefore.toFixed(1)+' km/h',
        runs[lane].actions[h.action],runs[lane].actions[h.suggested],h.count]) row.insertCell().textContent=v;
    }
    function stepFrame(direction) {
      const i=leader();
      if (i===null) return;
      stop();
      const times=entries[i].arrivalTimes, now=clocks[i];
      const next=adjacentFrameTime(runs[i].poses,now,direction);
      if (next===null) return;
      setLeadTime(Math.max(times[0],Math.min(times.at(-1),next)));
      remember(); render();
    }
    $('previous-frame').onclick=()=>stepFrame(-1);
    $('next-frame').onclick=()=>stepFrame(1);
    entries.forEach((entry,lane)=>{
      for (const h of entry.hits) addHit('exit-rows',lane,h);
      if (throughFinish) for (const h of entry.finish.hits) addHit('finish-rows',lane,h);
    });
    if (throughFinish) {
      $('finish-hits').hidden=false;
      $('finish-link').hidden=false;
      const counts=entries.map(e=>e.finish.hits.reduce((n,h)=>n+h.count,0));
      $('finish-summary').textContent='标定位置后 '+w.to+' 米至比赛结束，'+names[0]+'碰撞 '+counts[0]+' 次，'+names[1]+'碰撞 '+counts[1]+' 次。';
    }
    if (runs.every(run=>Array.isArray(run.countedImpacts))) {
      $('exit-account').hidden=false;
      entries.forEach((entry,i)=>{
        const impacts=runs[i].countedImpacts, from=entry.arrivalTimes[0], to=entry.exitTime;
        const before=impacts.findLast(h=>h.timeMs<from)?.total ?? 0;
        const through=impacts.findLast(h=>h.timeMs<=to)?.total ?? 0;
        const total=runs[i].result.collisions, row=$('exit-account-rows').insertRow();
        for (const value of [names[i],before,through-before,total-through,total]) row.insertCell().textContent=value;
      });
    }
    const totals = entries.map(e=>e.hits.reduce((n,h)=>n+h.count,0));
    $('exit-summary').textContent = w.from+' 至 +'+w.to+' 米，两组分别计数 '+totals.join(' / ')+' 次碰撞。'+
      (totals.some(n=>n>0) ? '点击比赛用时定位碰撞。按键为产生该物理帧的输入。':'');
  }
  slider.oninput = () => seek(slider.value);
  selector.onchange = () => seek(selector.value);
  document.addEventListener('visibilitychange', () => { if (document.hidden && (frame || preparing)) pause(); });
  window.addEventListener('pagehide', () => { if (frame || preparing) pause(); });
  $('player').hidden = false;
  modeControls();
  render();
  if (['#impacts','#finish-hits'].includes(location.hash)) {
    const target=$(location.hash.slice(1));
    if (!target.hidden) target.scrollIntoView();
  }
  new ResizeObserver(render).observe($('panes'));
}
player().catch(error => { $('status').textContent = error.message; });
