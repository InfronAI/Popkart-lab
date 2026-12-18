const $ = id => document.getElementById(id);
const sec = ms => ms == null ? '—' : (ms / 1000).toFixed(3);
const trainingNames = { route: '路线引导', video: '示范漂移引导', aligned: '同向漂移引导' };
function evaluationName(arm, index) {
  const training = arm.trainingArm ?? (index === 0 ? 'route' : 'video');
  return training === arm.guidance ? trainingNames[training] : trainingNames[training] + ' · 评估切回路线引导';
}
const reasons = { stuck: '卡住', timeout: '超时', 'off-track': '离开赛道', 'invalid-state': '状态异常' };

function showSectors(sectors, taskId, steps) {
  $('sectors').hidden = !sectors;
  if (!sectors) return;
  const { perLap, route, aligned } = sectors;
  const ticks = route.arrivalTimes?.length - 1;
  const paired = ticks > 0 && aligned.arrivalTimes?.length === ticks + 1 && ticks % route.splits.length === 0;
  $('paired-hint').hidden = !paired;
  const body = $('sector-rows');
  body.replaceChildren();
  let largestLoss = 0, slowest;
  const signed = ms => (ms > 0 ? '+' : '') + sec(ms);
  route.splits.forEach((base, i) => {
    const other = aligned.splits[i], quarter = i % perLap;
    const label = '第 ' + (1 + Math.floor(i / perLap)) + ' 圈 ' + (100 * quarter / perLap) + '–' +
      (100 * (quarter + 1) / perLap) + '%';
    const row = body.insertRow();
    const sector = row.insertCell();
    if (paired) {
      const link = document.createElement('a');
      link.href = './paired-replay.html?' + new URLSearchParams({ task: taskId, steps, progress: i * ticks / route.splits.length });
      link.textContent = label;
      link.setAttribute('aria-label', label + '，并排回看');
      sector.append(link);
    } else sector.textContent = label;
    for (const [name, hash, split] of [['路线组', route.hash, base], ['同向组', aligned.hash, other]]) {
      const link = document.createElement('a');
      link.href = './telemetry.html?' + new URLSearchParams({ task: taskId, study: hash, at: split.start }) + '#sectors';
      link.textContent = sec(split.end - split.start);
      link.setAttribute('aria-label', name + '，' + label + '，回看段起点');
      row.insertCell().append(link);
    }
    const delta = (other.end - other.start) - (base.end - base.start);
    row.insertCell().textContent = signed(delta);
    row.insertCell().textContent = signed(other.end - base.end);
    for (const key of ['collisions', 'activations', 'driftActions'])
      row.insertCell().textContent = base[key] + ' / ' + other[key];
    if (delta > largestLoss) { largestLoss = delta; slowest = label; }
  });
  const total = aligned.splits.at(-1).end - route.splits.at(-1).end;
  $('sector-result').textContent = '同向组全程用时差 ' + signed(total) + ' 秒。' +
    (slowest ? '失时最多的是' + slowest + '，该段慢 ' + sec(largestLoss) + ' 秒。' : '');
}

