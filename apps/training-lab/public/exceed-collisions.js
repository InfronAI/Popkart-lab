const $ = id => document.getElementById(id);
const url = new URL(location.href), task = url.searchParams.get('task');
const ms = value => (value / 1000).toFixed(3) + ' 秒';
const count = hits => hits.reduce((sum, h) => sum + h.count, 0);
const conditions = ['原决策', '本步不放 EX，保持方向', '本步放 EX，取路线方向', '本步不放 EX，取路线方向'];

function plot(canvas, extent) {
  const width = canvas.clientWidth, height = canvas.clientHeight, scale = window.devicePixelRatio || 1;
  if (!width || !height) return null;
  canvas.width = Math.round(width * scale); canvas.height = Math.round(height * scale);
  const g = canvas.getContext('2d');
  g.scale(scale, scale);
  const xs = extent.map(p => p[0]), zs = extent.map(p => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), z0 = Math.min(...zs), z1 = Math.max(...zs);
  const zoom = Math.min((width - 28) / Math.max(1, x1 - x0), (height - 28) / Math.max(1, z1 - z0));
  const screen = ([x,z]) => [width / 2 + (x - (x0+x1)/2)*zoom, height / 2 - (z - (z0+z1)/2)*zoom];
  return {
    line(points, color, size, dash = []) {
      g.strokeStyle = color; g.lineWidth = size; g.setLineDash(dash); g.beginPath();
      points.forEach((p,i) => { const [x,y] = screen(p); if (i) g.lineTo(x,y); else g.moveTo(x,y); });
      g.stroke(); g.setLineDash([]);
    },
    dot(p,color,r,ring = false) {
      const [x,y] = screen(p); g.beginPath(); g.arc(x,y,r,0,Math.PI*2);
      if (ring) { g.lineWidth = 2; g.strokeStyle = color; g.stroke(); }
      else { g.fillStyle = color; g.fill(); }
    },
  };
}

