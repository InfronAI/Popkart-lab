export { networkProbabilities } from './controls.js';
import { atTime, networkProbabilities, policyNames } from './controls.js';
import { referenceAt } from './reference-map.js';
import { driveCueTimes, dualStageAt, dualWindowSample, effectTimeline } from './telemetry-scene.js';

const fmt = (n, digits = 3) => Number.isFinite(n) ? n.toFixed(digits) : '—';
const inputs = [
  '车速 / 100 m/s',
  '横向速度 / 30 m/s',
  '横摆角速度 / 3',
  '集气比例',
  '氮气库存 / 3',
  '漂移状态',
  '路段进度',
  '圈数比例',
  ...[8, 20, 40, 75, 120].flatMap((m) => [m + ' m 横向', m + ' m 前向']),
  ...[-1.3, -0.8, -0.4, 0, 0.4, 0.8, 1.3].map((a) => a + ' rad 墙距 / 45 m'),
  '左侧接地',
  '中央接地',
  '右侧接地',
  'EX 能量比例', 'EX 可释放', 'EX 加速中', '示范释放位置', '示范释放前能量比例',
];
const groups = { 0: '车辆状态', 8: '路线前视', 18: '墙距射线', 25: '地面探测' };
const rewards = [
  ['progress', '赛道进度', '每步进度变化限制在 ±15 米，再乘进度权重'],
  ['time', '每步耗时', '每执行一次决策扣 0.006'],
  ['collision', '碰撞', '新增碰撞次数 × 碰撞罚分'],
  ['referenceLine', '参考路线偏差', '按距参考线的米数扣分，误差计至 20 米'],
  ['referenceSpeed', '参考速度偏差', '按与参考点的水平速度差扣分，误差计至 100 m/s'],
  ['terminal', '回合结束', '完赛加 20，其他终止扣 5'],
];
export { rewards as rewardDimensions, rewardText };
const optionalRewards = new Set(['referenceLine', 'referenceSpeed']);
const signedReward = n => Number.isFinite(n) ? (n > 0 ? '+' : '') + fmt(n, 4) : '—';
const rewardText = (parts, key) => parts?.[key] === null ? '未计入' : signedReward(parts?.[key]);

