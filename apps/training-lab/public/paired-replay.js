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
const names = exitComparison ? ['Baseline Model',isolated?'This Short Brake Only':'Fixed short brake'] : cueComparison ? ['Keep assist group', 'Local disable group'] : ['Same-direction group', ', review segment start point'];
const anchor = cueComparison ? '#cue-window' : '#sectors';
const seconds = ms => (ms / 1000).toFixed(3) + ' s';

async function read(endpoint) {
  const res = await fetch(base + endpoint);
  if (!res.ok) throw new Error('Replay data read failed (HTTP ' + res.status + ')');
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
    step.textContent='Model at '+seconds(d.timeMs)+' Suggested ”'+run.actions[d.action]+'”, executed ”'+
      run.actions[d.appliedAction ?? d.action]+'”. Reward for this step settled at '+seconds(d.endMs)+' .';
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
    summary.textContent='Suggested action probability '+chance(current.probabilities[current.action])+' · Value estimate '+
      current.value.toFixed(3)+' · Step reward '+current.reward.toFixed(3);
    expand();
  };
}

function makePane(name, entry, run) {
  if (entry.impacts) run.countedImpacts = entry.impacts;
  const pane = $('pane').content.firstElementChild.cloneNode(true);
  pane.querySelector('h2').textContent = name;
  const canvas = pane.querySelector('canvas');
  canvas.setAttribute('aria-label', name + 'Driving replay');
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
  decision.setAttribute('aria-label', name + ', view decision for this frame');
  return time => {
    const car = view.paint(track, run, time);
    fields.time.textContent = seconds(time);
    showPolicy(time);
    fields.speed.textContent = car ? Math.round(car.speed) + ' km/h' : '—';
    fields.nitro.textContent = (car?.nitroStock == null ? '—' : car.nitroStock + ' Tank') + ' · ' +
      (car?.nitroCharge == null ? '—' : car.nitroCharge + '%');
    const match = referenceAt(run, time);
    fields.line.textContent = match?.inRange ? match.deviation.toFixed(2) + ' m' : match ? 'Demonstration ended' : '—';
    const index = actionIndexAt(run.controls.samples, exitComparison ? Math.max(0,time-1) : time);
    const action = index >= 0 && run.controls.definitions[run.controls.samples[index][2]];
    fields.keys.textContent = action ? actionKeys(action).map(key => KEY_LABELS[key]).join(' + ') || 'Release' :
      time === run.result.timeMs ? 'Race finished' : '—';
    if (exitComparison && index>=0) {
      const step = run.controls.samples[index];
      fields.proposed.textContent = run.actions[overrides.get(step[0]) ?? step[2]];
    }
    decision.href = detail(time);
    const next = uses[atTime(uses, time, 'timeMs') + 1];
    nextUse.hidden = !next;
    if (next) {
      nextUse.textContent = 'Replay next nitro release · ' + seconds(next.timeMs);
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
  $('interval-title').textContent = 'Lap ' + (lap + 1) + ' , side-by-side review ' + percent(base[0].tick) + '–' + percent(endTick) + '% Action comparison';
  let largest = 0, slowest = '';
  base.forEach((route, i) => {
    const aligned = other[i], row = body.insertRow();
    const span = percent(route.tick) + '–' + percent(base[i + 1]?.tick ?? endTick) + '%';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = span;
    button.setAttribute('aria-label', 'Replay frame ' + (lap + 1) + ' , side-by-side review ' + span + ' Start Point');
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
        review.setAttribute('aria-label', names[lane] + ' ' + span + ', replay collision');
        review.onclick = () => showImpacts(lane, interval);
        collisions.append(review);
      } else collisions.append(String(interval.collisions));
    });
    for (const value of [pair('activations', String),
      aligned.cues == null ? '—' : aligned.adopted + ' / ' + aligned.cues]) row.insertCell().textContent = value;
  });
  $('interval-summary').textContent = (largest ? names[1] + 'Within ' + slowest + ' Max delay, slow ' + seconds(largest) +
    '.' : names[1] + 'Consistent or faster in all sub-segments.') + 'Brake, drift key, collision, and nitro release sorted by' + names.join(' / ') + '.';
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
    picker.add(new Option(names[event.lane] + ' · Round ' + (lap + 1) + ' Lap approx ' + position + '% · ' + seconds(event.timeMs), i));
    if (Math.abs(event.tick - tick) < Math.abs(events[nearest].tick - tick)) nearest = i;
  });
  picker.selectedIndex = nearest;
  picker.onchange = () => {
    const { lane, timeMs, count, tick } = events[picker.selectedIndex];
    const run = runs[lane], body = $('impact-rows');
    body.replaceChildren();
    $('impact-summary').textContent = names[lane] + 'Within ' + seconds(timeMs) + ' This physics frame added ' + count +
      ' collisions. Click race time to open replay for this frame.';
    const d = run.decisions?.[atTime(run.decisions, timeMs - 1, 'timeMs')];
    if (d?.endMs >= timeMs && Number.isFinite(d.rewardParts?.collision)) {
      const link = document.createElement('a');
      link.href = './telemetry.html?' + new URLSearchParams({ task, study: entries[lane].hash, at: d.timeMs, panel: 'rewards' }) + anchor;
      link.textContent = 'View collision reward for this decision (' + d.rewardParts.collision + ')';
      $('impact-summary').append(' ', link, '.');
    }
    const samples = run.controls.samples, active = actionIndexAt(samples, timeMs - 1);
    if (active >= 0) {
      let first = active;
      while (first > 0 && samples[first - 1][2] === samples[active][2] && samples[first - 1][1] === samples[first][0]) first--;
      const action = run.controls.definitions[samples[active][2]], start = samples[first][0];
      const before = referenceAt(run, start);
      $('impact-summary').append(' ” of collision frames has been continuously executed for' + (actionKeys(action).map(k => KEY_LABELS[k]).join(' + ') || 'Release') +
        ', horizontal speed at start ' + seconds(timeMs - start) + (before?.sampleTime === start ? 'Replay next nitro stock · ' +
          before.actualSpeed.toFixed(1) + ' km/h.' : '.'));
    }
    const nextStock = run.nitroInventory?.find((sample, i, all) => sample[0] >= timeMs && i > 0 && sample[1] > all[i-1][1]);
    if (nextStock) {
      const link = document.createElement('a');
      link.href = './telemetry.html?' + new URLSearchParams({ task, study: entries[lane].hash, at: nextStock[0], panel: 'policy' }) + anchor;
      link.textContent = 'Replay ' + seconds(nextStock[0]);
      $('impact-summary').append(' ', link, '.');
    }
    const otherLane = 1 - lane, other = runs[otherLane], otherTime = entries[otherLane].arrivalTimes[tick];
    const match = referenceAt(other, otherTime);
    const stock = other.nitroInventory?.[atTime(other.nitroInventory, otherTime)];
    if (match?.sampleTime === otherTime && stock) {
      const link = document.createElement('a');
      link.href = './telemetry.html?' + new URLSearchParams({ task, study: entries[otherLane].hash, at: otherTime, panel: 'policy' }) + anchor;
      link.textContent = 'first arrival at the same progress mark' + names[otherLane] + 'Horizontal speed here';
      $('impact-summary').append(' ' + names[otherLane] + 'km/h, stock ' + match.actualSpeed.toFixed(1) +
        ' cans, charge ' + stock[1] + ' The planar distance between the current frames of the two cars ' + stock[2] + '%.', link);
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
      row.insertCell().textContent = offset === 0 ? 'Collision frame' : String(offset > 0 ? '+' + offset : offset);
      if (offset === 0) row.className = 'impact-frame';
      const link = document.createElement('a');
      link.href = './telemetry.html?' + new URLSearchParams({ task, study: entries[lane].hash, at, panel: 'policy' }) + anchor;
      link.textContent = (at / 1000).toFixed(3);
      row.insertCell().append(link);
      for (const v of [sample?.sampleTime === at ? sample.actualSpeed.toFixed(1) : '—',
        action ? actionKeys(action).map(k => KEY_LABELS[k]).join(' + ') || 'Release' : '—',
        inventory ? inventory[1] + ' Tank' : '—', inventory ? inventory[2] + '%' : '—']) row.insertCell().textContent = v;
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
  $('separation').textContent = 'Please open the comparative replay from the segment table in the experiment report. ' + Math.hypot(a[1] - b[1], a[2] - b[2]).toFixed(2) + ' m';
}

async function loadDriftStudy() {
  if (!task || !steps) throw new Error('No replay aligned with track position for this training step count.');
  $('back').href = './drift-study.html?' + new URLSearchParams({ task, steps }) + anchor;
  const report = await read('driftstudy');
  const checkpoint = report.checkpoints.find(c => String(c.steps) === steps);
  const sectors = checkpoint?.sectors;
  const entries = cueComparison ? [sectors?.aligned, checkpoint?.cueWindow?.offSplits] : [sectors?.route, sectors?.aligned];
  if (report.taskId !== task || entries.some(e => !e?.arrivalTimes))
    throw new Error('Replay time inconsistent with segment record.');
  const total = entries[0].arrivalTimes.length - 1, count = entries[0].splits.length;
  const perSector = total / count, perLap = perSector * sectors.perLap;
  const runs = await Promise.all(entries.map(e => read('studyreplay?trace=' + encodeURIComponent(e.hash))));
  if (!Number.isInteger(perSector) || perSector < 1 || runs[0].signature.trackId !== runs[1].signature.trackId ||
      entries.some(({arrivalTimes: times, splits}, i) => times.length !== total + 1 || times[0] !== 0 ||
        times.at(-1) !== runs[i].result.timeMs || splits.length !== count ||
        times.some((v, j) => !Number.isSafeInteger(v) || (j && v < times[j-1])) ||
        splits.some((s, j) => s.start !== times[j * perSector] || s.end !== times[(j + 1) * perSector])))
    throw new Error('Please select start point and lap from the collision comparison page.');
  return { entries, runs, perLap, perSector, count, checkpoint, sectors };
}

async function loadExit() {
  if (!task) throw Error('No saved exit-corner replay for this start point and lap.');
  const report = await read('exceedcollisions');
  const matchingStart = r=>String(r.offset)===query.get('start');
  const example = report.braking?.lapValidation?.examples?.find(matchingStart);
  const race = example ?? report.braking?.races.find(matchingStart);
  const w = race?.exits?.find(w=>String(w.index)===query.get('point') && String(w.lap)===query.get('lap'));
  if (!w) throw Error('No independent short brake comparison for this pass.');
  if (isolated && !w.isolated) throw Error('Compare replays with short brake every lap');
  const point = report.braking.points[w.index], lanes = [w.original,isolated?w.isolated:w.adjusted];
  if (w.isolated) {
    const switcher = $('exit-switch'), url = new URL(location.href);
    if (isolated) url.searchParams.delete('brake'); else url.searchParams.set('brake','once');
    url.searchParams.delete('ms');
    switcher.href=url; switcher.hidden=false;
    switcher.textContent=isolated?'Compare replays with short brake only on this pass':'Distance inconsistent with physics frame record.';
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
    throw Error('Distance and physics frame mismatch.');
  const site = race.sections?.find(s=>s.lap===w.lap && s.lap+','+s.section===query.get('site'));
  const params = new URLSearchParams({task,start:race.offset,site:w.lap+','+(site?.section ?? point.section)});
  $('back').href='./exceed-collisions.html?'+params+'#race-impact';
  $('back').textContent='Return to Lap Trace';
  if (example) {
    $('back').href='./exceed-collisions.html?'+new URLSearchParams({task,arm:isolated?'second':'both'})+'#lap-validation';
    $('back').textContent='Return to New Start Validation';
  }
  $('title').textContent='Segment '+point.section+(throughFinish?' Exit Corner to Finish Comparison':' Exit Corner Replay Comparison');
  $('path-caption').textContent='Actual Trace within 20m Before and After Current Position';
  $('sector-label').textContent='Jump to Position';
  return { entries,runs,window:w,point,throughFinish,offset:race.offset,trainingSteps:report.steps };
}

async function player() {
  const {entries,runs,perLap,perSector,count,checkpoint,sectors,window:w,point,throughFinish,offset,trainingSteps} =
    exitComparison ? await loadExit() : await loadDriftStudy();
  const total = entries[0].arrivalTimes.length-1;
  const paints = entries.map((e, i) => makePane(exitComparison ? names[i] : cueComparison ? ['Retain Same-Direction Drift Hint', 'Disable Hint Only Between 80%-85% of Lap 2'][i] : ['Route guidance', 'Same-direction drift guidance'][i], e, runs[i]));
  $('time-a').textContent = names[0] + 'Review first adoption';
  $('time-b').textContent = names[1] + 'Review first adoption';
  $('cue-b').textContent = names[1] + 'Time (sec)';
  $('legend-a').textContent = names[0];
  $('legend-b').textContent = names[1];
  if (cueComparison) { $('back').textContent = 'Return to Hint Switch Experiment'; $('title').textContent = 'Drift Hint Switch Replay Comparison'; }
  const slider = $('progress'), selector = $('sector'), button = $('play');
  slider.max = total;
  const requested = Number(query.get('progress'));
  slider.value = Number.isSafeInteger(requested) ? Math.max(0, Math.min(total, requested)) : 0;
  if (w) {
    for (const d of [...new Set([w.from,0,25,50,75,100,w.to])].filter(d=>d>=w.from && d<=w.to))
      selector.add(new Option(d===w.to && throughFinish ? d+' m · Measurement Zone End' : d+' m',d-w.from));
    if (throughFinish) {
      for (let meters=Math.ceil(w.to/100)*100;meters<w.from+total;meters+=100)
        selector.add(new Option(meters+' m',meters-w.from));
      selector.add(new Option('Race End',total));
    }
  } else {
  for (let i = 0; i < count; i++) selector.add(new Option('Lap ' + (Math.floor(i / sectors.perLap) + 1) +
    ' , side-by-side review ' + (i % sectors.perLap * 100 / sectors.perLap) + '%', i * perSector));
  selector.add(new Option('Finish', total));
  }
  const clockMode = $('play-clock');
  clockMode.add(new Option(names[0] + 'Original Speed', 'left'));
  clockMode.add(new Option(names[1] + 'Original Speed', 'right'));
  clockMode.add(new Option('Constant Speed by Distance', 'distance'));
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
      $('status').textContent = trainingSteps+' Step · '+offset+' m Start · Lap '+w.lap+' .'+(isolated?'Both cars’ posture frame-by-frame consistent until this short brake.':'Fixed short brake group executes short brake each lap upon crossing trigger line.')+'Both cars align to physical frames of first pass per meter.'+
        (leader()===null?'Mute, advance 25m per second.':names[leader()]+'Play at original speed with sound, other side interpolates between adjacent mileage.');
      return;
    }
    $('status').textContent = Number(steps).toLocaleString('en-US') + ' Step · Center Start.' + (leader() === null
      ? 'Mute playback, advance 2% of lap per second, display first arrival footage for corresponding progress on both sides.'
      : names[leader()] + 'Play at race original speed, sound from that car. Other side aligns via interpolation of first pass time per 0.1% lap length.');
  }
  await import('./race-assets/sound.js').then(({ createRaceAudio }) => {
    audio = createRaceAudio($('sound'), message => { $('sound-error').textContent = message; $('sound-error').hidden = false; });
    modeControls();
  }).catch(() => { $('sound-error').textContent = 'Game sound unavailable'; $('sound-error').hidden = false; });
  function render() {
    const tick = slider.valueAsNumber;
    const lapStart = w ? 0 : Math.floor(Math.min(tick, total - 1) / perLap) * perLap;
    const pos = w ? (throughFinish && tick===total?'Race End':(tick+w.from)+' m') : 'Lap ' + (lapStart / perLap + 1) + ' , side-by-side review ' + ((tick - lapStart) * 100 / perLap).toFixed(1) + '%';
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
    $('delta').textContent = names[1] + 'Cumulative Time Difference ' + (aligned > route ? '+' : '') + seconds(aligned - route);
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
    button.textContent = 'Play';
    audio?.(null, '', 0, false);
  }
  function pause() { stop(); remember(); }
  async function play(clipEnd) {
    if (slider.valueAsNumber === total && clipEnd===undefined) seek(0);
    const i = leader(), initial = slider.valueAsNumber;
    if (i !== null && audio) {
      const request = ++playRequest;
      preparing = true;
      button.textContent = 'Cancel Ready';
      await audio.prepare(runs[i].signature.trackId, runs[i].signature.vehicleId);
      if (request !== playRequest) return;
      preparing = false;
    }
    const startTime = performance.now();
    const initialMs = i === null ? 0 : clocks[i];
    button.textContent = 'PAUSE';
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
      clip.textContent='Play 1 second Before and After';
      clip.setAttribute('aria-label',jump.textContent+', Play 1 second Before and After Collision');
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
      $('finish-summary').textContent='After calibration '+w.to+' m to Race End,'+names[0]+'Collisions '+counts[0]+' times,'+names[1]+'Collisions '+counts[1]+' times.';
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
    $('exit-summary').textContent = w.from+' to +'+w.to+' m, two groups count separately '+totals.join(' / ')+' Collisions.'+
      (totals.some(n=>n>0) ? 'Click Race Time to Locate Collision. Key is input that generated the physical frame.':'');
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
