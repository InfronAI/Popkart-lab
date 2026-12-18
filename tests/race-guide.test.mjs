import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { guideHash, guideSource, lapEnds, laps, sections } from '../apps/training-lab/ui/dashboard/race-sections.js';
import { resultDir, tickMs, records, sameTick, gateSource } from '../apps/training-lab/ui/dashboard/search-history.js';

const source = suffix => new URL(`../${resultDir}/${guideSource}.${suffix}`, import.meta.url);

test('两圈分段覆盖从起步到终点的每个按键步，跨圈不重叠', () => {
  assert.deepEqual(lapEnds.map(step => step * tickMs), [45632, 90192]);
  assert.equal(records.at(-1).ms, lapEnds[1] * tickMs);
  assert.equal(laps[0].length, laps[1].length);
  assert.equal(sections[0].start, 0);
  for (const [i, part] of sections.entries()) {
    assert.equal(part.number, i + 1);
    assert.equal(part.end, sections[i+1]?.start ?? lapEnds[1]);
    assert.ok(part.end > part.start && part.end <= lapEnds[part.lap]);
    assert.ok(part.title && part.why && part.cues.length, part.title);
    assert.doesNotMatch(part.why + (part.proof ?? ''), /@|#|\d{4}|\d+\s*(?:行|帧|步|ms)/, part.title);
    assert.ok(laps[1-part.lap][part.index]);
    let previous = part.start - 1;
    for (const [row, text] of part.cues) {
      assert.ok(row > previous && row < part.end, part.title + ' ' + row);
      assert.ok(text.trim());
      assert.doesNotMatch(text, /@|#|\d{4}|\d+\s*(?:行|帧|步|ms)/, part.title);
      previous = row;
    }
  }
});

test('980a1 复验摘要、全部行内按键和操作注解与逐步数据一致', t => {
  if (!existsSync(source('guide.json'))) return t.skip('未安装 980a1 分段档案');
  const guide = JSON.parse(readFileSync(source('guide.json')));
  const bytes = readFileSync(source('trajectory.json'));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), guideHash);
  assert.equal(guide.sourceSHA256, guideHash);
  const { ticks } = JSON.parse(bytes);
  assert.deepEqual(guide.summary, JSON.parse(readFileSync(source('json'))).summary);
  // The guide is tied to its exact replay even when another route ties the clock.
  const demonstration = sameTick.find(item => item.name === '980a1');
  assert.ok(demonstration);
  assert.equal(Math.ceil(demonstration.gate / tickMs) * tickMs, guide.summary.finishMs);
  const evidencePath = new URL('../' + gateSource(demonstration), import.meta.url);
  if (existsSync(evidencePath)) {
    const evidence = JSON.parse(readFileSync(evidencePath));
    assert.equal(evidence.closestGate, demonstration.name);
    assert.equal(evidence.exports[demonstration.name].prefix, guideSource);
  }
  assert.equal(guide.samples.length, ticks.length);
  assert.equal(ticks.length, lapEnds[1]);
  const bits = [4,8,1,2,16,32,0,0,64];
  let mask = 0;
  for (const { tick, edges } of ticks) {
    const changes = edges.map(({action,down}) => {
      const bit = bits[action];
      mask = down ? mask | bit : mask & ~bit;
      return down ? bit : -bit;
    });
    assert.deepEqual(guide.changes[tick] ?? [], changes);
    assert.equal(guide.samples[tick][6], mask);
  }
  const rows = new Set(), totals = {};
  for (const [row, type, count] of guide.events) {
    rows.add(row);
    totals[type] = (totals[type] || 0) + (type === 'graze' ? 1 : count);
  }
  for (const part of sections) {
    assert.ok(rows.has(part.start) || [0,lapEnds[0]].includes(part.start));
    for (const [row, , kind] of part.cues) {
      if (kind === 'Ctrl') assert.ok(guide.changes[row]?.includes(32), part.title);
      else if (kind === '路标') assert.ok(guide.samples[row], part.title);
      else {
        assert.equal(kind, undefined);
        assert.ok(rows.has(row) || [0,lapEnds[0]].includes(row), part.title + ' ' + row);
      }
    }
  }
  assert.deepEqual(totals, { drift:39, grip:39, short:83, gain:31, nitro:31, ex:4, dual:21, graze:6, jump:9, land:9 });
  const instructions = new Map(sections.flatMap(part => part.cues));
  for (const [row, type, count] of guide.events) {
    if (type !== 'nitro') continue;
    const cue = instructions.get(row);
    assert.ok(cue?.includes('Ctrl'), `开氮提示应该定位到按键时刻 ${row}`);
    const mode = guide.samples[row - 1][7];
    if (mode === 2 || mode === 10) {
      const presses = guide.changes[row].filter(key => key === -1 || key === 1 || key === 32);
      assert.deepEqual(presses.slice(0, 3 * count), Array(count).fill([-1, 1, 32]).flat());
      assert.match(cue, /松.*↑.*按回.*Ctrl/);
    }
    if (count === 2) assert.match(cue, /两次/);
  }
  const bridge = laps[0][14];
  const [[open], [press], [pass]] = bridge.cues;
  const events = guide.events.filter(([i]) => i >= open && i < bridge.end);
  assert.deepEqual(events.map(([, type]) => type), ['nitro', 'gain', 'dual']);
  const [, [refill], [dual]] = events;
  assert.ok(open < refill && refill < press && press < dual && dual < pass);
  assert.ok((press - open) * tickMs > 500 && (press - open) * tickMs < 1000);
  assert.deepEqual([open,refill,dual,pass].map(i => guide.samples[i][5]), [0,1,1,1]);
  const [[useSecond], [pressSecond]] = laps[1][14].cues;
  assert.deepEqual([useSecond - 1, useSecond, pressSecond].map(i => guide.samples[i][5]), [2,1,1]);
  assert.ok(Math.abs((pressSecond - useSecond) * tickMs - 800) < 50);
  assert.deepEqual(guide.events.filter(([i]) => i >= 9270 && i <= 9352), [
    [9270, 'drift', 1], [9333, 'grip', 1], [9346, 'drift', 1], [9347, 'grip', 1], [9352, 'dual', 1],
  ]);
  assert.match(laps[1][15].cues[2][1], /收漂.*Ctrl.*Shift.*双加速/);
  const crossLine = guide.events.filter(([i, kind]) => i >= laps[0].at(-1).start && i < laps[1][0].end && kind === 'short');
  assert.deepEqual(crossLine.map(([i]) => i), [5581,5643,5679,5741]);
  assert.deepEqual([lapEnds[0] - 1, lapEnds[0]].map(i => guide.samples[i][5]), [2,2]);
  assert.deepEqual(guide.events.filter(([, kind]) => kind === 'ex').map(([i]) => i), [1758,4904,7323,10471]);
  const count = (part, event) => guide.events.filter(([i, kind]) => part.start <= i && i < part.end && kind === event).length;
  assert.equal(count(laps[0][9], 'short'), 4);
  assert.equal(count(laps[1][7], 'jump'), 1);
  assert.equal(count(laps[1][16], 'short'), 4);
  assert.deepEqual(guide.events.filter(([i])=>i>=11040), [[11040,'gain',1],[11041,'short',1],[11041,'drift',1],[11042,'grip',1],[11103,'nitro',1],[11219,'dual',1]]);
  assert.deepEqual([11039,11040,11041,11103].map(i=>guide.samples[i][5]), [0,1,1,0]);
});