async function load() {
  if (!task) throw Error('请从训练任务的策略来源打开碰撞对照。');
  $('back').href = './?task=' + encodeURIComponent(task) + '&panel=policy#race-monitor';
  const response = await fetch('./api/tasks/' + encodeURIComponent(task) + '/exceedcollisions');
  const report = await response.json();
  if (!response.ok) throw Error(report.error || '读取失败');
  const all = report.episodes.flatMap(e => e.hits.map(hit => ({ hit, episode: e })));
  const total = count(all.map(x => x.hit));
  const recent = count(all.filter(x => x.hit.releaseTime !== null).map(x => x.hit));
  $('status').textContent = report.name + ' · 种子 ' + report.seed + ' · 学习率 ' + report.learningRate + ' · ' + report.steps.toLocaleString() + ' 步检查点';
  $('summary').textContent = report.episodes.length + ' 个起点共 ' + total + ' 次碰撞，其中 ' + recent + ' 次发生在 EX 决策后的 ' + ms(report.windowMs) + '内。';
  $('report').hidden = false;
  if (report.steeringCheck?.length) {
    $('direction-test').hidden = false;
    const time = r => r.completed ? (r.time / 1000).toFixed(3) : '未完赛';
    for (const {offset, original, aligned} of report.steeringCheck) {
      const row = $('direction-rows').insertRow();
      for (const v of [offset.toFixed(1), aligned.changed, time(original) + ' / ' + time(aligned),
        original.collisions + ' / ' + aligned.collisions, original.releases + ' / ' + aligned.releases]) row.insertCell().textContent = v;
    }
  }
  const syncBraking = brakingPanel(report);
  if (!all.length) { document.querySelector('.ex-grid').hidden = true; return; }

  const bySection = new Map();
  for (const entry of all) {
    if (!bySection.has(entry.hit.section)) bySection.set(entry.hit.section, []);
    bySection.get(entry.hit.section).push(entry);
  }
  const sections = [...bySection].map(([id,entries]) => ({ id, entries, sum: count(entries.map(x=>x.hit)) }))
    .sort((a,b) => b.sum - a.sum || a.id-b.id);
  for (const s of sections) {
    const exCount = count(s.entries.filter(x=>x.hit.releaseTime !== null).map(x=>x.hit));
    $('section').add(new Option('路段 ' + s.id + ' · ' + s.sum + ' 次碰撞 · EX 决策后 ' + exCount + ' 次', String(s.id)));
  }
  const selected = all.find(({hit,episode}) => String(hit.time) === url.searchParams.get('hit') &&
    String(episode.offset) === url.searchParams.get('offset'));
  if (selected) $('section').value = String(selected.hit.section);
  let event, episode, experiment;
  const extent = report.trajectories.flat().concat(all.map(x => x.hit.point));

  function drawCourse() {
    const chart = plot($('course'), extent);
    if (!chart || !event) return;
    report.trajectories.forEach(points => chart.line(points, '#526470', 2));
    chart.line(report.trajectories[event.section], '#b7e68c', 4);
    for (const {hit} of all) chart.dot(hit.point, hit.section === event.section ? '#ff987d' : '#ae6c61', 3);
    chart.dot(event.point,'#e2ffb1',7,true);
  }

  function drawLocal() {
    if (!experiment) return;
    const base = experiment.outcomes[experiment.action];
    const branch = experiment.outcomes[experiment.actions[$('branch').selectedIndex]];
    const chart = plot($('local'), Object.values(experiment.outcomes).flatMap(r=>r.line));
    if (!chart) return;
    for (const road of report.trajectories) chart.line(road, '#47545c', 1);
    chart.line(base.line,'#e1f69a',3,[5,4]); chart.line(branch.line,'#72bfff',1.6);
    for (const hit of branch.hits) chart.dot(hit.point,'#ff927a',4);
    const frame = Number($('frame').value)/16;
    const a = base.line[Math.min(frame,base.line.length-1)], b = branch.line[Math.min(frame,branch.line.length-1)];
    chart.dot(a,'#d1ed92',6,true); chart.dot(b,'#79c7ff',3.5);
    $('clock').textContent = ms(frame * 16);
    $('separation').textContent = '两车平面间距 ' + Math.hypot(a[0]-b[0], a[1]-b[1]).toFixed(2) + ' 米。';
  }

  function selectBranch() {
    [...$('rows').rows].forEach((row,i) => row.classList.toggle('selected', i === $('branch').selectedIndex));
    const branch = experiment.outcomes[experiment.actions[$('branch').selectedIndex]];
    $('frame').max = String(Math.min(branch.duration,experiment.outcomes[experiment.action].duration));
    drawLocal();
  }

  function selectHit() {
    const item = bySection.get(Number($('section').value))[$('hit').selectedIndex];
    event = item.hit; episode = item.episode;
    url.searchParams.set('hit',event.time); url.searchParams.set('offset',episode.offset);
    history.replaceState(null,'',url);
    drawCourse();
    syncBraking(event, episode);
    experiment = episode.cases.find(c=>c.time === event.releaseTime);
    $('event').textContent = '碰撞帧 ' + ms(event.time) + '，圈内进度 ' + event.lapPct.toFixed(1) +
      '%。当时选择「' + report.names[event.action] + '」，车辆' + (event.exActive ? '正在 EX 加速' : '未处于 EX 加速状态') + '。' +
      (experiment ? '' : '此前 ' + ms(report.windowMs) + '内没有触发 EX 的决策。');
    $('replay').hidden = !episode.trace;
    $('replay').href = './telemetry.html?' + new URLSearchParams({ task, study:episode.trace, analysis:'ex', hit:event.time, at:event.time, panel:'policy' });
    $('comparison').hidden = !experiment;
    if (!experiment) return;
    $('origin').textContent = ms(experiment.time) + '，能量 ' + (experiment.energy*100).toFixed(1) +
      '%。模型选择「' + report.names[experiment.action] + '」，路线建议「' + report.names[experiment.guide] +
      '」。碰撞发生在此决策后 ' + (event.time-experiment.time) + ' 毫秒。';
    $('rows').replaceChildren(); $('branch').replaceChildren();
    experiment.actions.forEach((id,i) => {
      const result = experiment.outcomes[id], row = $('rows').insertRow();
      for (const v of [conditions[i], report.names[id], result.releases.length ? result.releases[0]-experiment.time : '无',
        count(result.hits), result.distance.toFixed(2), result.maxError.toFixed(2)]) row.insertCell().textContent = String(v);
      $('branch').add(new Option(conditions[i] + ' · ' + report.names[id],String(i)));
    });
    $('branch').selectedIndex = experiment.actions[2] === experiment.action ? 1 : 2;
    $('frame').max = String(experiment.outcomes[experiment.action].duration);
    $('frame').value = String(event.time-experiment.time);
    selectBranch();
  }
  function selectSection(target) {
    const entries = bySection.get(Number($('section').value));
    $('hit').replaceChildren(...entries.map(({hit,episode}) => new Option(episode.offset.toFixed(1) + ' 米起点 · 第 ' + hit.lap +
      ' 圈 · ' + ms(hit.time) + (hit.releaseTime !== null ? ' · 有 EX 对照' : ''))));
    const index = target ? entries.indexOf(target) : entries.findIndex(x=>x.hit.releaseTime !== null);
    $('hit').selectedIndex = Math.max(0,index); selectHit();
  }
  $('section').onchange = () => selectSection(null);
  $('hit').onchange = selectHit; $('branch').onchange = selectBranch; $('frame').oninput = drawLocal;
  selectSection(selected);
  const destinations = [
    ['collision-locations','定位碰撞'], ['braking','提前制动'], ['lap-validation','新起点验证'],
    ['gate-check','转向条件'], ['exit-results','出弯回放'], ['race-impact','逐圈走线'], ['direction-test','EX 转向']
  ];
  for (const [id,label] of destinations) {
    if ($(id).hidden) continue;
    const link = document.createElement('a');
    link.href = '#'+id;
    link.textContent = label;
    link.onclick = () => {
      const enclosing = $(id).closest('details');
      if (enclosing) enclosing.open = true;
    };
    $('report-nav').append(link);
  }
  function locateSection() {
    url.hash = location.hash;
    const target = $(location.hash.slice(1));
    if (!target || !destinations.some(([id])=>id===target.id) && target.id!=='brake-validation') return;
    const enclosing = target.closest('details');
    if (enclosing) enclosing.open = true;
    (target.hidden ? enclosing : target)?.scrollIntoView();
  }
  locateSection();
  window.addEventListener('hashchange',locateSection);
  const observer = new ResizeObserver(() => { drawCourse(); drawLocal(); });
  observer.observe($('course')); observer.observe($('local'));
}
load().catch(error => { $('status').textContent = error.message; });

