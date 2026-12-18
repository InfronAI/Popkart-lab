export { networkProbabilities } from './controls.js';
import { atTime, networkProbabilities, policyNames } from './controls.js';
import { referenceAt } from './reference-map.js';
import { driveCueTimes, dualStageAt, dualWindowSample, effectTimeline } from './telemetry-scene.js';

const fmt = (n, digits = 3) => Number.isFinite(n) ? n.toFixed(digits) : '—';
const inputs = [
  'Speed / 100 m/s',
  'Lateral speed / 30 m/s',
  'Yaw rate / 3',
  'Nitro charge ratio',
  'Nitro stock / 3',
  'Drift status',
  'Segment progress',
  'Lap ratio',
  ...[8, 20, 40, 75, 120].flatMap((m) => [m + ' m lateral', m + ' m Forward']),
  ...[-1.3, -0.8, -0.4, 0, 0.4, 0.8, 1.3].map((a) => a + ' rad Wall Dist / 45 m'),
  'Left Grounded',
  'Center Grounded',
  'Right Grounded',
  'EX Energy Ratio', 'EX Ready', 'EX Accelerating', 'Demo Release Pos', 'Demo Pre-Release Energy Ratio',
];
const groups = { 0: 'Vehicle State', 8: 'Route Forward View', 18: 'Wall Distance Ray', 25: 'Ground Detection' };
const rewards = [
  ['progress', 'Track Progress', 'Progress Change Per Step Limited to ±15 m, then multiplied by Progress Weight'],
  ['time', 'Time Per Step', 'Deduct 0.006 Per Decision Executed'],
  ['collision', 'Collisions', 'New Collisions × Collision Penalty'],
  ['referenceLine', 'Reference Route Deviation', 'Deduct points by meters from reference line, error up to 20 m'],
  ['referenceSpeed', 'Reference Speed Deviation', 'Deduct points by horizontal speed difference from reference point, error up to 100 m/s'],
  ['terminal', 'Round End', 'Finish +20, Other Terminate -5'],
];
export { rewards as rewardDimensions, rewardText };
const optionalRewards = new Set(['referenceLine', 'referenceSpeed']);
const signedReward = n => Number.isFinite(n) ? (n > 0 ? '+' : '') + fmt(n, 4) : '—';
const rewardText = (parts, key) => parts?.[key] === null ? 'Not Counted' : signedReward(parts?.[key]);

// Older traces store the signed contribution but not the raw measurement. In
// that case only the capped, scoring quantity can be recovered from the weight.
export function rewardCalculations(decision, config, match) {
  const parts = decision?.rewardParts, weight = config?.imitationWeight;
  const progress = config?.progressReward, penalty = config?.collisionPenalty;
  const number = value => String(Number(value.toFixed(4)));
  const text = {};
  if (Number.isFinite(progress)) {
    text.progress = 'Progress Limit ±15 m, then multiplied by ' + progress;
    if (progress > 0 && Number.isFinite(parts?.progress))
      text.progress = 'Scoring Progress ' + number(parts.progress / progress) + ' m × ' + progress + '(Limit ±15 m)';
  }
  if (Number.isFinite(penalty)) {
    const count = -parts?.collision / penalty;
    text.collision = penalty === 0 ? '0 points per collision' : 'Deduct per collision ' + penalty + ' points';
    if (Number.isFinite(parts?.collision) && Number.isFinite(count) && Math.abs(count - Math.round(count)) < 1e-8)
      text.collision = 'New ' + Math.round(count) + ' times × (−' + penalty + ')';
  }
  function referenceTerm(key, measured, cap, divisor, factor, unit) {
    const multiplier = factor === 1 ? '' : ' × 0.25';
    const weightLabel = Number.isFinite(weight) ? String(weight) : 'Imitation Weight';
    const rule = '−' + weightLabel + multiplier + ' × Scoring deviation / ' + divisor;
    if (parts?.[key] === null) return 'Demo Reward Not Counted This Step';
    if (!Number.isFinite(parts?.[key]) || !Number.isFinite(weight)) return rule + '(Limit ' + cap + ' ' + unit + ')';
    const exact = match?.inRange && match.sampleTime === decision.endMs && Number.isFinite(measured) &&
      Math.abs(parts[key] + weight * factor * Math.min(cap, measured) / divisor) < 1e-9;
    if (!exact && weight === 0) return 'Imitation Weight is 0';
    const value = exact ? measured : -parts[key] * divisor / (weight * factor);
    const amount = exact && value > cap ? number(value) + ' → ' + cap : number(value);
    return (exact ? 'Measured deviation ' : 'Scoring deviation ') + amount + ' ' + unit + ', −' + weightLabel + multiplier +
      ' × ' + number(Math.min(cap, value)) + ' / ' + divisor;
  }
  text.referenceLine = referenceTerm('referenceLine', match?.deviation, 20, 5, 1, 'm');
  const speedError = match ? Math.abs(match.actualSpeed - match.referenceSpeed) / 3.6 : undefined;
  text.referenceSpeed = referenceTerm('referenceSpeed', speedError, 100, 50, 0.25, 'm/s');
  if (parts?.terminal === 20) text.terminal = 'Finish This Step, +20';
  else if (parts?.terminal === -5) text.terminal = 'Incomplete run. Deduct 5 points';
  else if (parts?.terminal === 0) text.terminal = 'Not Terminated This Step, Count 0 (Finish +20, Other Terminate -5)';
  return text;
}