test('桥尾口令区分开氮按键、自动补气和双加速，旧的桥尾链接对应右侧通道', () => {
  const bridge = laps[0][14], nextLap = laps[1][14];
  assert.equal(bridge.number, 15);
  assert.deepEqual(bridge.cues.map(([row]) => row), [3260,3364,3468]);
  assert.match(bridge.cues[0][1], /第二次.*右侧护栏.*松.*↑.*按回.*Ctrl.*那罐/);
  assert.match(bridge.cues[1][1], /自动补回.*开氮.*按住 ↑ 不松.*大半秒.*Ctrl.*双加速/);
  assert.match(bridge.cues[1][1], /0\.8 秒/);
  assert.match(bridge.cues[2][1], /轻点 →.*先别漂.*下坡.*→ \+ Shift/);
  assert.match(bridge.why, /自动补回/);
  assert.match(bridge.proof, /刚亮.*按早.*两次 Ctrl.*0\.8 秒/);
  assert.match(bridge.cues[2][1], /隔离墩.*右.*下坡.*Shift/);
  assert.match(nextLap.cues[0][1], /两罐.*用一罐/);
});

test('桥尾补罐后立刻按会错过双加速，两次 Ctrl 隔约 0.8 秒能接上', t => {
  const path = new URL(`../${resultDir}/${guideSource}-bridge.json`, import.meta.url);
  if (!existsSync(path)) return t.skip('未安装桥尾按键对照档案');
  const { runs, sha256, tickMs: step } = JSON.parse(readFileSync(path));
  assert.equal(sha256, guideHash);
  assert.equal(step, tickMs);
  const original = runs.find(r => r.type === 'original');
  const [[, open], [, gain]] = original.events;
  const probe = delay => runs.find(r => r.type === 'gap' && r.lag === delay);
  assert.deepEqual(runs.find(r => r.type === 'hold').events.map(([kind]) => kind), ['gain', 'nitro']);
  assert.deepEqual(probe(gain + 1 - open).events.map(([kind]) => kind), ['nitro', 'gain']);
  const trained = probe(800 / step);
  assert.deepEqual(trained.events.map(([kind]) => kind), ['nitro', 'gain', 'dual']);
  assert.deepEqual(trained.trace, original.trace);
});

test('玩家末罐时机对照按各自的父方案计算得失', t => {
  const path = new URL(`../${resultDir}/v59-windows-final-nitro.json`, import.meta.url);
  if (!existsSync(path)) return t.skip('未安装末罐对照档案');
  const {runs} = JSON.parse(readFileSync(path));
  const changes = runs.flatMap(r => r.trials.map(trial => trial.hardCrashes ? null : trial.finishMs - r.control.finishMs));
  assert.equal(changes.length, 48);
  assert.deepEqual(changes.filter(ms => ms != null).sort((a,b)=>a-b), [64,64,80,80,80,80,80,80,96,96,96]);
});