// Older traces store the signed contribution but not the raw measurement. In
// that case only the capped, scoring quantity can be recovered from the weight.
export function rewardCalculations(decision, config, match) {
  const parts = decision?.rewardParts, weight = config?.imitationWeight;
  const progress = config?.progressReward, penalty = config?.collisionPenalty;
  const number = value => String(Number(value.toFixed(4)));
  const text = {};
  if (Number.isFinite(progress)) {
    text.progress = '进度限 ±15 米，再乘 ' + progress;
    if (progress > 0 && Number.isFinite(parts?.progress))
      text.progress = '计分进度 ' + number(parts.progress / progress) + ' 米 × ' + progress + '（限 ±15 米）';
  }
  if (Number.isFinite(penalty)) {
    const count = -parts?.collision / penalty;
    text.collision = penalty === 0 ? '每次碰撞扣 0 分' : '每次碰撞扣 ' + penalty + ' 分';
    if (Number.isFinite(parts?.collision) && Number.isFinite(count) && Math.abs(count - Math.round(count)) < 1e-8)
      text.collision = '新增 ' + Math.round(count) + ' 次 × (−' + penalty + ')';
  }
  function referenceTerm(key, measured, cap, divisor, factor, unit) {
    const multiplier = factor === 1 ? '' : ' × 0.25';
    const weightLabel = Number.isFinite(weight) ? String(weight) : '模仿权重';
    const rule = '−' + weightLabel + multiplier + ' × 计分偏差 / ' + divisor;
    if (parts?.[key] === null) return '本步未计入示范奖励';
    if (!Number.isFinite(parts?.[key]) || !Number.isFinite(weight)) return rule + '（限 ' + cap + ' ' + unit + '）';
    const exact = match?.inRange && match.sampleTime === decision.endMs && Number.isFinite(measured) &&
      Math.abs(parts[key] + weight * factor * Math.min(cap, measured) / divisor) < 1e-9;
    if (!exact && weight === 0) return '模仿权重为 0';
    const value = exact ? measured : -parts[key] * divisor / (weight * factor);
    const amount = exact && value > cap ? number(value) + ' → ' + cap : number(value);
    return (exact ? '实测偏差 ' : '计分偏差 ') + amount + ' ' + unit + '，−' + weightLabel + multiplier +
      ' × ' + number(Math.min(cap, value)) + ' / ' + divisor;
  }
  text.referenceLine = referenceTerm('referenceLine', match?.deviation, 20, 5, 1, '米');
  const speedError = match ? Math.abs(match.actualSpeed - match.referenceSpeed) / 3.6 : undefined;
  text.referenceSpeed = referenceTerm('referenceSpeed', speedError, 100, 50, 0.25, 'm/s');
  if (parts?.terminal === 20) text.terminal = '本步完赛，加 20';
  else if (parts?.terminal === -5) text.terminal = '本步未完赛终止，扣 5';
  else if (parts?.terminal === 0) text.terminal = '本步未终止，计 0（完赛 +20，其他终止 −5）';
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
  picker.replaceChildren(new Option('定位回放事件…', ''));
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
    ['最后一次有效推进', run.result?.reason === 'stuck' && Number.isFinite(run.run?.lastProgressAt) ? [run.run.lastProgressAt] : []],
    ['示范走线偏差最大', widest ? [widest[0]] : []],
    ['EX 加速生效', (effectTimeline(run)?.exceed ?? []).filter(([, active]) => active).map(([ms]) => ms)],
    ['漂移开始', cues.drifts], ['氮气入库', cues.stockGains],
    hasInventory ? ['氮气扣罐', cues.nitro] : ['喷射开始', effectTimeline(run)?.nitro ?? []],
    ['双重加速准备窗口', starts('ready')], ['双重加速启动', starts('dual')],
    ['准备结束未启动', (effectTimeline(run)?.missedDual ?? []).map(([t]) => t)],
    ['车辆触地', (run.landingContacts ?? []).map(([time]) => time)],
    ['碰撞扣分决策', penalties, 'reward-tab'],
  ];
  for (const [label, times, panel] of groups) {
    if (!times.length) continue;
    const group = document.createElement('optgroup');
    group.label = label + ' · ' + times.length + ' 次';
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
  if (stage.kind === 'ready') parts.push('窗口余 ' + remaining + ' ms');
  if (stage.kind === 'missed') {
    if (Number.isFinite(releasedAt)) parts.push((releasedAt / 1000).toFixed(3) + ' 秒松油门，中止喷射');
    else if ((state === 3 || state === 4) && code === 4 && speed < minSpeed) parts.push('车速低于转换门槛');
    else if (code === 3) parts.push('已超过转换时限');
    if (previous) parts.push('上一物理帧窗口余 ' + previous[1] + ' ms');
  }
  parts.push('判定车速 ' + speed.toFixed(1) + ' km/h，门槛 ' + minSpeed + ' km/h');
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
    const status = pose?.[0] > decision.timeMs && (pose[8] & 32768) ? 'EX 已生效' : '已选择 EX';
    const cue = decision.exceedHintRate === 0 ? ' · EX 位置提示已关闭' : '';
    return status + ' · 决策时能量 ' + fmt(decision.observation[28] * 100, 1) + '%' + cue;
  }
  if (action?.boost) {
    const commands = run.controls.commands;
    for (let i = atTime(commands, decision.timeMs, 'timeMs'); i >= 0 && commands[i].timeMs === decision.timeMs; i--) {
      const { kind, stockBefore, stockAfter } = commands[i];
      if (kind !== 'use-item-or-booster') continue;
      if (!Number.isInteger(stockBefore) || !Number.isInteger(stockAfter)) return '已发出放氮指令 · 缺少扣罐记录';
      if (stockAfter < stockBefore) {
        if (clock < decision.timeMs + 16) return '发出放氮指令 · 指令前库存 ' + stockBefore + ' 罐';
        return '放氮已扣罐 · 库存 ' + stockBefore + ' → ' + stockAfter;
      }
      return stockBefore === 0 ? '空罐尝试 · 发出指令时库存为 0' : '本次指令未扣罐 · 库存 ' + stockBefore;
    }
    return '已选择放氮 · 缺少指令记录';
  }
  const pose = run.poses?.[atTime(run.poses, clock)];
  if (!action?.drift) return action && pose?.[0] >= decision.timeMs && (pose[8] & 128)
    ? '车辆正在漂移 · 本步未选择漂移动作' : '';
  const first = run.nitroInventory?.[atTime(run.nitroInventory, decision.timeMs)];
  const now = run.nitroInventory?.[atTime(run.nitroInventory, clock)];
  const state = !pose || pose[0] < decision.timeMs || !Number.isInteger(pose[8]) ? '缺少本步姿态' :
    pose[8] & 128 ? '车辆正在漂移' : pose[0] === decision.timeMs ? '等待本步物理反馈' : '当前未进入漂移';
  return Number.isFinite(first?.[2]) && Number.isFinite(now?.[2])
    ? state + ' · 本步集气 ' + first[2] + '% → ' + now[2] + '%' : state;
}