function brakingPanel(report) {
  const data = report.braking;
  if (!data?.passages?.length) return () => {};
  $('braking').hidden = false;
  const variants = ['原决策', '提前 ' + data.near + ' m', '提前 ' + data.far + ' m'];
  const colors = ['#d2ec91', '#76c8ff', '#ffb278'];
  const cellRow = (id, values) => {
    const row = $(id).insertRow();
    for (const value of values) row.insertCell().textContent = String(value);
  };
  $('brake-method').textContent = '按中央起点的碰撞位置标定。三组从同一状态出发，在标定位置前 ' +
    data.near + ' 或 ' + data.far + ' 米后的第一个决策步刹车 ' + data.pulseMs +
    ' 毫秒，每步沿用模型当时选的方向，随后恢复模型驾驶。统一在标定位置后 ' + data.exit + ' 米结算。';
  const passagePicker = $('brake-passage');
  for (const [index,p] of data.points.entries()) {
    const group = document.createElement('optgroup'), title = '路段 ' + p.section + ' · ' + p.pct.toFixed(2) + '%';
    group.label = title;
    const matching = data.passages.filter(x=>x.index===index);
    cellRow('brake-totals', [title, matching.length, ...variants.map((_,i)=>matching.reduce((n,x)=>n+x.runs[i].collisions,0))]);
    for (const item of matching) group.append(new Option(title + ' · ' + item.offset.toFixed(1) + ' 米起点 · 第 ' + item.lap +
      ' 圈 · ' + item.runs[0].collisions + ' 次碰撞',String(data.passages.indexOf(item))));
    passagePicker.append(group);
  }
  $('brake-validation').hidden = !data.races;
  if (data.races) {
    const chosen = data.plan.map(p=>'路段 ' + data.points[p.index].section + '（' + data.points[p.index].pct.toFixed(2) + '%）前 ' + p.lead + ' 米');
    $('brake-plan').textContent = '仅用中央起点选方案。要求两圈合计碰撞更少、每圈都未增加；并列时选区间总用时较短者。' +
      (chosen.length ? '每圈在' + chosen.join('、') + '按赛道距离触发一次短刹。' : '各位置均沿用原模型。') +
      '新增起点为 −0.3 和 +0.3 米。';
    const time = run=> run.completed ? (run.time/1000).toFixed(3) : '未完赛';
    for (const {offset, original, adjusted} of data.races) cellRow('brake-races', [offset.toFixed(1)+' m',
      adjusted.pulses, original.collisions+' / '+adjusted.collisions, time(original)+' / '+time(adjusted)]);
  }
  if (data.steeringGate?.length) {
    $('gate-check').hidden = false;
    const models = ['original','adjusted','gated'], names = ['原模型','固定短刹','按转向短刹'];
    for (const heldOut of [true,false]) {
      const subset = data.steeringGate.filter(r=>r.heldOut===heldOut);
      for (const [i,key] of models.entries()) {
        const finished = subset.filter(r=>r[key].completed);
        const seconds = finished.length ? (finished.reduce((n,r)=>n+r[key].time,0)/finished.length/1000).toFixed(3) : '—';
        cellRow('gate-totals',[heldOut?'新增验证':'已有对照',names[i],finished.length+' / '+subset.length,
          subset.reduce((n,r)=>n+r[key].collisions,0),seconds]);
      }
      for (const r of subset) cellRow('gate-runs',[(heldOut?'新增 ':'已有 ')+r.offset+' m',r.gated.pulses,
        models.map(k=>r[k].collisions).join(' / '),models.map(k=>r[k].completed?(r[k].time/1000).toFixed(3):'未完赛').join(' / ')]);
    }
  }
  for (const race of data.races || []) for (const w of race.exits || []) {
    $('exit-results').hidden=false;
    const row=$('exit-results-body').insertRow();
    row.insertCell().textContent=race.offset.toFixed(1)+' m / '+w.lap+' / '+data.points[w.index].section;
    for (const [key,lane] of [['original',w.original],['adjusted',w.adjusted],['isolated',w.isolated]]) {
      const cell=row.insertCell();
      if (!lane) { cell.textContent='—'; continue; }
      const cutoff=lane.arrivalTimes[50-w.from];
      const counts=count(lane.hits.filter(h=>h.time<=cutoff))+' / '+count(lane.hits);
      if (key==='original') { cell.textContent=counts; continue; }
      const link=document.createElement('a');
      const params=new URLSearchParams({task,compare:'brake-exit',start:race.offset,lap:w.lap,point:w.index});
      if (key==='isolated') params.set('brake','once');
      link.href='./paired-replay.html?'+params;
      link.textContent=counts+' ↗';
      link.setAttribute('aria-label',race.offset+' 米起点，第 '+w.lap+' 圈，'+(key==='isolated'?'仅本次短刹':'每圈短刹')+'，碰撞 '+counts);
      cell.append(link);
    }
  }
  lapValidationPanel(data,cellRow);
  raceImpactPanel(data, report, cellRow);
  const passageKey = p => [p.index, p.lap, p.offset].join(',');
  let initialPassage = data.passages.findIndex(p => passageKey(p) === url.searchParams.get('brake'));
  let passage;
  function renderPlot() {
    const canvas = $('brake-chart'), width = canvas.clientWidth, height = canvas.clientHeight;
    if (!passage || !width || !height) return;
    const {runs} = passage;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(width*ratio); canvas.height = Math.round(height*ratio);
    const g = canvas.getContext('2d'); g.scale(ratio,ratio);
    const left = 44, right = width-16, top = 24, bottom = height-32;
    const vmax = Math.max(50,Math.ceil(Math.max(...runs.flatMap(r=>r.samples.map(s=>s[2])))/50)*50);
    const x = distance => left+(right-left)*(distance+data.far)/(data.far+data.exit);
    const y = speed => bottom-(bottom-top)*speed/vmax;
    g.font='12px system-ui'; g.fillStyle='#c2cdd4'; g.fillText('km/h',6,15);
    for (let v=0;v<=vmax;v+=50) {
      g.fillText(String(v),7,y(v)+4); g.strokeStyle='#35434c'; g.beginPath(); g.moveTo(left,y(v)); g.lineTo(right,y(v)); g.stroke();
    }
    g.textAlign='center';
    for (const d of [-data.far,-data.near,0,25,data.exit]) g.fillText(d+' m',x(d),height-10);
    const meter = Number($('brake-meter').value);
    g.save(); g.beginPath(); g.rect(left,top,right-left,bottom-top+3); g.clip();
    g.strokeStyle='#718994'; g.setLineDash([3,4]); g.beginPath();g.moveTo(x(meter),top);g.lineTo(x(meter),bottom);g.stroke();g.setLineDash([]);
    const readings=[];
    runs.forEach((r,i)=>{
      g.strokeStyle=colors[i];g.lineWidth=2;g.beginPath();
      r.samples.forEach((s,j)=>{if(j)g.lineTo(x(s[1]),y(s[2]));else g.moveTo(x(s[1]),y(s[2]));});g.stroke();
      for (const s of r.samples.filter(row=>row[3]>0)) {
        const a=x(s[1]),b=y(s[2]);g.beginPath();g.moveTo(a-4,b-4);g.lineTo(a+4,b+4);g.moveTo(a+4,b-4);g.lineTo(a-4,b+4);g.stroke();
      }
      const s=r.samples.find(row=>row[1]>=meter);
      readings.push(variants[i]+' '+(s?s[2].toFixed(1)+' km/h':'未到达'));
    });
    g.restore();
    $('brake-reading').textContent = meter+' m · '+readings.join('　');
  }
  function renderPassage() {
    passage = data.passages[Number(passagePicker.value)];
    const episode = report.episodes.find(e=>e.offset===passage.offset);
    $('brake-entry').textContent = '原模型进入该路段时为 ' + passage.entrySpeed.toFixed(1) +
      ' km/h（'+ms(passage.entryTime)+'）。' + (passage.hits.length ? '碰撞前一物理帧为 '+
      passage.hits.map(h=>h.speedBefore.toFixed(1)+' km/h').join('、')+'。' : '本次通过的测量区内无碰撞。');
    const at = passage.runs[0].begin;
    $('brake-play').href = './telemetry.html?' + new URLSearchParams({ task, analysis:'ex', study:episode.trace, brake:passageKey(passage), at, hit:passage.hits[0]?.time??0, panel:'policy' });
    $('brake-runs').replaceChildren();
    passage.runs.forEach((r,i)=>cellRow('brake-runs',[variants[i],r.firstBrake?r.firstBrake.meters.toFixed(1)+' m':'无',
      r.markSpeed==null?'未到达':r.markSpeed.toFixed(1)+' km/h', r.collisions,r.finished?ms(r.duration):'未通过',
      [...new Set(r.replaced)].map(id=>report.names[id]).join('、') || '—']));
    renderPlot();
  }
  passagePicker.onchange = () => {
    renderPassage();
    url.searchParams.set('brake', passageKey(passage));
    history.replaceState(null, '', url);
  };
  $('brake-meter').oninput = renderPlot;
  new ResizeObserver(renderPlot).observe($('brake-chart'));
  renderPassage();
  return (event, ep) => {
    const i = initialPassage >= 0 ? initialPassage : data.passages.findIndex(p=>p.offset===ep.offset && p.hits.some(h=>h.time===event.time));
    initialPassage = -1;
    if (i>=0) { passagePicker.value=String(i); passagePicker.onchange(); }
  };
}