function showWindow(study, taskId) {
  $('cue-window').hidden = !study;
  if (!study) return;
  const body = $('window-rows'), links = $('window-replays');
  body.replaceChildren();
  links.replaceChildren();
  const delta = (a, b) => a == null || b == null ? '—' : (b > a ? '+' : '') + sec(b - a);
  let quickerSegment = 0, quickerRace = 0;
  for (const {offset, on, off} of study.pairs) {
    const row = body.insertRow(), race = r => r.completed ? sec(r.raceMs) : '未完赛';
    if (on.segmentMs != null && off.segmentMs != null && off.segmentMs < on.segmentMs) quickerSegment++;
    if (off.completed && on.completed && off.raceMs < on.raceMs) quickerRace++;
    for (const value of [offset, sec(on.segmentMs) + ' / ' + sec(off.segmentMs), delta(on.segmentMs, off.segmentMs),
      (on.segmentCrashes ?? '—') + ' / ' + (off.segmentCrashes ?? '—'), race(on) + ' / ' + race(off),
      on.completed && off.completed ? delta(on.raceMs, off.raceMs) : '—', on.totalCrashes + ' / ' + off.totalCrashes])
      row.insertCell().textContent = value;
    if (on.trace && off.trace) {
      links.append('回看中央起点进入该段时的决策：');
      for (const [label, run] of [['保留提示', on], ['关闭提示', off]]) {
        const link = document.createElement('a');
        link.href = './telemetry.html?' + new URLSearchParams({ task: taskId, study: run.trace, at: run.entryMs, panel: 'policy' }) + '#cue-window';
        link.textContent = label;
        links.append(' ', link);
      }
    }
  }
  $('window-summary').textContent = '关闭提示后，' + quickerSegment + '/' + study.pairs.length +
    ' 个起点的本段用时缩短，' + quickerRace + '/' + study.pairs.length + ' 个起点的完赛用时缩短。表中顺序为保留 / 关闭，负差表示关闭后更快。';
}

function showTail(checkpoint, taskId) {
  const study = checkpoint.cueWindow, on = checkpoint.sectors?.aligned, off = study?.offSplits;
  $('window-tail').hidden = !(off?.arrivalTimes && on?.arrivalTimes);
  if ($('window-tail').hidden) return;
  const body = $('tail-rows');
  body.replaceChildren();
  const total = on.arrivalTimes.length - 1;
  const perLap = total * checkpoint.sectors.perLap / on.splits.length;
  const lapStart = (study.lap - 1) * perLap, start = lapStart + Math.round(perLap * study.endPct / 100);
  const signed = n => (n > 0 ? '+' : '') + sec(n);
  const pairedLink = (tick, label) => {
    const link = document.createElement('a');
    link.href = './paired-replay.html?' + new URLSearchParams({ task: taskId, steps: checkpoint.steps, compare: 'cue-window', progress: tick });
    link.textContent = label;
    return link;
  };
  const a = on.splits.flatMap(s => s.intervals), b = off.splits.flatMap(s => s.intervals);
  a.forEach((base, i) => {
    if (base.tick < start) return;
    const other = b[i], row = body.insertRow();
    const percent = tick => ((tick - lapStart) * 100 / perLap).toFixed(0);
    row.insertCell().append(pairedLink(base.tick, percent(base.tick) + '–' + percent(a[i+1]?.tick ?? total) + '%'));
    const baseMs = base.end - base.start, offMs = other.end - other.start;
    for (const value of [sec(baseMs), sec(offMs), signed(offMs - baseMs), signed(other.end - base.end),
      base.collisions + ' / ' + other.collisions]) row.insertCell().textContent = value;
  });
  const splitDelta = off.arrivalTimes[total] - off.arrivalTimes[start] - (on.arrivalTimes[total] - on.arrivalTimes[start]);
  $('tail-summary').replaceChildren('恢复提示后到终点，局部关闭组用时差 ' + signed(splitDelta) + ' 秒。点击赛段可查看起点的两条走线和车辆状态。', pairedLink(total, '回看终点'));
}