export function policyOrigin(task) {
  if (!task) return '—';
  if (task.parentId) return '继承「' + (task.parentName || task.parentId) + '」的' +
    (task.parentCheckpoint === 'best' ? '最佳' : '最近') + '检查点';
  if (task.initialPolicy === 'imported') return task.importedTraining
    ? '导入模型 · ' + task.importedTraining : '从模型文件载入权重';
  if (task.initialPolicy === 'seeded' && task.exceedImitation) {
    const s = task.exceedImitation;
    return '随机初始化 · 种子 ' + task.config.seed + ' · 示范释放样本 ' + s.releaseLabels +
      ' 个，其他就绪样本 ' + s.otherReadyLabels + ' 个，EX 输出模仿更新 ' + s.batches + ' 批';
  }
  if (task.initialPolicy === 'seeded') return '随机初始化 · 种子 ' + task.config.seed;
  return '旧任务未记录初始化来源';
}

export function createDecisionPanel(root, onSeek, { stepButtons = true } = {}) {
  root.innerHTML = `          <div class="panelhead">
            <h2>决策参数</h2>
            <span class="meta" id="strategy">—</span>
          </div>
          <div class="decision-body">
            <select id="event-picker" aria-label="按回放事件定位决策" hidden></select>
            <p id="decision-time" class="decision-time"></p>
            <div class="tracked">
              <div><label>执行动作</label><strong id="action">—</strong></div>
              <div><label>选中概率</label><b id="prob">—</b></div>
            </div>
            <p id="action-feedback" class="decision-time" hidden></p>
            <div id="dual-stage-review" hidden><p id="dual-stage-times" class="decision-time"></p>
              <p id="dual-window-feedback" class="decision-time" hidden></p>
              <button id="dual-stage-origin" type="button" class="button small" hidden>回看本罐放氮决策</button></div>
            <div class="tabs" role="group" aria-label="决策数据">
              <button id="out-tab" aria-pressed="true">动作分布</button
              ><button id="in-tab" aria-pressed="false">观测输入 · 28</button>
              <button id="reward-tab" aria-pressed="false">奖励明细</button>
              <button id="policy-tab" aria-pressed="false">策略来源</button>
            </div>
            <div class="decision-scroll" tabindex="0" aria-label="决策参数列表">
              <div id="outputs"></div>
              <div id="inputs" hidden></div>
              <div id="reward-parts" hidden><p id="reward-notice" class="decision-time" hidden></p></div>
              <div id="policy-info" hidden>
                <p id="policy-shape"></p><p id="ex-cue-reading" hidden></p>
                <dl><dt>任务初始策略</dt><dd id="policy-origin"></dd></dl>
                <a id="ex-collision-link" hidden>查看碰撞路段与 EX 操作对照 ↗</a>
                <details id="ex-evaluation" hidden><summary>无 EX 提示评估</summary>
                  <table><thead><tr><th>起点偏移</th><th>完赛用时</th><th>碰撞</th><th>EX 生效</th></tr></thead><tbody id="ex-eval-rows"></tbody></table>
                </details>
                <details id="first-training"><summary>首个训练决策</summary><p id="first-source"></p>
                  <dl id="first-readings"><dt>路线引导建议</dt><dd id="first-guide"></dd>
                    <dt>采样执行动作</dt><dd id="first-action"></dd>
                    <dt>首步总奖励</dt><dd id="first-reward"></dd>
                    <dt>参考路线偏差项</dt><dd id="first-line"></dd>
                    <dt>参考速度偏差项</dt><dd id="first-speed"></dd></dl></details>
                <details id="first-drift" hidden><summary>首轮漂移采样</summary>
                  <p id="drift-practice-source"></p>
                  <dl><dt>首轮选择漂移</dt><dd id="drift-practice-total"></dd>
                    <dt>示范亮起 Shift</dt><dd id="drift-practice-matches"></dd>
                    <dt>亮键处的漂移决策</dt><dd id="drift-practice-samples"></dd>
                    <dt>亮键处左右漂移合计概率</dt><dd id="drift-practice-chance"></dd></dl></details>
                <a id="drift-study-link" hidden>查看漂移引导对照实验 ↗</a>
                <dl><dt>当前决策引导</dt><dd id="policy-guide"></dd>
                  <dt>建议动作概率</dt><dd id="policy-chance"></dd>
                  <dt>网络首选动作</dt><dd id="policy-choice"></dd></dl>
                <div id="policy-reference" hidden>
                  <dl><dt>训练示范</dt><dd><a id="policy-reference-link"></a><span id="policy-reference-missing"></span></dd>
                    <dt>最近评估走线偏差</dt><dd id="policy-deviation"></dd></dl>
                  <p>示范提供前方路线点。PPO 按走线偏差和速度差计算参考奖励。</p>
                </div>
              </div>
            </div>
            <div class="smallstats">
              <div><label>价值 V(s)</label><b id="value">—</b></div>
              <div><label>单步奖励</label><b id="reward">—</b></div>
              <div><label>策略熵 (nat)</label><b id="entropy">—</b></div>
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
  for (const label of ['动作', '', '概率', 'Logit']) oh.append(el('span', 'num', label));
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
  rewardTable.setAttribute('aria-label', '各维度奖励贡献');
  $('reward-parts').append(rewardTable);
  const head = rewardTable.createTHead().insertRow();
  const titles = ['奖励维度', '本步', '整局'].map(title => {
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
  const foot = rewardTable.createTFoot().insertRow(), totalLabel = el('th', '', '总奖励');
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
    previous = el('button', 'button small', '上一决策');
    next = el('button', 'button small', '下一决策');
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
    show('in-tab', '观测输入 · ' + obsCount);
    show('policy-shape', 'Actor–Critic。' + obsCount + ' 项观测经过两层 32 单元 tanh 网络，输出 ' +
      (hasEx ? 15 : 12) + ' 个动作的分数和一个状态价值。' +
      (hasEx ? 'EX 就绪后可选择直行、左转或右转释放。' : '') +
      (Number.isFinite(d?.exceedHintRate) ? (d.deterministic ? '本次评估关闭 EX 位置和示范能量提示。' :
        '本步训练提示保留率 ' + Math.round(d.exceedHintRate * 100) + '%。') : '') +
      (run?.exceedReferenceSource === 'human-input' ? 'EX 示范取自玩家按键及释放前能量。' :
        run?.exceedReferenceSource === 'ksv-status' ? 'EX 示范取自 KSV 加速状态的起点。' : ''));
    const hasCueRecord = typeof d?.referenceHadExceedCue === 'boolean';
    $('ex-cue-reading').hidden = !hasCueRecord;
    if (hasCueRecord) show('ex-cue-reading', d.referenceHadExceedCue
      ? '本步匹配到示范释放位置，' + (d.observation[31] ? '模型收到位置提示。' : '位置提示已隐藏。')
      : '本步未匹配到示范释放位置。');
    const misses = effectTimeline(run)?.missedDual;
    const missed = misses?.[atTime(misses, clock)];
    const stage = dualStageAt(run, clock) ?? (missed && clock - missed[0] < 500 ? missed[1] : null);
    if (stage !== reviewedStage || run !== reviewedRun || live !== reviewedLive) {
      reviewedStage = stage; reviewedRun = run; reviewedLive = live;
      review.hidden = !stage;
      if (stage) {
        const stamp = ms => (ms / 1000).toFixed(3) + ' 秒';
        const ready = stage.ready == null ? (stage.kind === 'ready' ? '准备窗口内' : '') : stamp(stage.ready) + ' 进入准备窗口';
        const active = stage.kind === 'missed' ? stamp(stage.start) + ' 准备结束，未启动' : stage.kind === 'dual' ? (stage.start == null ? '双重加速中' : stamp(stage.start) + ' 双重加速启动') : '';
        show('dual-stage-times', [stage.ignition != null ? stamp(stage.ignition) + ' 氮气点火' : '', ready, active].filter(Boolean).join(' · '));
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
        for (const value of [e.startOffset.toFixed(1) + ' m', e.completed ? (e.timeMs / 1000).toFixed(3) + ' s' : '未完赛',
          e.collisions, e.exceedReleases]) row.insertCell().textContent = value;
        return row;
      }));
      const first = task?.firstDecision, initial = first?.decision;
      $('first-training').hidden = !task || run?.run?.phase === 'drift-study';
      $('first-readings').hidden = !initial;
      show('first-source', initial
        ? (first.source === 'verified-seed' ? '种子复算 · 已核对首轮 ' + first.verifiedSteps + ' 步' : '训练时记录') +
          ' · 第 0 步 · ' + initial.timeMs + '–' + initial.endMs + ' ms'
        : task?.steps ? '此任务未保存首步决策。' : '等待第一次训练采样。');
      if (initial) {
        const raw = networkProbabilities(initial, first.guidance), chance = i => fmt(initial.probabilities[i] * 100, 1) + '%';
        show('first-guide', policyNames[initial.guide] + (raw ? ' · 网络 ' + fmt(raw[initial.guide] * 100, 1) +
          '% → 引导后 ' + chance(initial.guide) : ''));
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
        show('drift-practice-source', (practice.source === 'verified-seed' ? '种子复算，经首轮指标核对。' : '训练时记录。') +
          '每次决策按执行前的车辆位置匹配一个示范帧。');
        show('drift-practice-total', practice.driftSteps + ' / ' + practice.steps + ' 次决策');
        show('drift-practice-matches', practice.shift + ' / ' + practice.matched + ' 次已匹配决策');
        show('drift-practice-samples', '引导建议 ' + practice.suggested + ' 次 · 实际采样 ' + practice.sampled + ' 次');
        show('drift-practice-chance', practice.shift ? '平均 · 网络 ' + fmt(practice.rawMean * 100, 2) +
          '% → 引导后 ' + fmt(practice.guidedMean * 100, 2) + '%' : '无亮键样本');
      }
      $('policy-reference').hidden = !config?.referenceId;
      if (config?.referenceId) {
        const link = $('policy-reference-link');
        link.hidden = !reference;
        show('policy-reference-missing', reference ? '' : '录像库未找到 ' + config.referenceId);
        if (reference) {
          const player = reference.players.find(p => p.index === config.referencePlayer);
          link.textContent = reference.filename + ' · ' + (player?.name || '车手 ' + (config.referencePlayer + 1));
          link.href = (location.pathname.endsWith('/telemetry.html') ? './' : '') + '#replay-' + reference.id;
        }
        const measured = (task.evaluation?.episodes || []).filter(e => e.referenceSamples > 0 && Number.isFinite(e.referenceErrorMeters));
        const samples = measured.reduce((sum, e) => sum + e.referenceSamples, 0);
        const distance = measured.reduce((sum, e) => sum + e.referenceErrorMeters * e.referenceSamples, 0);
        show('policy-deviation', samples ? (distance / samples).toFixed(2) + ' 米 · ' + measured.length + ' 局 / ' + samples.toLocaleString('zh-CN') + ' 个采样点' : '等待含示范采样的评估');
      }
      lastReference = reference;
    }
    if (run === lastRun && d === lastDecision && id === lastId && live === lastLive && ended === lastEnd && task === lastTask) return;
    if (onSeek && (live !== lastLive || (!live && run !== lastRun))) fillEventPicker(picker, live ? null : run);
    if (!summary || run !== lastRun || live !== lastLive) {
      summary = summarizeRewards(run, live);
      sumLabel.textContent = live ? '现场片段' : summary.whole || !run ? '整局' : '记录片段';
      for (const { key, sum } of rewardCells) sum.textContent = rewardText(summary.parts, key);
      runTotal.textContent = signedReward(summary.total);
    }
    lastRun = run; lastDecision = d; lastId = id; lastLive = live; lastEnd = ended; lastTask = task;
    currentIndex = index; currentRows = traces;
    if (steps) {
      previous.disabled = live || index <= 0;
      next.disabled = live || index >= traces.length - 1;
    }
    show('decision-time', d ? (ended ? '最后一次决策 · ' : '') + d.timeMs + ' – ' + d.endMs + ' ms' :
      run ? (traces.length ? '当前时刻缺少决策记录' : '这份录像未记录策略参数，可用当前模型重新试跑。') :
      '打开任务结果或查看实时训练，决策会随画面更新。');
    show('action', actionNames[id] ?? '—');
    show('policy-origin', policyOrigin(task));
    const guidance = run?.policyGuidance ?? task?.config?.guidance;
    const raw = networkProbabilities(d, guidance);
    const guideName = actionNames[d?.guide];
    const guideSource = hasEx && d?.guide >= 12 && d.observation[31] ? '示范释放位置 → ' :
      d?.routeGuide != null && d.guide !== d.routeGuide ? '路线原建议' + actionNames[d.routeGuide] + ' → 示范亮键' : '';
    show('policy-guide', guideName ? guideSource + guideName + (Number.isFinite(guidance) ? ' · logit +' + guidance : '') : '—');
    show('policy-chance', raw ? '网络 ' + fmt(raw[d.guide] * 100, 1) + '% → 加入引导后 ' +
      fmt(d.probabilities[d.guide] * 100, 1) + '%' : '—');
    show('policy-choice', raw ? actionNames[raw.indexOf(Math.max(...raw))] : '—');
    show('prob', d ? fmt(d.probabilities[id] * 100, 1) + '%' : '—');
    show(
      'strategy',
      d
        ? (d.deterministic ? '确定性选取' : '按分布采样') + ' · 第 ' + d.iteration + ' 轮'
        : run
          ? '本局未记录策略输出'
          : '等待决策',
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
      logit.textContent = hasEx && i >= 12 && d?.observation[29] === 0 ? '未就绪' : fmt(d?.logits[i], 2);
    });
    obsCells.forEach((v, i) => {
      v.parentElement.hidden = i >= obsCount;
      v.textContent = i === 32 && d?.observation[i] === -1 ? '无实测值' : fmt(d?.observation[i]);
    });
    const parts = d?.rewardParts;
    const calculations = rewardCalculations(d, task?.config, d && referenceAt(run, d.endMs));
    for (const { key, meaning, calculation, value } of rewardCells) {
      value.textContent = rewardText(parts, key);
      calculation.textContent = calculations[key] ?? meaning;
    }
    stepTotal.textContent = signedReward(d?.reward);
    const notices = [];
    if (d) notices.push(parts ? '本步在 ' + fmt(d.endMs / 1000) + ' 秒结算。' : '本步仅有总奖励。');
    if (summary.parts) notices.push(sumLabel.textContent + '已核对 ' + summary.count + ' 次决策。');
    else if (run) notices.push(summary.count ? '可核对 ' + summary.checked + ' / ' + summary.count +
      ' 次决策，各项合计无法确认。' : '这份记录缺少逐步奖励。');
    $('reward-notice').hidden = !notices.length;
    show('reward-notice', notices.join(''));
    show('value', fmt(d?.value));
    show('reward', signedReward(d?.reward));
    show('entropy', fmt(d?.probabilities.reduce((h, p) => (p ? h - p * Math.log(p) : h), 0)));
  };
}
