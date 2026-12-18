import { median, planId } from '../core/scoring.mjs';
import { runUnderLock } from '../../shared/process-lock.mjs';
// Continuously compare the live search winner to a frozen reference on complete races.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { atomicJson, readJson } from '../../../apps/training-lab/src/storage.mjs';
import { raceHighway } from '../core/highway-driving.mjs';

const lab = path.resolve(process.argv[2] ?? 'results/highway-evolution/live');
const mode = process.argv[3] ?? 'once';
assert.ok(['once', 'continuous'].includes(mode));
const dir = path.join(lab, 'verified');
mkdirSync(dir, { recursive: true });
runUnderLock(dir, 'verify.lock', 'KART_VERIFICATION_LOCK');
const stateFile = path.join(dir, 'standings.json');
function initialState() {
  const seed = readJson(path.join(lab, 'reviews/efa923577212bf98f57f/report.json'));
  return {
    version: seed.version,
    champion: { id: seed.id, plan: seed.plan, generation: seed.generation, centralMs: seed.row.timeMs },
    seen: [seed.id],
    last: null,
  };
}
const state = existsSync(stateFile) ? readJson(stateFile) : initialState();
const fixed = [0, 0.54, -0.26, 1.89, -0.133, 1.037, 0.87, -1.31, -1.54, -1.6175, 1.3415];
function freshOffsets(id, count = 23, used = fixed) {
  const occupied = new Set(used);
  return Array.from({ length: count }, (_, i) => {
    const bucket =
      createHash('sha256')
        .update(id + '/' + i)
        .digest()
        .readUInt32BE(0) /
      2 ** 32;
    let micro = Math.round((-2 + (4 * (i + bucket)) / count) * 1e6);
    const step = i === count - 1 ? -1 : 1;
    while (occupied.has(micro / 1e6)) micro += step;
    occupied.add(micro / 1e6);
    return micro / 1e6;
  });
}
function noPairedLoss(group) {
  return group.rows.every(({previous, candidate}) => candidate.completed &&
    candidate.timeMs <= previous.timeMs && candidate.collisions <= previous.collisions);
}
async function verifyRare(previous, candidate, first, fresh) {
  if (!noPairedLoss(first) || !noPairedLoss(fresh)) return { pass: false, groups: [] };
  const used = [...fixed, ...fresh.rows.map(r => r.offset)];
  const groups = [];
  for (const label of ['a', 'b']) {
    const offsets = freshOffsets('paired-dominance-v1/' + previous.id + '/' + candidate.id + '/' + label, 101, used);
    used.push(...offsets);
    const group = await compare(previous, candidate, offsets);
    const improvements = group.rows.filter(({previous, candidate}) =>
      candidate.timeMs < previous.timeMs || candidate.collisions < previous.collisions);
    const distinct = new Set(improvements.map(r => JSON.stringify([r.previous, r.candidate]))).size;
    const pass = noPairedLoss(group) && distinct >= 2;
    groups.push({ ...group, pass, distinctImprovements: distinct });
    if (!pass) return { pass: false, groups };
  }
  return { pass: true, groups };
}
function brief(r) {
  return {
    completed: r.completed,
    timeMs: r.timeMs,
    collisions: r.collisions,
    contacts: r.sectors.filter((s) => s.contacts).map((s) => [s.key, s.contacts]),
  };
}
async function compare(a, b, offsets) {
  const rows = [];
  for (const offset of offsets) {
    const previous = brief(await raceHighway(a.plan, offset));
    const candidate = brief(await raceHighway(b.plan, offset));
    rows.push({ offset, previous, candidate });
  }
  const summary = (key) => ({
    completed: rows.filter((x) => x[key].completed).length,
    medianMs: median(rows.map((x) => x[key].timeMs)),
    worstMs: Math.max(...rows.map((x) => x[key].timeMs)),
    collisions: rows.reduce((n, x) => n + x[key].collisions, 0),
  });
  const previous = summary('previous'),
    candidate = summary('candidate');
  const savedMs = median(rows.map((x) => x.previous.timeMs - x.candidate.timeMs));
  const pass =
    candidate.completed === rows.length &&
    candidate.collisions <= previous.collisions &&
    candidate.worstMs <= previous.worstMs &&
    savedMs >= 0 &&
    (candidate.collisions < previous.collisions || candidate.worstMs < previous.worstMs || savedMs > 0);
  return { pass, previous, candidate, savedMs, rows };
}
function publish() {
  if (state.last) {
    const file = path.join(dir, 'duels', state.last.challenger + '.json');
    if (!existsSync(file)) atomicJson(file, state.last);
  }
  const latest = state.last;
  const lines = [
    '# 城镇高速跨起点复验',
    '',
    '当前参考组合 `' +
      state.champion.id +
      '`，来自持续搜索第 ' +
      state.champion.generation +
      (state.champion.parent ? ' 代的逐弯微调。中央起点两圈 ' : ' 代。中央起点两圈 ') +
      (state.champion.centralMs / 1000).toFixed(3) +
      ' 秒。',
    '',
    '累计完成 ' +
      (state.seen.length - 1) +
      ' 次候选对照。当前固定 11 个起点，第一轮通过后再跑分层抽取的 23 个起点。两轮均要求全部完赛、碰撞次数和最差时间不增加、配对节时中位数非负，且至少一项严格改善。',
    '',
    '与当前参考仅有局部改动的候选可以额外申请罕见情况复验。常规组未达到取胜条件时，须在全部 11 + 23 场逐场均完赛、用时与碰撞均不增加，再在两批各 101 个新起点逐场满足同样条件，且每批至少两种不同成绩严格改善。',
  ];
  if (latest)
    lines.push(
      '',
      '最近复验第 ' +
        latest.generation +
        ' 代，' +
        (latest.promoted ? '采用新组合' : '保留原组合') +
        '。[本次逐场成绩](duels/' +
        latest.challenger +
        '.json)',
    );
  lines.push(
    '',
    '[当前参考跑法的中央回放](http://127.0.0.1:8790/drive.html?evolution=' +
      state.champion.id +
      '&at=0) · [当前参数和最近一次对照](standings.json)',
    '',
  );
  const file = path.join(dir, '进度.md');
  writeFileSync(file + '.tmp', lines.join('\n'));
  renameSync(file + '.tmp', file);
}
if (!existsSync(stateFile)) atomicJson(stateFile, state);
publish();
async function publishReplay() {
  const { id, plan, generation, centralMs } = state.champion;
  if (existsSync(path.join(lab, 'reviews', id, 'README.md'))) return;
  const sample = await raceHighway(plan, 0);
  assert.equal(sample.timeMs, centralMs);
  const frozen = path.join(dir, 'current-replay-input.json');
  atomicJson(frozen, {
    version: state.version,
    sourceGeneration: generation,
    parent: state.champion.parent,
    candidate: { id, plan, sample },
  });
  const script = fileURLToPath(new URL('./review-highway.mjs', import.meta.url));
  const child = spawnSync(process.execPath, [...process.execArgv, script, lab, frozen], {
    stdio: 'inherit',
  });
  if (child.status !== 0) console.error('回放生成未完成，将在下一轮重试', id);
}
do {
  const live = readJson(path.join(lab, 'search.json'));
  if (live.version !== state.version) {
    const upgrades = readJson(fileURLToPath(new URL('./highway-checkpoint-upgrades.json', import.meta.url)));
    assert.equal(upgrades[state.version], live.version);
    const frozen = readJson(path.join(lab, 'reviews', state.champion.id, 'report.json'));
    for (const row of [frozen.row, ...frozen.paired.map(p => p.row)])
      assert.deepEqual(await raceHighway(state.champion.plan, row.offset), row);
    state.version = live.version;
    atomicJson(stateFile, state);
  }
  const best = live.elites[0];
  assert.equal(best.id, live.validation.id);
  const entries = [
    { id: best.id, plan: best.plan, generation: live.validation.generation, centralMs: best.sample.timeMs },
  ];
  const seedFile = path.join(lab, 'seed-candidates.json');
  const nominations = existsSync(seedFile) ? readJson(seedFile) : [];
  const sweepFile = path.join(lab, 'sweep', 'status.json');
  const pending = existsSync(sweepFile) && readJson(sweepFile).pending;
  if (pending) nominations.push(pending);
  for (const seed of nominations) {
    if (seed.parent && Number.isSafeInteger(seed.sourceGeneration) && !state.seen.includes(seed.id)) {
      assert.equal(
        planId(seed.plan),
        seed.id,
      );
      const central = await raceHighway(seed.plan, 0);
      entries.push({
        id: seed.id,
        plan: seed.plan,
        parent: seed.parent,
        generation: seed.sourceGeneration,
        centralMs: central.timeMs,
        ...(seed.verifyRare === true && { verifyRare: true }),
      });
    }
  }
  for (const candidate of entries) {
    if (state.seen.includes(candidate.id)) continue;
    const previous = state.champion;
    const first = await compare(previous, candidate, fixed);
    const rareRequested = candidate.verifyRare && candidate.parent === previous.id &&
      candidate.plan.length === previous.plan.length &&
      candidate.plan.filter((g, i) => JSON.stringify(g) !== JSON.stringify(previous.plan[i])).length === 1;
    const fresh = first.pass || (rareRequested && noPairedLoss(first))
      ? await compare(previous, candidate, freshOffsets(candidate.id)) : null;
    const ordinary = first.pass && fresh?.pass;
    const rare = !ordinary && rareRequested && fresh ? await verifyRare(previous, candidate, first, fresh) : null;
    const promoted = Boolean(ordinary || rare?.pass);
    state.last = {
      previous: previous.id,
      challenger: candidate.id,
      plan: candidate.plan,
      generation: candidate.generation,
      parent: candidate.parent,
      first,
      fresh,
      ...(rare && { rare }),
      promoted,
      at: new Date().toISOString(),
    };
    if (promoted) state.champion = candidate;
    state.seen.push(candidate.id);
    atomicJson(stateFile, state);
    publish();
    console.log(
      candidate.generation,
      candidate.id,
      promoted ? '采用' : '保留',
      first.savedMs,
      fresh?.savedMs,
    );
  }
  await publishReplay();
  if (mode === 'continuous') await wait(8000);
} while (mode === 'continuous');