export function summarizeRewards(run, live = false) {
  const rows = run?.decisions ?? [], result = run?.result;
  const whole = !live && !!result && (!rows.length || (rows.length === result.steps &&
    rows[0].timeMs === 0 && rows.at(-1).endMs === result.timeMs &&
    rows.every((row, i) => row.endMs > row.timeMs && (!i || row.timeMs === rows[i - 1].endMs))));
  const sums = Object.fromEntries(rewards.map(([key]) => [key, null]));
  let checked = 0, recordedTotal = 0;
  for (const { reward, rewardParts } of rows) {
    recordedTotal += Number.isFinite(reward) ? reward : NaN;
    if (!rewardParts || !Number.isFinite(reward)) continue;
    let stepTotal = 0;
    for (const [key] of rewards) {
      const n = rewardParts[key];
      if (Number.isFinite(n)) stepTotal += n;
      else if (n !== null || !optionalRewards.has(key)) stepTotal = NaN;
    }
    if (!(Math.abs(stepTotal - reward) <= 1e-8)) continue;
    checked++;
    for (const [key] of rewards) {
      const n = rewardParts[key];
      if (n !== null) sums[key] = (sums[key] ?? 0) + n;
    }
  }
  const total = whole && Number.isFinite(result.reward) ? result.reward :
    rows.length && Number.isFinite(recordedTotal) ? recordedTotal : null;
  const matches = total !== null && Math.abs(recordedTotal - total) <= 1e-8 * Math.max(1, Math.abs(total));
  const parts = rows.length && checked === rows.length && matches ? sums : null;
  return { whole, parts, total, checked, count: rows.length };
}
export function el(tag, cls, t) {
  const node = document.createElement(tag);
  node.className = cls;
  if (t !== undefined) node.textContent = t;
  return node;
}

function fillEventPicker(picker, run) {
  picker.hidden = true;
  picker.replaceChildren(new Option('Locating Replay Event…', ''));
  if (!run) return;
  const cues = driveCueTimes(run);
  const hasInventory = run.nitroInventory?.length || run.columns?.includes('nitroStock');
  const penalties = (run.decisions ?? []).filter(d => d.rewardParts?.collision < 0).map(d => d.timeMs);
  const stages = effectTimeline(run)?.dualStages ?? [];
  const starts = kind => stages.filter(([, stage]) => stage?.kind === kind).map(([time]) => time);
  const comparison = run.referenceComparison;
  const widest = comparison && comparison.hash === run.signature?.referenceHash
    ? comparison.samples.reduce((best, row) => row[5] && (!best || row[3] > best[3]) ? row : best, null) : null;
  const groups = [
    ['Last Valid Push', run.result?.reason === 'stuck' && Number.isFinite(run.run?.lastProgressAt) ? [run.run.lastProgressAt] : []],
    ['Max Demo Line Deviation', widest ? [widest[0]] : []],
    ['EX Acceleration Active', (effectTimeline(run)?.exceed ?? []).filter(([, active]) => active).map(([ms]) => ms)],
    ['Drift Start', cues.drifts], ['Nitro In-Tank', cues.stockGains],
    hasInventory ? ['Nitro Tank Deducted', cues.nitro] : ['Boost Start', effectTimeline(run)?.nitro ?? []],
    ['Dual Boost Ready Window', starts('ready')], ['Dual Boost Activate', starts('dual')],
    ['Ready End Not Activated', (effectTimeline(run)?.missedDual ?? []).map(([t]) => t)],
    ['Vehicle Grounded', (run.landingContacts ?? []).map(([time]) => time)],
    ['Collision Penalty Decision', penalties, 'reward-tab'],
  ];
  for (const [label, times, panel] of groups) {
    if (!times.length) continue;
    const group = document.createElement('optgroup');
    group.label = label + ' · ' + times.length + ' times';
    for (const ms of times) {
      const seconds = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
      const option = new Option(label + ' · ' + Math.floor(ms / 60000) + ':' + seconds, String(ms));
      if (panel) option.dataset.panel = panel;
      group.append(option);
    }
    picker.append(group);
    picker.hidden = false;
  }
}

