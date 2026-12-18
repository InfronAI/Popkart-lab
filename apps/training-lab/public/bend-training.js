import { dragPlanLabel, median, summarizeLink } from './controls.js';
const el = (id) => document.getElementById(id);
const modes = {
  link: 'First turn Link training and evaluation',
  drag: 'First turn drift training and evaluation',
  landing: 'Landing drift training and evaluation',
  scratch: 'Zero-Shot PPO',
  imitation: 'Demo Pre-training + PPO',
  prepare: 'Prepare for same entry trial run and demonstration',
  repeat: 'First Corner Continuous Drift Specialization',
};
const seconds = (ms) => (Number.isFinite(ms) ? (ms / 1000).toFixed(3) + ' s' : '—');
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
  if (!res.ok) throw Error(body.error || 'Load failed');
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
  label.textContent = r.exit ? seconds(r.ms) : 'Failed';
  const action = r.actions?.[0],
    chosen =
      action === undefined || action === 0
        ? 'Normal Steering'
        : 'Move along entry direction after turn ' +
          [0, 19, 27, 35, 43][action] +
          ' m, holding key ' +
          ([96, 160, 224, 288, 352][r.actions[1]] ?? '—') +
          ' ms';
  p.textContent =
    chosen +
    'Collision ' +
    r.collisions +
    ' times, actual drift initiation ' +
    r.accepted +
    ' times,' +
    (r.short ? 'Mini-boost triggered' : 'Mini-boost not triggered') +
    '.' +
    (r.exit ? 'Exit speed ' + r.kmh.toFixed(1) + ' km/h.' : '');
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
      replay.textContent = 'Replay 3D ↗';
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
      saved === null ? '—' : saved + ' ms',
      replay,
    ]);
  }
  selected.forEach((k) =>
    row(el('entries'), [
      report.baselines[k].gate.speed.toFixed(1) + ' km/h',
      report.testEntries[k].offset + ' m',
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
    'Fixed first drift strategy of demo group’s 16th round, deciding whether to drift again upon releasing drift key. Compare ' +
    model.samples.length +
    ' training entries for ' +
    model.plans.length +
    ' schemes, estimate each scheme’s score by the three closest car states, then evaluate with another ' +
    rows.length +
    ' entries. Skill priority rewards two valid drifts and two independent mini-boosts, time priority selects by finish time.';
  for (const [key, name] of [
    ['single', 'First Drift Baseline'],
    ['practice', 'Technique Priority'],
    ['pace', 'Time Priority'],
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
    link.textContent = 'Replay 3D ↗';
    row(el('repeat-overview'), [
      name,
      clean.length + ' / ' + rows.length,
      clean.filter((r) => r[key].repeated).length,
      clean.filter((r) => r[key].doubleBoost).length,
      gain === null ? '—' : gain + ' ms',
      charge === null ? '—' : charge.toFixed(1) + ' percent',
      link,
    ]);
  }
  for (const r of rows) {
    row(el('repeat-entries'), [
      r.gate.speed.toFixed(1) + ' km/h / ' + r.entry.offset + ' m',
      ...['single', 'practice', 'pace'].map((key) => {
        const v = r[key],
          plan = model.plans[v.action ?? 0];
        const details = document.createElement('details'),
          label = document.createElement('summary'),
          p = document.createElement('p');
        label.textContent = v.exit ? seconds(v.ms) : 'Failed';
        p.textContent =
          (plan
            ? 'After first drift key release ' + plan.waitMs + ' ms drift initiation, holding key ' + plan.holdMs + ' ms.'
            : 'Retain first drift.') +
          'Actually accepted ' +
          v.accepted +
          ' drifts, collision ' +
          v.collisions +
          ' times,' +
          (v.doubleBoost ? 'triggered two mini-boosts.' : 'Did not trigger two mini-boosts.') +
          'Split entry ' +
          v.refills +
          ' cans, nitro bar at end ' +
          v.gaugePct.toFixed(1) +
          '%.';
        details.append(label, p);
        return details;
      }),
    ]);
  }
}
function showLanding(report) {
  const { model, rows } = report;
  const labels = { normal: 'Normal Steering', air: 'Air pre-press', ground: 'Press on landing', learned: 'Learning strategy' };
  const central = rows.find((r) => r.entry.speed === 185 && r.entry.offset === 0);
  el('landing-method').textContent =
    'using ' +
    model.samples.length +
    ' entries to trial run ' +
    model.plans.length +
    ' schemes, then in ' +
    rows.length +
    ' reserved entries for evaluation. Model finds the three closest training car states by air speed, lateral, and vertical velocity. Safe passage scores by seconds saved relative to normal steer, collision or not passing scores -10. Both button controls retain grounded key hold duration selected by model, using same route and pre-turn braking.';
  el('landing-overview').replaceChildren();
  el('landing-rows').replaceChildren();
  for (const [key, label] of Object.entries(labels)) {
    const clean = rows.filter((r) => r[key].exit);
    const gain = median(clean.filter((r) => r.normal.exit).map((r) => r.normal.ms - r[key].ms));
    const link = document.createElement('a');
    link.textContent = 'Replay 3D ↗';
    link.href =
      './drive.html?' +
      new URLSearchParams({ bend: report.id, checkpoint: 'landing-' + key, at: central[key].takeoff.ms });
    row(el('landing-overview'), [
      label,
      clean.length + ' / ' + rows.length,
      clean.filter((r) => r[key].landingDrift).length + ' / ' + rows.length,
      gain === null ? '—' : gain + ' ms',
      link,
    ]);
  }
  for (const r of rows)
    row(el('landing-rows'), [
      r.learned.takeoff.speed.toFixed(1) + ' km/h / ' + r.entry.offset + ' m',
      r.normal.landing - r.normal.takeoff.ms + ' ms',
      ...Object.keys(labels).map((key) => {
        const v = r[key],
          d = document.createElement('details'),
          head = document.createElement('summary'),
          p = document.createElement('p');
        head.textContent = v.exit ? seconds(v.ms) : 'Failed';
        const drift =
          v.request == null
            ? 'Normal steer.'
            : 'Relative to landing, press drift ' +
              (v.request - v.landing) +
              ' ms,' +
              (v.outcome === 'pending-contact'
                ? 'engine waits for landing.'
                : 'Engine recorded ' + (v.outcome === 'accepted' ? 'Directly accepted' : v.outcome) + '.') +
              'First grounded drift sampled at ' +
              (v.physicalStart == null ? '—' : v.physicalStart - v.landing + ' ms') +
              '.';
        p.textContent = drift + 'Collisions ' + v.collisions + ' times, exit speed ' + v.kmh.toFixed(1) + ' km/h.';
        d.append(head, p);
        return d;
      }),
    ]);
  el('landing-download').href = './api/bend-training/' + report.id;
}
function showDrag(report) {
  const { rows, model } = report;
  const labels = { single: 'Stock Single Drift', practice: 'Drift priority', charge: 'Nitro charge priority', pace: 'Time Priority' };
  el('drag-method').textContent =
    'Fixed seed ' +
    report.baseSeed +
    ' ’s demo group 16th round entry model. Upon key release, select from ' +
    model.plans.length +
    ' steer schemes based on the three closest training car states. Training used ' +
    model.samples.length +
    ' key release car states. Three targets score by continuous slide time, net nitro charge, and split time respectively, collision or failure to pass scores -10.';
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
    link.textContent = 'Replay 3D ↗';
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
      diff((r) => r[k].duration - r.single.duration, ' ms'),
      diff((r) => r[k].charge - r.single.charge, ' percent', 1),
      diff((r) => r.single.ms - r[k].ms, ' ms'),
      link,
    ]);
  }
  for (const r of rows)
    row(el('drag-rows'), [
      r.gate.speed.toFixed(1) + ' km/h / ' + r.entry.offset + ' m',
      ...Object.keys(labels).map((k) => {
        const v = r[k],
          d = document.createElement('details'),
          h = document.createElement('summary'),
          p = document.createElement('p');
        h.textContent = v.exit ? seconds(v.ms) : 'Failed';
        const plan = v.plan;
        p.textContent =
          dragPlanLabel(plan) +
          '.' +
          'Continuous slide ' +
          v.duration +
          ' ms (' +
          v.distance.toFixed(1) +
          ' m), net nitro charge ' +
          v.charge.toFixed(1) +
          ' percent, entry ' +
          v.refills +
          ' cans. Actual drift initiation ' +
          v.accepted +
          ' times, collision ' +
          v.collisions +
          ' times.';
        d.append(h, p);
        return d;
      }),
    ]);
}
function showLink(report) {
  const { rows, model } = report,
    labels = { single: 'Stock Single Drift', ordinary: 'Refuel then Counter-Steer', practice: 'Link Priority', pace: 'Time Priority' };
  const central = rows.find((r) => r.entry.speed === 185 && r.entry.offset === 0);
  el('link-method').textContent =
    'Retain seed ' +
    report.baseSeed +
    ' ’s demo group 16th round entry strategy. Trial run ' +
    model.samples.length +
    ' key release car states for ' +
    model.plans.length +
    ' schemes, then in ' +
    rows.length +
    ' reserved entries for evaluation. Both double boost controls use same second drift timing, key hold, and counter-steer duration.';
  el('link-origin').href = './bend-training.html?run=' + report.baseId + '&section=sharp&iteration=16';
  el('link-download').href = './api/bend-training/' + report.id;
  el('link-overview').replaceChildren();
  el('link-rows').replaceChildren();
  for (const [key, label] of Object.entries(labels)) {
    const stats = summarizeLink(rows, key);
    const link = document.createElement('a');
    link.textContent = 'Replay 3D ↗';
    link.href =
      './drive.html?' +
      new URLSearchParams({
        bend: report.id,
        checkpoint: 'link-' + key,
        at: central[key].releaseMs ?? central.gate.time,
      });
    const millis = (n) => (n === null ? '—' : n + ' ms');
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
      r.gate.speed.toFixed(1) + ' km/h / ' + r.entry.offset + ' m',
      ...Object.keys(labels).map((key) => {
        const v = r[key],
          d = document.createElement('details'),
          h = document.createElement('summary'),
          p = document.createElement('p');
        h.textContent = v.exit ? seconds(v.ms) : 'Failed';
        p.textContent =
          'Second drift ' +
          seconds(v.second) +
          ', Counter-steer ' +
          seconds(v.counter) +
          'Actual mini-boost ' +
          (v.boosts.map(seconds).join(', ') || '0 times') +
          'Collision ' +
          v.collisions +
          ' times, exit speed ' +
          v.kmh.toFixed(1) +
          ' km/h.';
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
          ? 'Before PPO update'
          : (e.iteration <= 8 ? 'Skill practice' : 'Split race') + ' · Round ' + e.iteration + ' Round',
        e.iteration,
      ),
    ),
  );
  el('section').replaceChildren(option('First sharp right turn', 'sharp'));
  if (report.version >= 2) el('section').add(option('High-speed gentle turn after uphill', 'gentle'));
  el('protocol').textContent =
    '16 rounds per set, each round ' +
    report.perBatch +
    ' entries.' +
    (report.version >= 2
      ? 'First 8 rounds practice normal steer or single drift mini-boost based on same entry test run results, last 8 rounds scored based on time saved relative to normal steer. Collision or failure to pass in either phase results in -5 points. Skill phase awards 4 points for choosing normal steer or completing single drift mini-boost based on reference run, plus saved time. Race phase awards 8 points per second saved.'
      : 'First 8 rounds practice single drift mini-boost, last 8 rounds scored based on time saved relative to normal steer.');
  const round = sameReport && url.searchParams.get('iteration');
  el('iteration').value =
    round && report.rows[0].evaluations.some((e) => String(e.iteration) === round)
      ? round
      : String(report.batches * 2);
  if (sameReport && report.version >= 2 && url.searchParams.get('section') === 'gentle')
    el('section').value = 'gentle';
  el('provenance').textContent =
    'Seed ' +
    report.seed +
    'Training uses ' +
    report.trainEntries.length +
    ' entries, evaluation uses ' +
    report.testEntries.length +
    ' entries. Demonstration group first imitates ' +
    report.scripts.length +
    ' segments of simulated demonstration and ' +
    report.humanIds.length +
    ' segments of qualifying real-life recordings. Filtering simulated demonstration uses ' +
    report.teacherTrials +
    ' test runs.';
  el('loss').replaceChildren();
  report.rows[0].history.forEach((h, i) => {
    const b = report.rows[1].history[i];
    row(el('loss'), [
      h.iteration,
      h.phase === 'skill' ? 'Skill practice' : 'Split race',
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
      modes[state.active.mode] + ' · ' + state.active.iteration + ' / ' + state.active.total + ' Round';
  } else
    el('status').textContent =
      state.error ||
      (!state.history.length ? 'No completed first turn experiments yet.' : 'Completed ' + state.history.length + ' control training sessions.');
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
      .map((r) => option(new Date(r.completedAt).toLocaleString('en-US') + ' · Seed ' + r.seed, r.id)),
  );
  if (!el('drag-base').options.length) el('drag-base').add(option('Please complete turn and continuous drift initiation training first', ''));
  if (state.history.some((r) => r.id === selectedBase && r.dragBase)) el('drag-base').value = selectedBase;
  el('history').replaceChildren(
    ...state.history.map((r) =>
      option(
        new Date(r.completedAt).toLocaleString('en-US') +
          (r.kind === 'landing'
            ? ' · Landing drift'
            : r.kind === 'link'
              ? ' · Link double boost · Seed ' + r.seed
              : r.kind === 'drag'
                ? ' · First turn drag drift'
                : ' · Seed ' + r.seed),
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
  el('status').textContent = 'Starting training...';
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
