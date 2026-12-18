import { dragPlanLabel, median, summarizeLink } from './controls.js';
const el = (id) => document.getElementById(id);
const modes = {
  link: '首弯 Link 训练与评估',
  drag: '首弯拖漂训练与评估',
  landing: '落地飘训练与评估',
  scratch: '从零 PPO',
  imitation: '示范预训练 + PPO',
  prepare: '准备同入口试跑与示范',
  repeat: '首弯连续起漂专项',
};
const seconds = (ms) => (Number.isFinite(ms) ? (ms / 1000).toFixed(3) + ' 秒' : '—');
let report,
  timer,
  serial = 0,
  pendingId;
const option = (text, value) => new Option(text, String(value));
async function api(suffix = '', data) {
  const res = await fetch(
    './api/bend-training' + suffix,
    data
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Kart-AI': '1' },
          body: JSON.stringify(data),
        }
      : {},
  );
  const body = await res.json();
  if (!res.ok) throw Error(body.error || '读取失败');
  return body;
}
function row(body, cells) {
  const tr = body.insertRow();
  for (const content of cells) {
    const td = tr.insertCell();
    if (content instanceof Node) td.append(content);
    else td.textContent = content;
  }
}
function detail(r) {
  const d = document.createElement('details'),
    label = document.createElement('summary'),
    p = document.createElement('p');
  label.textContent = r.exit ? seconds(r.ms) : '未通过';
  const action = r.actions?.[0],
    chosen =
      action === undefined || action === 0
        ? '普通转向'
        : '入弯后沿入口方向行进 ' +
          [0, 19, 27, 35, 43][action] +
          ' 米，持键 ' +
          ([96, 160, 224, 288, 352][r.actions[1]] ?? '—') +
          ' 毫秒';
  p.textContent =
    chosen +
    '。碰撞 ' +
    r.collisions +
    ' 次，实际起漂 ' +
    r.accepted +
    ' 次，' +
    (r.short ? '已触发小喷' : '未触发小喷') +
    '。' +
    (r.exit ? '出口速度 ' + r.kmh.toFixed(1) + ' km/h。' : '');
  d.append(label, p);
  return d;
}
function display() {
  const i = Number(el('iteration').value),
    evals = report.rows.map((m) => m.evaluations.find((e) => e.iteration === i));
  el('overview').replaceChildren();
  el('entries').replaceChildren();
  const section = el('section').value;
  const selected = report.testEntries
    .map((entry, k) => ((entry.section ?? 'sharp') === section ? k : -1))
    .filter((k) => k >= 0);
  const url = new URL(location.href);
  url.searchParams.set('section', section);
  url.searchParams.set('iteration', i);
  history.replaceState(null, '', url);
  for (const [j, e] of evals.entries()) {
    const rows = selected.map((k) => e.rows[k]);
    const passed = selected.filter((k) => e.rows[k].exit);
    const elapsed = median(passed.map((k) => e.rows[k].ms));
    const saved = median(passed.map((k) => report.baselines[k].ms - e.rows[k].ms));
    let replay = '—';
    if ([8, 16].includes(i)) {
      replay = document.createElement('a');
      replay.textContent = '回看 3D ↗';
      replay.href =
        './drive.html?' +
        new URLSearchParams({
          bend: report.id,
          checkpoint: report.rows[j].mode + '-' + i + (section === 'gentle' ? '-gentle' : ''),
          at: rows[4].gate.time,
        });
    }
    row(el('overview'), [
      modes[report.rows[j].mode],
      passed.length + ' / ' + rows.length,
      rows.filter((r) => r.actions[0] === 0).length + ' / ' + rows.length,
      rows.filter((r) => r.skill).length + ' / ' + rows.length,
      seconds(elapsed),
      saved === null ? '—' : saved + ' 毫秒',
      replay,
    ]);
  }
  selected.forEach((k) =>
    row(el('entries'), [
      report.baselines[k].gate.speed.toFixed(1) + ' km/h',
      report.testEntries[k].offset + ' 米',
      detail(report.baselines[k]),
      ...evals.map((e) => detail(e.rows[k])),
    ]),
  );
}
function showRepeat(study) {
  el('repeat-results').hidden = !study;
  if (!study) return;
  el('repeat-entries').replaceChildren();
  el('repeat-overview').replaceChildren();
  const { model, rows } = study;
  const double = rows.find((r) => r.practice.exit && r.practice.doubleBoost);
  el('repeat-example').hidden = !double;
  if (double)
    el('double-replay').href =
      './drive.html?' +
      new URLSearchParams({ bend: report.id, checkpoint: 'repeat-double', at: double.practice.firstRelease });
  el('repeat-method').textContent =
    '固定第 16 轮示范组的首漂策略，在松开漂移键时决定是否再次起漂。用 ' +
    model.samples.length +
    ' 个训练入口比较 ' +
    model.plans.length +
    ' 种方案，按最相近的三个车态估计各方案得分，再用另外 ' +
    rows.length +
    ' 个入口评估。技巧优先奖励两次有效起漂和两次独立小喷，用时优先按过线用时选择。';
  for (const [key, name] of [
    ['single', '首漂对照'],
    ['practice', '技巧优先'],
    ['pace', '用时优先'],
  ]) {
    const clean = rows.filter((r) => r[key].exit);
    const paired = clean.filter((r) => r.single.exit);
    const gain = median(paired.map((r) => r.single.ms - r[key].ms));
    const charge = median(paired.map((r) => r[key].charge - r.single.charge));
    const central = rows.find((r) => r.entry.speed === 185 && r.entry.offset === 0);
    const link = document.createElement('a');
    link.href =
      './drive.html?' +
      new URLSearchParams({
        bend: report.id,
        checkpoint: key === 'single' ? study.base : 'repeat-' + key,
        at: central[key].firstRelease ?? central.gate.time,
      });
    link.textContent = '回看 3D ↗';
    row(el('repeat-overview'), [
      name,
      clean.length + ' / ' + rows.length,
      clean.filter((r) => r[key].repeated).length,
      clean.filter((r) => r[key].doubleBoost).length,
      gain === null ? '—' : gain + ' 毫秒',
      charge === null ? '—' : charge.toFixed(1) + ' 个百分点',
      link,
    ]);
  }
  for (const r of rows) {
    row(el('repeat-entries'), [
      r.gate.speed.toFixed(1) + ' km/h / ' + r.entry.offset + ' 米',
      ...['single', 'practice', 'pace'].map((key) => {
        const v = r[key],
          plan = model.plans[v.action ?? 0];
        const details = document.createElement('details'),
          label = document.createElement('summary'),
          p = document.createElement('p');
        label.textContent = v.exit ? seconds(v.ms) : '未通过';
        p.textContent =
          (plan
            ? '首漂松键后 ' + plan.waitMs + ' 毫秒再次起漂，持键 ' + plan.holdMs + ' 毫秒。'
            : '沿用首漂。') +
          '实际接受 ' +
          v.accepted +
          ' 次起漂，碰撞 ' +
          v.collisions +
          ' 次，' +
          (v.doubleBoost ? '触发两次小喷。' : '未触发两次小喷。') +
          '分段入库 ' +
          v.refills +
          ' 罐，结束时气槽 ' +
          v.gaugePct.toFixed(1) +
          '%。';
        details.append(label, p);
        return details;
      }),
    ]);
  }
}
function showLanding(report) {
  const { model, rows } = report;
  const labels = { normal: '普通转向', air: '空中预按', ground: '着地即按', learned: '学习策略' };
  const central = rows.find((r) => r.entry.speed === 185 && r.entry.offset === 0);
  el('landing-method').textContent =
    '用 ' +
    model.samples.length +
    ' 种入口分别试跑 ' +
    model.plans.length +
    ' 种方案，再在 ' +
    rows.length +
    ' 种留出入口评估。模型按离地车速、横移和垂直速度寻找最接近的三个训练车态。安全通过时以相对普通转向节省的秒数计分，碰撞或未过线得 −10 分。两种按键对照沿用模型选择的接地持键时长，使用相同的路线和弯前刹车。';
  el('landing-overview').replaceChildren();
  el('landing-rows').replaceChildren();
  for (const [key, label] of Object.entries(labels)) {
    const clean = rows.filter((r) => r[key].exit);
    const gain = median(clean.filter((r) => r.normal.exit).map((r) => r.normal.ms - r[key].ms));
    const link = document.createElement('a');
    link.textContent = '回看 3D ↗';
    link.href =
      './drive.html?' +
      new URLSearchParams({ bend: report.id, checkpoint: 'landing-' + key, at: central[key].takeoff.ms });
    row(el('landing-overview'), [
      label,
      clean.length + ' / ' + rows.length,
      clean.filter((r) => r[key].landingDrift).length + ' / ' + rows.length,
      gain === null ? '—' : gain + ' 毫秒',
      link,
    ]);
  }
  for (const r of rows)
    row(el('landing-rows'), [
      r.learned.takeoff.speed.toFixed(1) + ' km/h / ' + r.entry.offset + ' 米',
      r.normal.landing - r.normal.takeoff.ms + ' 毫秒',
      ...Object.keys(labels).map((key) => {
        const v = r[key],
          d = document.createElement('details'),
          head = document.createElement('summary'),
          p = document.createElement('p');
        head.textContent = v.exit ? seconds(v.ms) : '未通过';
        const drift =
          v.request == null
            ? '普通转向。'
            : '相对着地在 ' +
              (v.request - v.landing) +
              ' 毫秒按下漂移，' +
              (v.outcome === 'pending-contact'
                ? '引擎等待接地。'
                : '引擎记录 ' + (v.outcome === 'accepted' ? '直接接受' : v.outcome) + '。') +
              '第一次采样到接地漂移为 ' +
              (v.physicalStart == null ? '—' : v.physicalStart - v.landing + ' 毫秒') +
              '。';
        p.textContent = drift + '碰撞 ' + v.collisions + ' 次，结束速度 ' + v.kmh.toFixed(1) + ' km/h。';
        d.append(head, p);
        return d;
      }),
    ]);
  el('landing-download').href = './api/bend-training/' + report.id;
}
function showDrag(report) {
  const { rows, model } = report;
  const labels = { single: '原单漂', practice: '拖漂优先', charge: '集气优先', pace: '用时优先' };
  el('drag-method').textContent =
    '固定种子 ' +
    report.baseSeed +
    ' 的示范组第 16 轮入弯模型。松键时按最接近的三个训练车态，在 ' +
    model.plans.length +
    ' 种转向方案中选择。训练用了 ' +
    model.samples.length +
    ' 种松键车态。三个目标分别按连续侧滑时间、净集气和分段用时计分，碰撞或未通过均得 −10 分。';
  el('drag-origin').href = './bend-training.html?run=' + report.baseId + '&section=sharp&iteration=16';
  el('drag-download').href = './api/bend-training/' + report.id;
  el('drag-overview').replaceChildren();
  el('drag-rows').replaceChildren();
  const central = rows.find((r) => r.entry.speed === 185 && r.entry.offset === 0);
  for (const [k, label] of Object.entries(labels)) {
    const pairs = rows.filter((r) => r.single.exit && r[k].exit);
    const diff = (f, units, digits = 0) =>
      pairs.length ? median(pairs.map(f)).toFixed(digits) + units : '—';
    const link = document.createElement('a');
    link.textContent = '回看 3D ↗';
    link.href =
      './drive.html?' +
      new URLSearchParams({
        bend: report.id,
        checkpoint: 'drag-' + k,
        at: central[k].releaseMs ?? central.gate.time,
      });
    row(el('drag-overview'), [
      label,
      rows.filter((r) => r[k].exit).length + ' / ' + rows.length,
      rows.filter((r) => r[k].plan).length + ' / ' + rows.length,
      diff((r) => r[k].duration - r.single.duration, ' 毫秒'),
      diff((r) => r[k].charge - r.single.charge, ' 个百分点', 1),
      diff((r) => r.single.ms - r[k].ms, ' 毫秒'),
      link,
    ]);
  }
  for (const r of rows)
    row(el('drag-rows'), [
      r.gate.speed.toFixed(1) + ' km/h / ' + r.entry.offset + ' 米',
      ...Object.keys(labels).map((k) => {
        const v = r[k],
          d = document.createElement('details'),
          h = document.createElement('summary'),
          p = document.createElement('p');
        h.textContent = v.exit ? seconds(v.ms) : '未通过';
        const plan = v.plan;
        p.textContent =
          dragPlanLabel(plan) +
          '。' +
          '连续侧滑 ' +
          v.duration +
          ' 毫秒（' +
          v.distance.toFixed(1) +
          ' 米），净集气 ' +
          v.charge.toFixed(1) +
          ' 个百分点，入库 ' +
          v.refills +
          ' 罐。实际起漂 ' +
          v.accepted +
          ' 次，碰撞 ' +
          v.collisions +
          ' 次。';
        d.append(h, p);
        return d;
      }),
    ]);
}
function showLink(report) {
  const { rows, model } = report,
    labels = { single: '原单漂', ordinary: '先补油再反打', practice: 'Link 优先', pace: '用时优先' };
  const central = rows.find((r) => r.entry.speed === 185 && r.entry.offset === 0);
  el('link-method').textContent =
    '沿用种子 ' +
    report.baseSeed +
    ' 的示范组第 16 轮入弯策略。用 ' +
    model.samples.length +
    ' 个松键车态各试跑 ' +
    model.plans.length +
    ' 种方案，再在 ' +
    rows.length +
    ' 个留出入口评估。两种双喷对照采用相同的二漂时机、持键和反打时长。';
  el('link-origin').href = './bend-training.html?run=' + report.baseId + '&section=sharp&iteration=16';
  el('link-download').href = './api/bend-training/' + report.id;
  el('link-overview').replaceChildren();
  el('link-rows').replaceChildren();
  for (const [key, label] of Object.entries(labels)) {
    const stats = summarizeLink(rows, key);
    const link = document.createElement('a');
    link.textContent = '回看 3D ↗';
    link.href =
      './drive.html?' +
      new URLSearchParams({
        bend: report.id,
        checkpoint: 'link-' + key,
        at: central[key].releaseMs ?? central.gate.time,
      });
    const millis = (n) => (n === null ? '—' : n + ' 毫秒');
    row(el('link-overview'), [
      label,
      stats.clean + ' / ' + rows.length,
      stats.doubles,
      stats.links,
      millis(stats.interval),
      millis(stats.saved),
      link,
    ]);
  }
  for (const r of rows)
    row(el('link-rows'), [
      r.gate.speed.toFixed(1) + ' km/h / ' + r.entry.offset + ' 米',
      ...Object.keys(labels).map((key) => {
        const v = r[key],
          d = document.createElement('details'),
          h = document.createElement('summary'),
          p = document.createElement('p');
        h.textContent = v.exit ? seconds(v.ms) : '未通过';
        p.textContent =
          '二漂 ' +
          seconds(v.second) +
          '，反打 ' +
          seconds(v.counter) +
          '。实际小喷 ' +
          (v.boosts.map(seconds).join('、') || '0 次') +
          '。碰撞 ' +
          v.collisions +
          ' 次，结束速度 ' +
          v.kmh.toFixed(1) +
          ' km/h。';
        d.append(h, p);
        return d;
      }),
    ]);
}
function syncExercise() {
  const kind = el('exercise').value;
  el('seed-label').hidden = el('seed').disabled = kind !== 'bend-training';
  el('drag-base-label').hidden = el('drag-base').disabled = !['link', 'drag'].includes(kind);
  el('drag-base').required = ['link', 'drag'].includes(kind);
}
async function selectReport(id) {
  const ticket = ++serial,
    next = await api('/' + encodeURIComponent(id));
  if (ticket !== serial) return;
  report = next;
  const url = new URL(location.href);
  const sameReport = url.searchParams.get('run') === id;
  url.searchParams.set('run', id);
  if (!sameReport) url.hash = '';
  const landing = report.kind === 'landing',
    drag = report.kind === 'drag',
    link = report.kind === 'link',
    special = landing || drag || link;
  if (special) {
    url.searchParams.delete('iteration');
    url.searchParams.delete('section');
  }
  history.replaceState(null, '', url);
  el('section').parentElement.hidden = el('iteration').parentElement.hidden = special;
  el('bend-results').hidden = special;
  el('link-results').hidden = !link;
  el('drag-results').hidden = !drag;
  el('landing-results').hidden = !landing;
  el('exercise').value = report.kind ?? 'bend-training';
  if (drag || link) el('drag-base').value = report.baseId;
  syncExercise();
  if (special) {
    if (landing) showLanding(report);
    else if (link) showLink(report);
    else showDrag(report);
    el('result').hidden = false;
    return;
  }
  el('iteration').replaceChildren(
    ...report.rows[0].evaluations.map((e) =>
      option(
        e.iteration === 0
          ? 'PPO 更新前'
          : (e.iteration <= 8 ? '技巧练习' : '分段竞速') + ' · 第 ' + e.iteration + ' 轮',
        e.iteration,
      ),
    ),
  );
  el('section').replaceChildren(option('首个急右弯', 'sharp'));
  if (report.version >= 2) el('section').add(option('上坡后的高速缓弯', 'gentle'));
  el('protocol').textContent =
    '每组 16 轮，每轮 ' +
    report.perBatch +
    ' 次入弯。' +
    (report.version >= 2
      ? '前 8 轮按同入口试跑结果练习普通转向或单漂小喷，后 8 轮按相对普通转向节省的时间计分。两阶段发生碰撞或未通过均得 −5 分。技巧阶段按参考跑法选择普通转向或完成单漂小喷得 4 分，另加节省的秒数。竞速阶段每节省 1 秒得 8 分。'
      : '前 8 轮练习单漂小喷，后 8 轮按相对普通转向节省的时间计分。');
  const round = sameReport && url.searchParams.get('iteration');
  el('iteration').value =
    round && report.rows[0].evaluations.some((e) => String(e.iteration) === round)
      ? round
      : String(report.batches * 2);
  if (sameReport && report.version >= 2 && url.searchParams.get('section') === 'gentle')
    el('section').value = 'gentle';
  el('provenance').textContent =
    '种子 ' +
    report.seed +
    '。训练使用 ' +
    report.trainEntries.length +
    ' 种入口，评估使用另外 ' +
    report.testEntries.length +
    ' 种。示范组先模仿 ' +
    report.scripts.length +
    ' 段模拟示范和 ' +
    report.humanIds.length +
    ' 段符合条件的真人录像。筛选模拟示范另用 ' +
    report.teacherTrials +
    ' 次试跑。';
  el('loss').replaceChildren();
  report.rows[0].history.forEach((h, i) => {
    const b = report.rows[1].history[i];
    row(el('loss'), [
      h.iteration,
      h.phase === 'skill' ? '技巧练习' : '分段竞速',
      h.skill + ' / ' + h.count,
      b.skill + ' / ' + b.count,
      h.loss.toFixed(3),
      b.loss.toFixed(3),
    ]);
  });
  showRepeat(report.repeat);
  el('artifact').href = './api/bend-training/' + id;
  el('result').hidden = false;
  display();
}
async function refresh() {
  clearTimeout(timer);
  const state = await api();
  el('start').disabled = !!state.active;
  if (state.active) {
    pendingId = state.active.id;
    el('status').textContent =
      modes[state.active.mode] + ' · ' + state.active.iteration + ' / ' + state.active.total + ' 轮';
  } else
    el('status').textContent =
      state.error ||
      (!state.history.length ? '尚无完成的首弯实验。' : '已完成 ' + state.history.length + ' 次对照训练。');
  const latest = state.history[0]?.id,
    urlId = new URL(location.href).searchParams.get('run');
  const id = state.history.some((r) => r.id === pendingId)
    ? pendingId
    : (state.history.find((r) => r.id === urlId)?.id ?? latest);
  if (!state.active) pendingId = undefined;
  const selectedBase = el('drag-base').value;
  el('drag-base').replaceChildren(
    ...state.history
      .filter((r) => r.dragBase)
      .map((r) => option(new Date(r.completedAt).toLocaleString('zh-CN') + ' · 种子 ' + r.seed, r.id)),
  );
  if (!el('drag-base').options.length) el('drag-base').add(option('请先完成弯道与连续起漂训练', ''));
  if (state.history.some((r) => r.id === selectedBase && r.dragBase)) el('drag-base').value = selectedBase;
  el('history').replaceChildren(
    ...state.history.map((r) =>
      option(
        new Date(r.completedAt).toLocaleString('zh-CN') +
          (r.kind === 'landing'
            ? ' · 落地飘'
            : r.kind === 'link'
              ? ' · Link 双喷 · 种子 ' + r.seed
              : r.kind === 'drag'
                ? ' · 首弯拖漂'
                : ' · 种子 ' + r.seed),
        r.id,
      ),
    ),
  );
  if (id) {
    el('history').value = id;
    if (report?.id !== id) await selectReport(id);
  }
  if (state.active) timer = setTimeout(() => refresh().catch(showError), 1500);
}
function showError(e) {
  el('status').textContent = e.message;
  el('start').disabled = false;
}
el('exercise').onchange = syncExercise;
el('history').onchange = () => selectReport(el('history').value).catch(showError);
el('iteration').onchange = el('section').onchange = display;
el('start-form').onsubmit = async (event) => {
  event.preventDefault();
  el('start').disabled = true;
  el('status').textContent = '正在启动训练…';
  try {
    const job = await api('', {
      kind: el('exercise').value,
      ...(!el('drag-base').disabled && { baseId: el('drag-base').value }),
      ...(!el('seed').disabled && { seed: Number(el('seed').value) }),
    });
    pendingId = job.id;
    await refresh();
  } catch (e) {
    showError(e);
  }
};
syncExercise();
refresh().catch(showError);