export function dualWindowFeedback(run, stage, time) {
  const reading = dualWindowSample(run, stage, time);
  if (!reading) return '';
  const { row, previous, minSpeed } = reading;
  const [, remaining, speed, state, code, releasedAt] = row;
  const parts = [];
  if (stage.kind === 'ready') parts.push('Window remaining ' + remaining + ' ms');
  if (stage.kind === 'missed') {
    if (Number.isFinite(releasedAt)) parts.push((releasedAt / 1000).toFixed(3) + ' seconds throttle release, abort boost');
    else if ((state === 3 || state === 4) && code === 4 && speed < minSpeed) parts.push('Speed below transition threshold');
    else if (code === 3) parts.push('Transition Time Limit Exceeded');
    if (previous) parts.push('Previous physics frame window remaining ' + previous[1] + ' ms');
  }
  parts.push('Judged speed ' + speed.toFixed(1) + ' km/h, threshold ' + minSpeed + ' km/h');
  return parts.join(' · ');
}

function boostDecisionTime(run, ignition) {
  if (ignition == null) return null;
  const commands = run.controls?.commands;
  // The command is issued before the physics tick that first shows the nitro.
  const beforeTick = ignition - 16;
  for (let i = atTime(commands, beforeTick, 'timeMs'); i >= 0 && commands[i].timeMs === beforeTick; i--) {
    const c = commands[i];
    if (c.kind !== 'use-item-or-booster' || !Number.isInteger(c.stockBefore) ||
        !Number.isInteger(c.stockAfter) || c.stockBefore <= c.stockAfter) continue;
    const decision = run.decisions?.[atTime(run.decisions, c.timeMs, 'timeMs')];
    if (decision?.timeMs === c.timeMs && run.controls.definitions?.[decision.action]?.boost) return decision.timeMs;
  }
  return null;
}

export function decisionFeedback(run, decision, clock) {
  if (!decision) return '';
  const action = run.controls?.definitions?.[decision.action];
  if (action?.exceed) {
    const pose = run.poses?.[atTime(run.poses, clock)];
    const status = pose?.[0] > decision.timeMs && (pose[8] & 32768) ? 'EX Active' : 'EX Selected';
    const cue = decision.exceedHintRate === 0 ? ' · EX Pos Hint Off' : '';
    return status + ' · Energy at Decision ' + fmt(decision.observation[28] * 100, 1) + '%' + cue;
  }
  if (action?.boost) {
    const commands = run.controls.commands;
    for (let i = atTime(commands, decision.timeMs, 'timeMs'); i >= 0 && commands[i].timeMs === decision.timeMs; i--) {
      const { kind, stockBefore, stockAfter } = commands[i];
      if (kind !== 'use-item-or-booster') continue;
      if (!Number.isInteger(stockBefore) || !Number.isInteger(stockAfter)) return 'Nitro Release Command Issued · Missing Tank Deduction Record';
      if (stockAfter < stockBefore) {
        if (clock < decision.timeMs + 16) return 'Nitro Release Command Issued · Stock before command ' + stockBefore + ' can';
        return 'Nitro Released Tank Deducted · Stock ' + stockBefore + ' → ' + stockAfter;
      }
      return stockBefore === 0 ? 'Empty can attempt · Stock at Command Time is 0' : 'Instruction not consumed · Stock ' + stockBefore;
    }
    return 'Nitro release selected · Missing instruction';
  }
  const pose = run.poses?.[atTime(run.poses, clock)];
  if (!action?.drift) return action && pose?.[0] >= decision.timeMs && (pose[8] & 128)
    ? 'Drifting · No drift selected this step' : '';
  const first = run.nitroInventory?.[atTime(run.nitroInventory, decision.timeMs)];
  const now = run.nitroInventory?.[atTime(run.nitroInventory, clock)];
  const state = !pose || pose[0] < decision.timeMs || !Number.isInteger(pose[8]) ? 'Pose missing for this step' :
    pose[8] & 128 ? 'Drifting' : pose[0] === decision.timeMs ? 'Waiting for physics feedback this step' : 'Not currently in drift';
  return Number.isFinite(first?.[2]) && Number.isFinite(now?.[2])
    ? state + ' · Nitro charge this step ' + first[2] + '% → ' + now[2] + '%' : state;
}