function raceImpactPanel(data, report, cellRow) {
  const races = data.races?.filter(r=>r.sections?.length);
  if (!races?.length) return;
  const start = $('impact-start'), section = $('impact-section');
  const labels = ['原模型', '短刹方案'];
  const colors = ['#d2ec91', '#76c8ff'];
  const difference = n => n>0 ? '+'+n : String(n);
  const sectionDelta = s => count(s.adjusted.hits)-count(s.original.hits);
  const lookup = (name,choices,fallback) => choices.includes(url.searchParams.get(name)) ? url.searchParams.get(name) : fallback;
  for (const race of races) start.add(new Option(race.offset.toFixed(1)+' m · 总碰撞 '+
    race.original.collisions+' → '+race.adjusted.collisions,String(race.offset)));
  start.value = lookup('start',[...start.options].map(o=>o.value),String((races.find(r=>r.adjusted.collisions>r.original.collisions) || races[0]).offset));
  let race, sites, site;
  function draw() {
    if (!site) return;
    const geometry = report.trajectories[site.section];
    const chart = plot($('impact-map'),[...geometry,...site.original.line,...site.adjusted.line]);
    if (!chart) return;
    chart.line(geometry,'#6d7d88',2);
    [site.original,site.adjusted].forEach((run,i)=>{
      chart.line(run.line,colors[i],i?1.8:3,i?[]:[6,4]);
      for (const h of run.hits) chart.dot(h.point,colors[i],i?4:7,true);
    });
  }
  function selectSite() {
    site = sites.find(s=>s.lap+','+s.section===section.value);
    const base=count(site.original.hits), trial=count(site.adjusted.hits);
    $('impact-total').textContent = '第 '+site.lap+' 圈，路段 '+site.section+' 的碰撞从 '+base+' 次变为 '+trial+
      ' 次。该起点两圈总变化为 '+difference(race.adjusted.collisions-race.original.collisions)+' 次。';
    const links = $('exit-links');
    links.replaceChildren();
    const exits = race.exits?.filter(w=>w.lap===site.lap) || [];
    links.hidden = !exits.length;
    for (const w of exits) {
      const a = document.createElement('a');
      a.href = './paired-replay.html?'+new URLSearchParams({task,compare:'brake-exit',start:race.offset,lap:w.lap,point:w.index,site:section.value});
      a.textContent = '并排回看第 '+w.lap+' 圈路段 '+data.points[w.index].section+' 的刹车与出弯 ↗';
      links.append(a,document.createTextNode(' '));
    }
    $('impact-hits').replaceChildren();
    const runs=[site.original,site.adjusted];
    runs.forEach((run,i)=>{
      for (const h of run.hits) cellRow('impact-hits',[labels[i],ms(h.time),h.meters.toFixed(1)+' m',h.speedBefore.toFixed(1)+' km/h',h.count]);
      if (!run.hits.length) cellRow('impact-hits',[labels[i],'—','—','—',0]);
    });
    $('impact-entry').textContent = '进入所选路段的首个物理帧：'+runs.map((r,i)=>labels[i]+' '+
      (r.line.length ? r.line[0][4].toFixed(1)+' km/h（'+ms(r.line[0][2])+'）':'未经过')).join('，')+'。';
    draw();
  }
  function selectStart(restore) {
    race = races.find(r=>String(r.offset)===start.value);
    sites = [...race.sections].sort((a,b)=>sectionDelta(b)-sectionDelta(a) || a.lap-b.lap || a.section-b.section);
    section.replaceChildren(...sites.map(s=>new Option('第 '+s.lap+' 圈 · 路段 '+s.section+' · 碰撞 '+
      count(s.original.hits)+' → '+count(s.adjusted.hits),s.lap+','+s.section)));
    if (restore) section.value=lookup('site',[...section.options].map(o=>o.value),section.value);
    $('impact-triggers').replaceChildren();
    for (const p of data.plan) for (const lap of [...new Set([...race.entries.original,...race.entries.adjusted].map(e=>e.lap))].sort((a,b)=>a-b)) {
      const pair=[race.entries.original,race.entries.adjusted].map(rows=>rows.find(e=>e.index===p.index && e.lap===lap));
      const metric=field=>pair.map(e=>e?.[field]==null?'—':e[field].toFixed(1)).join(' / ');
      cellRow('impact-triggers',[lap+' / '+data.points[p.index].section,metric('speed'),metric('deviation'),
        pair.map(e=>e?report.names[e.action]:'—').join(' / ')]);
    }
    selectSite();
  }
  function remember() {
    url.searchParams.set('start',start.value);
    url.searchParams.set('site',section.value);
    url.hash = 'race-impact';
    history.replaceState(null,'',url);
  }
  start.onchange = () => { selectStart(false); remember(); };
  section.onchange = () => { selectSite(); remember(); };
  $('race-impact').hidden=false;
  selectStart(true);
  new ResizeObserver(draw).observe($('impact-map'));
}