function showCheckpoint(checkpoint, taskId) {
  showTail(checkpoint, taskId);
  showWindow(checkpoint.cueWindow, taskId);
  showSectors(checkpoint.sectors, taskId, checkpoint.steps);
  $('aligned-rule').hidden = !checkpoint.arms.some(arm => arm.trainingArm === 'aligned');
  $('overview').replaceChildren();
  $('arms').replaceChildren(...checkpoint.arms.map((arm, index) => {
    const section = document.createElement('section'), heading = document.createElement('h2');
    const name = evaluationName(arm, index);
    heading.textContent = name;
    section.id = 'arm-' + index;
    const link = document.createElement('a'), summary = $('overview').insertRow();
    link.href = '#' + section.id; link.textContent = name;
    summary.insertCell().append(link);
    const stock = arm.episodes.map(e => e.firstStockMs).filter(Number.isFinite);
    const stockRange = stock.length ? sec(Math.min(...stock)) + '–' + sec(Math.max(...stock)) +
      (stock.length < arm.count ? '（' + stock.length + '/' + arm.count + '）' : '') : '—';
    const showCues = arm.episodes.every(e => Number.isInteger(e.driftCues) && Number.isInteger(e.adoptedDriftCues));
    const cueTotals = showCues ? arm.episodes.reduce((n, e) => n + e.adoptedDriftCues, 0) + ' / ' +
      arm.episodes.reduce((n, e) => n + e.driftCues, 0) : '—';
    for (const value of [arm.completed + ' / ' + arm.count, sec(arm.medianMs), arm.collisions.toFixed(1), stockRange, cueTotals]) summary.insertCell().textContent = value;
    const scroll = document.createElement('div'), table = document.createElement('table');
    scroll.className = 'study-table';
    const head = table.createTHead().insertRow();
    for (const title of ['起点偏移（米）', '结果', '首罐（秒）', '成功放氮', '漂移决策', ...(showCues ? ['采纳 / 漂移提示'] : []), '碰撞', '用时（秒）']) {
      const cell = document.createElement('th'); cell.scope = 'col'; cell.textContent = title; head.append(cell);
    }
    const body = table.createTBody();
    for (const e of arm.episodes) {
      const row = body.insertRow();
      const result = e.completed ? '完赛' : (reasons[e.reason] ?? e.reason) + ' · ' + (e.progress * 100).toFixed(1) + '%';
      for (const value of [e.offset, result, sec(e.firstStockMs), e.activations, e.driftActions,
        ...(showCues ? [e.driftCues == null ? '—' : e.adoptedDriftCues + ' / ' + e.driftCues] : []), e.collisions, sec(e.timeMs)])
        row.insertCell().textContent = value;
      if (e.trace) {
        const link = document.createElement('a');
        const query = new URLSearchParams({ task: taskId, study: e.trace.hash, at: e.trace.at });
        if (e.trace.focus === 'adoption') {
          query.set('source', '1'); query.set('panel', 'policy');
        }
        link.href = './telemetry.html?' + query;
        link.textContent = e.trace.focus === 'adoption' ? '回看首次采纳' : e.completed ? '回看起跑' :
          e.reason === 'stuck' ? '回看卡住前' : '回看结束前';
        link.setAttribute('aria-label', name + '，起点 ' + e.offset + ' 米，' + link.textContent);
        row.cells[1].append(' ', link);
      }
    }
    scroll.append(table); section.append(heading, scroll);
    return section;
  }));
}

try {
  const task = new URLSearchParams(location.search).get('task');
  if (!task) throw new Error('缺少任务编号');
  $('back').href = './?task=' + encodeURIComponent(task) + '&kind=best&panel=policy#race-monitor';
  const response = await fetch('./api/tasks/' + encodeURIComponent(task) + '/driftstudy');
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '实验结果载入失败');
  const checkpoints = data.checkpoints;
  const picker = $('checkpoint');
  checkpoints.forEach((entry, i) => picker.add(new Option(entry.steps.toLocaleString('zh-CN'), String(i))));
  const requested = new URLSearchParams(location.search).get('steps');
  const index = checkpoints.findIndex(c => String(c.steps) === requested);
  picker.selectedIndex = index < 0 ? checkpoints.length - 1 : index;
  picker.onchange = () => showCheckpoint(checkpoints[picker.selectedIndex], task);
  $('status').textContent = '种子 ' + data.seed + ' · 三个固定起点 · 确定性评估';
  picker.onchange();
  $('results').hidden = false;
  const anchor = ['#sectors', '#cue-window'].includes(location.hash) && $(location.hash.slice(1));
  if (anchor && !anchor.hidden) anchor.scrollIntoView();
} catch (error) { $('status').textContent = error.message; }