export function policyOrigin(task) {
  if (!task) return '—';
  if (task.parentId) return 'Inherit from ”' + (task.parentName || task.parentId) + '”' +
    (task.parentCheckpoint === 'best' ? 'Best' : 'Recent') + 'Checkpoint';
  if (task.initialPolicy === 'imported') return task.importedTraining
    ? 'Import model · ' + task.importedTraining : 'Load weights from model file';
  if (task.initialPolicy === 'seeded' && task.exceedImitation) {
    const s = task.exceedImitation;
    return 'Random initialization · Seed ' + task.config.seed + ' · Demonstration release sample ' + s.releaseLabels +
      ' samples, other ready samples ' + s.otherReadyLabels + ' samples, EX output imitation update ' + s.batches + ' Batch';
  }
  if (task.initialPolicy === 'seeded') return 'Random initialization · Seed ' + task.config.seed;
  return 'Old task did not record initialization source';
}

export function createDecisionPanel(root, onSeek, { stepButtons = true } = {}) {
  root.innerHTML = `          <div class="panelhead">
            <h2>Decision parameters</h2>
            <span class="meta" id="strategy">—</span>
          </div>
          <div class="decision-body">
            <select id="event-picker" aria-label="Locate decision by replay event" hidden></select>
            <p id="decision-time" class="decision-time"></p>
            <div class="tracked">
              <div><label>Execute action</label><strong id="action">—</strong></div>
              <div><label>Selection probability</label><b id="prob">—</b></div>
            </div>
            <p id="action-feedback" class="decision-time" hidden></p>
            <div id="dual-stage-review" hidden><p id="dual-stage-times" class="decision-time"></p>
              <p id="dual-window-feedback" class="decision-time" hidden></p>
              <button id="dual-stage-origin" type="button" class="button small" hidden>Review nitro release decision for this charge</button></div>
            <div class="tabs" role="group" aria-label="Decision data">
              <button id="out-tab" aria-pressed="true">Action distribution</button
              ><button id="in-tab" aria-pressed="false">Observation input · 28</button>
              <button id="reward-tab" aria-pressed="false">Reward details</button>
              <button id="policy-tab" aria-pressed="false">Policy source</button>
            </div>
            <div class="decision-scroll" tabindex="0" aria-label="Decision parameter list">
              <div id="outputs"></div>
              <div id="inputs" hidden></div>
              <div id="reward-parts" hidden><p id="reward-notice" class="decision-time" hidden></p></div>
              <div id="policy-info" hidden>
                <p id="policy-shape"></p><p id="ex-cue-reading" hidden></p>
                <dl><dt>Task initial policy</dt><dd id="policy-origin"></dd></dl>
                <a id="ex-collision-link" hidden>View collision segments and EX operation comparison ↗</a>
                <details id="ex-evaluation" hidden><summary>No EX hint evaluation</summary>
                  <table><thead><tr><th>Start offset</th><th>Finish time</th><th>Collisions</th><th>EX active</th></tr></thead><tbody id="ex-eval-rows"></tbody></table>
                </details>
                <details id="first-training"><summary>First training decision</summary><p id="first-source"></p>
                  <dl id="first-readings"><dt>Route guidance suggestion</dt><dd id="first-guide"></dd>
                    <dt>Sample execution action</dt><dd id="first-action"></dd>
                    <dt>First step total reward</dt><dd id="first-reward"></dd>
                    <dt>Reference route deviation term</dt><dd id="first-line"></dd>
                    <dt>Reference speed deviation term</dt><dd id="first-speed"></dd></dl></details>
                <details id="first-drift" hidden><summary>First drift sample</summary>
                  <p id="drift-practice-source"></p>
                  <dl><dt>First drift selection</dt><dd id="drift-practice-total"></dd>
                    <dt>Demonstration lights up Shift</dt><dd id="drift-practice-matches"></dd>
                    <dt>Drift decision at light up</dt><dd id="drift-practice-samples"></dd>
                    <dt>Total probability of left and right drift at light up</dt><dd id="drift-practice-chance"></dd></dl></details>
                <a id="drift-study-link" hidden>View drift guidance comparison experiment ↗</a>
                <dl><dt>Current decision guidance</dt><dd id="policy-guide"></dd>
                  <dt>Suggested action probability</dt><dd id="policy-chance"></dd>
                  <dt>Network preferred action</dt><dd id="policy-choice"></dd></dl>
                <div id="policy-reference" hidden>
                  <dl><dt>Training demonstration</dt><dd><a id="policy-reference-link"></a><span id="policy-reference-missing"></span></dd>
                    <dt>Recent evaluation trajectory deviation</dt><dd id="policy-deviation"></dd></dl>
                  <p>Demonstration provides forward route points. PPO calculates reference reward based on trajectory deviation and speed difference.</p>
                </div>
              </div>
            </div>
            <div class="smallstats">
              <div><label>Value V(s)</label><b id="value">—</b></div>
              <div><label>Single step reward</label><b id="reward">—</b></div>
              <div><label>Policy entropy (nat)</label><b id="entropy">—</b></div>
            </div>
          </div>
`;
  const $ = id => root.querySelector('#' + id);
  const review = $('dual-stage-review'), originButton = $('dual-stage-origin');
  let reviewedStage, reviewedRun, reviewedLive, originTime;
  originButton.onclick = () => { if (originTime != null) onSeek(originTime); };
  const picker = $('event-picker');
  picker.onchange = () => {
    const option = picker.selectedOptions[0];
    if (!option?.value) return;
    onSeek(Number(option.value));
    if (option.dataset.panel) selectTab(option.dataset.panel);
  };
  const show = (id, value) => { $(id).textContent = value; };
  const oh = el('div', 'dist-row tablehead');
  for (const label of ['Action', '', 'Probability', 'Logit']) oh.append(el('span', 'num', label));
  $('outputs').append(oh);
  const bars = Array.from({ length: policyNames.length }, () => {
    const row = el('div', 'dist-row'),
      name = el('span', 'action-name'),
      bar = el('span', 'bar'),
      fill = el('i', ''),
      percent = el('span', 'num percent'),
      logit = el('span', 'num');
    bar.append(fill);
    row.append(name, bar, percent, logit);
    $('outputs').append(row);
    return { row, name, fill, percent, logit };
  });
  const obsCells = inputs.map((name, i) => {
    if (groups[i]) $('inputs').append(el('div', 'group-label', groups[i]));
    const row = el('div', 'obs'),
      v = el('span', 'num');
    row.append(el('span', '', name), v);
    $('inputs').append(row);
    return v;
  });
  const rewardTable = document.createElement('table');
  rewardTable.setAttribute('aria-label', 'Reward contribution per dimension');
  $('reward-parts').append(rewardTable);
  const head = rewardTable.createTHead().insertRow();
  const titles = ['Reward dimension', 'This step', 'Full game'].map(title => {
    const th = el('th', '', title);
    th.scope = 'col'; head.append(th);
    return th;
  });
  const sumLabel = titles[2], body = rewardTable.createTBody();
  const rewardCells = rewards.map(([key, name, meaning]) => {
    const row = body.insertRow(), label = el('th', '');
    label.scope = 'row'; row.append(label);
    const calculation = el('small', '', meaning);
    calculation.title = meaning;
    label.append(el('span', '', name), document.createElement('br'), calculation);
    return { key, meaning, calculation, value: row.insertCell(), sum: row.insertCell() };
  });
  const foot = rewardTable.createTFoot().insertRow(), totalLabel = el('th', '', 'Total reward');
  totalLabel.scope = 'row'; foot.append(totalLabel);
  const stepTotal = foot.insertCell(), runTotal = foot.insertCell();
  let summary;
  const tabs = { 'out-tab': 'outputs', 'in-tab': 'inputs', 'reward-tab': 'reward-parts', 'policy-tab': 'policy-info' };
  function selectTab(active) {
    for (const [id, panel] of Object.entries(tabs)) {
      $(panel).hidden = id !== active;
      $(id).setAttribute('aria-pressed', String(id === active));
    }
    root.querySelector('.decision-scroll').scrollTop = 0;
  }
  for (const id of Object.keys(tabs)) $(id).onclick = () => selectTab(id);
  const requestedPanel = new URLSearchParams(location.search).get('panel');
  if (requestedPanel === 'rewards') selectTab('reward-tab');
  if (requestedPanel === 'policy' || requestedPanel === 'first') selectTab('policy-tab');
  if (requestedPanel === 'first') $('first-training').open = true;

  let lastDecision, lastRun, lastId, lastLive, lastEnd, lastTask, steps, previous, next, currentIndex, currentRows;
  if (onSeek && stepButtons) {
    steps = el('div', 'decision-steps');
    previous = el('button', 'button small', 'Previous decision');
    next = el('button', 'button small', 'Next decision');
    previous.onclick = () => onSeek(currentRows[currentIndex - 1].timeMs);
    next.onclick = () => onSeek(currentRows[currentIndex + 1].timeMs);
    steps.append(previous, next); root.append(steps);
  }
  let lastReference;
  return (run, clock, live, task, reference) => {
    if (picker.selectedIndex > 0 && Number(picker.value) !== clock) picker.selectedIndex = 0;
    const samples = run?.controls?.samples,
      op = samples?.[atTime(samples, clock)],
      traces = run?.decisions || [],
      index = atTime(traces, clock, 'timeMs'),
      d0 = traces[index];
    const d = d0 && (clock < d0.endMs || (clock === d0.endMs && clock === run?.result?.timeMs)) ? d0 : null;
    const ended = !!d && !live && clock === d.endMs;
    const id = d?.action ?? (op && clock < op[1] ? op[2] : undefined),
      actionNames = run?.actions || policyNames.slice(0, task?.config?.exceedPolicy ? 15 : 12);
    const hasEx = run ? run.signature?.action === 'kart-ex-15-v1' : !!task?.config?.exceedPolicy;
    const obsCount = hasEx ? 33 : 28;
    show('in-tab', 'Observation input · ' + obsCount);
    show('policy-shape', 'Actor–Critic.' + obsCount + ' Observations pass through two layers of 32-unit tanh networks, outputting ' +
      (hasEx ? 15 : 12) + ' scores for actions and a state value.' +
      (hasEx ? 'When EX is ready, you can choose to release straight, left, or right.' : '') +
      (Number.isFinite(d?.exceedHintRate) ? (d.deterministic ? 'This evaluation turns off EX position and demonstration energy hints.' :
        'This step training hint retention rate ' + Math.round(d.exceedHintRate * 100) + '%.') : '') +
      (run?.exceedReferenceSource === 'human-input' ? 'EX demonstration is taken from player input and pre-release energy.' :
        run?.exceedReferenceSource === 'ksv-status' ? 'EX demo taken from KSV acceleration start.' : ''));
    const hasCueRecord = typeof d?.referenceHadExceedCue === 'boolean';
    $('ex-cue-reading').hidden = !hasCueRecord;
    if (hasCueRecord) show('ex-cue-reading', d.referenceHadExceedCue
      ? 'This step matched demo release position,' + (d.observation[31] ? 'Model received position prompt.' : 'Position prompt hidden.')
      : 'This step did not match demo release position.');
    const misses = effectTimeline(run)?.missedDual;
    const missed = misses?.[atTime(misses, clock)];
    const stage = dualStageAt(run, clock) ?? (missed && clock - missed[0] < 500 ? missed[1] : null);
    if (stage !== reviewedStage || run !== reviewedRun || live !== reviewedLive) {
      reviewedStage = stage; reviewedRun = run; reviewedLive = live;
      review.hidden = !stage;
      if (stage) {
        const stamp = ms => (ms / 1000).toFixed(3) + ' s';
        const ready = stage.ready == null ? (stage.kind === 'ready' ? 'In ready window' : '') : stamp(stage.ready) + ' Enter ready window';
        const active = stage.kind === 'missed' ? stamp(stage.start) + ' Ready end, not started' : stage.kind === 'dual' ? (stage.start == null ? 'Double boost active' : stamp(stage.start) + ' Dual Boost Activate') : '';
        show('dual-stage-times', [stage.ignition != null ? stamp(stage.ignition) + ' Nitro ignition' : '', ready, active].filter(Boolean).join(' · '));
        originTime = !live && onSeek ? boostDecisionTime(run, stage.ignition) : null;
        originButton.hidden = originTime == null;
      }
    }
    const windowFeedback = dualWindowFeedback(run, stage, clock), windowEl = $('dual-window-feedback');
    if (windowEl.textContent !== windowFeedback) {
      windowEl.textContent = windowFeedback;
      windowEl.hidden = !windowFeedback;
    }
    const feedback = decisionFeedback(run, d, clock);
    const feedbackEl = $('action-feedback');
    if (feedbackEl.textContent !== feedback) {
      feedbackEl.textContent = feedback;
      feedbackEl.hidden = !feedback;
    }
    if (task !== lastTask || reference !== lastReference) {
      const config = task?.config;
      const episodes = task?.evaluation?.episodes?.filter(e => Number.isInteger(e.exceedReleases)) ?? [];
      $('ex-evaluation').hidden = !episodes.length;
      $('ex-eval-rows').replaceChildren(...episodes.map(e => {
        const row = document.createElement('tr');
        for (const value of [e.startOffset.toFixed(1) + ' m', e.completed ? (e.timeMs / 1000).toFixed(3) + ' s' : 'Not finished',
          e.collisions, e.exceedReleases]) row.insertCell().textContent = value;
        return row;
      }));
      const first = task?.firstDecision, initial = first?.decision;
      $('first-training').hidden = !task || run?.run?.phase === 'drift-study';
      $('first-readings').hidden = !initial;
      show('first-source', initial
        ? (first.source === 'verified-seed' ? 'Seed recalculation · First round verified ' + first.verifiedSteps + ' Step' : 'Record during training') +
          ' · Step 0 · ' + initial.timeMs + '–' + initial.endMs + ' ms'
        : task?.steps ? 'This task did not save first step decision.' : 'Waiting for first training sample.');
      if (initial) {
        const raw = networkProbabilities(initial, first.guidance), chance = i => fmt(initial.probabilities[i] * 100, 1) + '%';
        show('first-guide', policyNames[initial.guide] + (raw ? ' · Network ' + fmt(raw[initial.guide] * 100, 1) +
          '% → After guidance ' + chance(initial.guide) : ''));
        show('first-action', policyNames[initial.action] + ' · ' + chance(initial.action));
        show('first-reward', signedReward(initial.reward));
        show('first-line', rewardText(initial.rewardParts, 'referenceLine'));
        show('first-speed', rewardText(initial.rewardParts, 'referenceSpeed'));
      }
      const practice = task?.history?.find(row => row.iteration === 1)?.firstDriftPractice;
      const collisionLink = $('ex-collision-link');
      collisionLink.hidden = !task?.hasExceedCollisions;
      if (task?.hasExceedCollisions) collisionLink.href = './exceed-collisions.html?task=' + encodeURIComponent(task.id);
      const studyLink = $('drift-study-link');
      studyLink.hidden = !task?.hasDriftStudy;
      if (task?.hasDriftStudy) studyLink.href = './drift-study.html?task=' + encodeURIComponent(task.id);
      $('first-drift').hidden = !practice;
      if (practice) {
        show('drift-practice-source', (practice.source === 'verified-seed' ? 'Seed recalculation, verified by first round metrics.' : 'Record during training.') +
          'Each decision matches a demo frame based on vehicle position before execution.');
        show('drift-practice-total', practice.driftSteps + ' / ' + practice.steps + ' Decision count');
        show('drift-practice-matches', practice.shift + ' / ' + practice.matched + ' Matched decision count');
        show('drift-practice-samples', 'Guidance suggestion ' + practice.suggested + ' Count · Actual sample ' + practice.sampled + ' times');
        show('drift-practice-chance', practice.shift ? 'Average · Network ' + fmt(practice.rawMean * 100, 2) +
          '% → After guidance ' + fmt(practice.guidedMean * 100, 2) + '%' : 'No highlighted key sample');
      }
      $('policy-reference').hidden = !config?.referenceId;
      if (config?.referenceId) {
        const link = $('policy-reference-link');
        link.hidden = !reference;
        show('policy-reference-missing', reference ? '' : 'Replay library not found ' + config.referenceId);
        if (reference) {
          const player = reference.players.find(p => p.index === config.referencePlayer);
          link.textContent = reference.filename + ' · ' + (player?.name || 'Driver ' + (config.referencePlayer + 1));
          link.href = (location.pathname.endsWith('/telemetry.html') ? './' : '') + '#replay-' + reference.id;
        }
        const measured = (task.evaluation?.episodes || []).filter(e => e.referenceSamples > 0 && Number.isFinite(e.referenceErrorMeters));
        const samples = measured.reduce((sum, e) => sum + e.referenceSamples, 0);
        const distance = measured.reduce((sum, e) => sum + e.referenceErrorMeters * e.referenceSamples, 0);
        show('policy-deviation', samples ? (distance / samples).toFixed(2) + ' m · ' + measured.length + ' Race / ' + samples.toLocaleString('en-US') + ' Samples' : 'Waiting for evaluation with demo samples');
      }
      lastReference = reference;
    }
    if (run === lastRun && d === lastDecision && id === lastId && live === lastLive && ended === lastEnd && task === lastTask) return;
    if (onSeek && (live !== lastLive || (!live && run !== lastRun))) fillEventPicker(picker, live ? null : run);
    if (!summary || run !== lastRun || live !== lastLive) {
      summary = summarizeRewards(run, live);
      sumLabel.textContent = live ? 'Live clip' : summary.whole || !run ? 'Full game' : 'Record clip';
      for (const { key, sum } of rewardCells) sum.textContent = rewardText(summary.parts, key);
      runTotal.textContent = signedReward(summary.total);
    }
    lastRun = run; lastDecision = d; lastId = id; lastLive = live; lastEnd = ended; lastTask = task;
    currentIndex = index; currentRows = traces;
    if (steps) {
      previous.disabled = live || index <= 0;
      next.disabled = live || index >= traces.length - 1;
    }
    show('decision-time', d ? (ended ? 'Last decision · ' : '') + d.timeMs + ' – ' + d.endMs + ' ms' :
      run ? (traces.length ? 'Decision record missing for current moment' : 'This replay did not record policy parameters, can re-run with current model.') :
      'Open task results or view live training, decisions update with screen.');
    show('action', actionNames[id] ?? '—');
    show('policy-origin', policyOrigin(task));
    const guidance = run?.policyGuidance ?? task?.config?.guidance;
    const raw = networkProbabilities(d, guidance);
    const guideName = actionNames[d?.guide];
    const guideSource = hasEx && d?.guide >= 12 && d.observation[31] ? 'Demo release position → ' :
      d?.routeGuide != null && d.guide !== d.routeGuide ? 'Route original suggestion' + actionNames[d.routeGuide] + ' → Demo highlighted key' : '';
    show('policy-guide', guideName ? guideSource + guideName + (Number.isFinite(guidance) ? ' · logit +' + guidance : '') : '—');
    show('policy-chance', raw ? 'Network ' + fmt(raw[d.guide] * 100, 1) + '% → After joining guidance ' +
      fmt(d.probabilities[d.guide] * 100, 1) + '%' : '—');
    show('policy-choice', raw ? actionNames[raw.indexOf(Math.max(...raw))] : '—');
    show('prob', d ? fmt(d.probabilities[id] * 100, 1) + '%' : '—');
    show(
      'strategy',
      d
        ? (d.deterministic ? 'Deterministic selection' : 'Sample by distribution') + ' · Round ' + d.iteration + ' Round'
        : run
          ? 'Policy output not recorded for this race'
          : 'Waiting for decision',
    );
    const order = d
      ? d.probabilities.map((p, i) => i).sort((a, b) => d.probabilities[b] - d.probabilities[a])
      : Array.from({ length: hasEx ? 15 : 12 }, (_, i) => i);
    bars.forEach(({ row, name, fill, percent, logit }, k) => {
      const i = order[k];
      row.hidden = i === undefined;
      if (row.hidden) return;
      name.textContent = actionNames[i];
      row.classList.toggle('on', i === id);
      const p = d?.probabilities[i];
      fill.style.width = (p ? p * 100 : 0) + '%';
      percent.textContent = d ? fmt(p * 100, 1) + '%' : '—';
      logit.textContent = hasEx && i >= 12 && d?.observation[29] === 0 ? 'Not ready' : fmt(d?.logits[i], 2);
    });
    obsCells.forEach((v, i) => {
      v.parentElement.hidden = i >= obsCount;
      v.textContent = i === 32 && d?.observation[i] === -1 ? 'No real test value' : fmt(d?.observation[i]);
    });
    const parts = d?.rewardParts;
    const calculations = rewardCalculations(d, task?.config, d && referenceAt(run, d.endMs));
    for (const { key, meaning, calculation, value } of rewardCells) {
      value.textContent = rewardText(parts, key);
      calculation.textContent = calculations[key] ?? meaning;
    }
    stepTotal.textContent = signedReward(d?.reward);
    const notices = [];
    if (d) notices.push(parts ? 'This step in ' + fmt(d.endMs / 1000) + ' sec concluded.' : 'This step only has total reward.');
    if (summary.parts) notices.push(sumLabel.textContent + 'Verified ' + summary.count + ' Decisions.');
    else if (run) notices.push(summary.count ? 'Verifiable ' + summary.checked + ' / ' + summary.count +
      ' Decisions, sum of all items cannot be confirmed.' : 'This record lacks step-by-step reward.');
    $('reward-notice').hidden = !notices.length;
    show('reward-notice', notices.join(''));
    show('value', fmt(d?.value));
    show('reward', signedReward(d?.reward));
    show('entropy', fmt(d?.probabilities.reduce((h, p) => (p ? h - p * Math.log(p) : h), 0)));
  };
}