function lapValidationPanel(data,cellRow) {
  const validation = data.lapValidation;
  if (!validation?.rows.length) return;
  const {rows,ends} = validation;
  const names = { original:'原模型',first:'仅第一圈短刹',second:'仅第二圈短刹',both:'每圈短刹' };
  const total = {};
  $('lap-validation').hidden = false;
  $('lap-method').textContent = '在路段 '+data.points[validation.index].section+' 的标定位置前 '+Math.abs(validation.from)+
    ' 米短刹 '+data.pulseMs+' 毫秒。四组使用同一检查点，在相同的 '+rows.length+
    ' 个新起点各跑两圈，起点从 '+rows[0].offset+' 到 +'+rows.at(-1).offset+' 米。';
  for (const [key,label] of Object.entries(names)) {
    const runs = rows.map(r=>r[key]), finished = runs.filter(r=>r.completed);
    total[key] = runs.reduce((sum,r)=>sum+r.collisions,0);
    const average = finished.reduce((sum,r)=>sum+r.time,0)/finished.length/1000;
    const changes = rows.filter(r=>r.original.completed && r[key].completed).map(r=>Math.sign(r[key].collisions-r.original.collisions));
    cellRow('lap-totals',[label,finished.length+' / '+rows.length,total[key],finished.length?average.toFixed(3):'—',
      key==='original'?'—':[-1,0,1].map(v=>changes.filter(n=>v===n).length).join(' / ')]);
    if (key!=='original') $('lap-arm').add(new Option(label,key));
  }
  const change = delta => delta>0?'增加 '+delta+' 次':delta<0?'减少 '+(-delta)+' 次':'持平';
  $('lap-effect').textContent = '比较两圈总碰撞：第一圈沿用原模型时，加入第二圈短刹使总碰撞'+
    change(total.second-total.original)+'；第一圈已经短刹时，再加入第二圈短刹使总碰撞'+change(total.both-total.first)+'。';
  if (validation.examples?.length) {
    const links=$('lap-examples');
    links.hidden=false;
    links.append('并排回看全程碰撞减少和增加最多的起点。并列时取最靠近中央的位置。');
    for (const example of validation.examples) {
      const row=rows.find(r=>r.offset===example.offset);
      const link=document.createElement('a');
      link.textContent=example.offset+' m，'+row.original.collisions+' → '+row.second.collisions+' 次 ↗';
      link.href='./paired-replay.html?'+new URLSearchParams({task,compare:'brake-exit',start:example.offset,point:validation.index,lap:2,brake:'once'});
      links.append('　',link);
    }
  }
  for (const end of ends) $('lap-end').add(new Option('标定位置后 '+end+' 米',String(end)));
  $('lap-end').value = ends.includes(Number(url.searchParams.get('end'))) ? url.searchParams.get('end') : String(ends.at(-1));
  const requested = url.searchParams.get('arm');
  $('lap-arm').value = ['first','second','both'].includes(requested)?requested:'second';
  if (requested && requested===$('lap-arm').value) $('lap-offsets').open=true;
  function render() {
    const field='until'+$('lap-end').value, key=$('lap-arm').value;
    $('lap-window').replaceChildren(); $('lap-rows').replaceChildren();
    for (const [arm,name] of Object.entries(names)) {
      const hits=[0,1].map(lap=>{
        const counts=rows.map(r=>r[arm].laps[lap][field]).filter(Number.isFinite);
        const sum=counts.reduce((n,v)=>n+v,0);
        return counts.length===rows.length?sum:sum+'（'+counts.length+' 场到达）';
      });
      cellRow('lap-window',[name,...hits]);
    }
    for (const row of rows) {
      const pair=[row.original,row[key]];
      cellRow('lap-rows',[row.offset.toFixed(3),pair.map(r=>r.laps[1][field]??'未到达').join(' / '),
        pair.map(r=>r.collisions).join(' / '),pair.map(r=>r.completed?(r.time/1000).toFixed(3):'未完赛').join(' / '),row[key].pulses]);
    }
  }
  function select() {
    url.hash='lap-validation';
    url.searchParams.set('end',$('lap-end').value);
    if ($('lap-offsets').open) url.searchParams.set('arm',$('lap-arm').value);
    else url.searchParams.delete('arm');
    history.replaceState(null,'',url);
    render();
  }
  $('lap-arm').onchange=select; $('lap-end').onchange=select;
  render();
}
