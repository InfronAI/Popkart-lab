import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { commands, workspace } from '../bin/commands.mjs';
import { median, planId, searchFitness, raceRank, compareRanks, compareRaces } from '../experiments/highway/core/scoring.mjs';
import { canonicalCode } from '../apps/training-lab/src/fingerprint.mjs';
import { compatibleRuntimeHash } from '../apps/training-lab/src/training-compat.mjs';

test('新的实验入口与旧 bootstrap 命令指向同一份源码', () => {
  const catalog = commands();
  const command = catalog.get('tune-highway-finish-entry');
  assert.equal(command.group, 'experiments/highway/tuning');
  const legacyPaths = [
    './tune-highway-finish-entry.mjs',
    './evolve-highway.mjs',
    './highway-driving.mjs',
    './highway-checkpoint-upgrades.json',
    './bin/legacy/evolve-highway.mjs',
    './bin/legacy/lab-client.mjs',
    './bin/legacy/prepare-rider-assets.mjs',
    './experiments/highway/core/scoring.mjs',
  ];
  const output = execFileSync(process.execPath, [
    '--import', './apps/training-lab/src/bootstrap.mjs', '--input-type=module',
    '-e', 'console.log(JSON.stringify(process.argv.slice(1).map(name => import.meta.resolve(name))))',
    ...legacyPaths,
  ], { cwd: fileURLToPath(workspace), encoding: 'utf8' });
  const expected = [
    command.url.href,
    catalog.get('evolve-highway').url.href,
    new URL('experiments/highway/core/highway-driving.mjs', workspace).href,
    new URL('experiments/highway/search/highway-checkpoint-upgrades.json', workspace).href,
    catalog.get('evolve-highway').url.href,
    new URL('experiments/shared/lab-client.mjs', workspace).href,
    new URL('tools/assets/prepare-rider-assets.mjs', workspace).href,
    new URL('experiments/highway/core/scoring.mjs', workspace).href,
  ];
  assert.deepEqual(JSON.parse(output), expected);
});

test('历史评分协议保留偶数样本的上中位数和方案指纹', () => {
  assert.equal(median([100, 50, 150, 200]), 150);
  assert.equal(planId({}), '44136fa355b3678a1146');
  const upgrades = JSON.parse(readFileSync(new URL('experiments/highway/search/highway-checkpoint-upgrades.json', workspace)));
  for (const [before, after] of Object.entries(upgrades)) {
    assert.match(before, /^[a-f0-9]{64}$/);
    assert.match(after, /^[a-f0-9]{64}$/);
  }
});

test('格式改动保持运行指纹，表达式和自动分号的语义参与指纹', () => {
  const body = 'export function sample(){ return 1 }';
  assert.equal(canonicalCode(body), canonicalCode('/* 说明 */ export function sample() { return 1; }'));
  assert.notEqual(canonicalCode(body), canonicalCode('export function sample(){return\n1}'));
  assert.notEqual(canonicalCode(body), canonicalCode(body.replace('1', '2')));
  assert.equal(compatibleRuntimeHash('unverified-runtime'), 'unverified-runtime');
});

test('配对起点评分依次比较未完赛数、碰撞、中位用时和最慢用时', () => {
  const race = (timeMs, collisions = 0, completed = true) => ({ completed, timeMs, collisions });
  const control = raceRank([race(200), race(100), race(300)]);
  assert.deepEqual(control, [0, 0, 200, 300]);
  for (const rows of [
    [race(50, 0, false), race(50), race(50)],
    [race(50, 1), race(50), race(50)],
    [race(201), race(201), race(201)],
    [race(100), race(200), race(301)],
  ]) assert.ok(compareRanks(raceRank(rows), control) > 0);
  assert.ok(compareRaces({ ...race(30, 0, false), progress: 0.9 },
    { ...race(20, 0, false), progress: 0.5 }) < 0);
});

test('搜索保留原标量排序并隔离实验用的碰撞优先协议', () => {
  const row = (timeMs, collisions = 0, completed = true) => ({ timeMs, collisions, completed, progress: 0.9 });
  const base = [row(1000), row(1100), row(1200)];
  const fastWithHit = [row(500, 1), row(600), row(700)];
  const weighted = searchFitness();
  const lex = searchFitness('lexicographic');
  assert.equal(weighted.rank(base), 0.65 * 1100 + 0.35 * 1200);
  assert.ok(weighted.compareRanks(weighted.rank(fastWithHit), weighted.rank(base)) < 0);
  assert.deepEqual(lex.rank(fastWithHit), [0, 1, 0, 700, 600]);
  assert.ok(lex.compareRanks(lex.rank(fastWithHit), lex.rank(base)) > 0);
  assert.ok(lex.compareRaces(row(5, 0, false), base[0]) > 0);
  assert.throws(() => searchFitness('unknown'));
});

test('历史实验检索按组合关键词定位正文，查无结果时给出数量', () => {
  const find = args => execFileSync(process.execPath, ['tools/research/find-history.mjs', ...args], {
    cwd: fileURLToPath(workspace), encoding: 'utf8',
  });
  assert.match(find(['首弯', '叠键', '拖漂']), /docs\/decisions\/[^\n]+\.md:\d+/);
  assert.match(find(['unknown-history-record-ffffffff']), /匹配 0 条/);
});
