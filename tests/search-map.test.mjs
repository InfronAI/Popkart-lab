import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { edges, lanes, nodes, stages, techniques } from '../apps/training-lab/ui/dashboard/search-techniques.js';
import { phases, records, sameTick, gateGroups, gateSource, targetMs, tickMs } from '../apps/training-lab/ui/dashboard/search-history.js';

const file = path => new URL('../' + path, import.meta.url);
const json = path => JSON.parse(readFileSync(file(path), 'utf8'));

test('搜索技术图谱的节点、连线、上游来源和阶段对应', () => {
  assert.deepEqual(lanes.flat().sort(), Object.keys(nodes).sort());
  for (const lane of lanes) assert.equal(lane.length, stages.length);
  for (const [from, to, type] of edges) {
    assert.ok(nodes[from] && nodes[to] && from !== to);
    assert.equal(type === 'proposed', [from, to].includes('coverage'));
  }
  for (const [id, node] of Object.entries(nodes)) {
    assert.ok(node.methods.length);
    assert.ok(edges.some(([from, to]) => id === from || id === to), id);
  }
  for (const method of techniques) assert.ok(existsSync(file(method.source)), method.source);
  assert.ok(techniques.some(t => t.name.includes('ChainLock')));
  assert.ok(techniques.some(t => t.name.includes('DAgger')));
});

test('技术演进只计整步突破，待验证方向和同帧改善不计入', () => {
  assert.deepEqual([...new Set(records.map(r => r.phase))], phases.map((_, i) => i));
  for (const [i, r] of records.entries()) {
    assert.ok(nodes[r.node] && r.node !== 'coverage' && r.change, r.name);
    assert.equal(r.ms % tickMs, 0);
    if (i) {
      assert.ok(r.ms < records[i-1].ms, r.name);
      assert.ok(r.phase >= records[i-1].phase);
    }
  }
  const best = records.at(-1).ms;
  assert.equal(records.find(r => r.name === 'CUDA v9').ms - best, 736);
  assert.equal((best - targetMs) / tickMs, 39);
  assert.equal(records.at(-1).file.endsWith('/v64-relay-977b-90192.json'), true);
  assert.equal(sameTick[0].name, records.at(-1).name);
  for (const [name, group] of gateGroups) {
    const record = records.find(r => r.name === name);
    for (const [i, r] of group.entries()) {
      assert.ok(r.change && r.stem, r.name);
      if (i) assert.ok(r.gate < group[i-1].gate, r.name);
      assert.equal(Math.ceil(r.gate / tickMs) * tickMs, record.ms);
    }
  }
});

// results/ is an optional local archive. The browser has no dependency on access to it.
test('历史成绩与本地两圈复验摘要一致', t => {
  const missing = [];
  let checked = 0;
  for (const r of records) {
    if (!existsSync(file(r.file))) { missing.push(r.name); continue; }
    const a = json(r.file).summary;
    assert.equal(a.finishMs, r.ms, r.name);
    assert.equal(a.lap1Ms + a.lap2Ms, r.ms, r.name);
    assert.deepEqual([a.physicsProfile, a.trackId, a.tickMs, a.laps, a.completed, a.airWall, a.dualBoostAuto],
      ['stock-1636', 'village_R01', tickMs, 2, true, false, false], r.name);
    assert.deepEqual([a.hardCrashes, a.autoResets, a.parityEndPosDiffM], [0, 0, 0], r.name);
    checked++;
  }
  for (const item of [...gateGroups.values()].flat()) {
    const path = gateSource(item);
    if (!existsSync(file(path))) { missing.push(item.name); continue; }
    const evidence = json(path);
    assert.equal(evidence.finishes?.[item.key ?? item.name]?.gateMs ?? evidence.gateMs, item.gate, item.name);
  }
  if (!checked) return t.skip('未安装可选的本地复验档案');
  t.diagnostic(`核对 ${checked} 份两圈成绩，缺少 ${missing.length} 份本地档案`);
});
