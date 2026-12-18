const sec = (ms) => (ms / 1000).toFixed(3);

export function reviewMarkdown(report, poseCount, keyFile) {
  const { id, replayId, row, paired, sectors } = report;
  const offset = row.offset;
  const startName = offset ? '发车偏移 ' + (offset > 0 ? '+' : '') + offset + ' 米' : '中央起点';
  const link = (t) => 'http://127.0.0.1:8790/drive.html?evolution=' + replayId + '&at=' + t;
  return [
    '# 城镇高速逐弯跑法',
    '',
    '第 ' +
      report.generation +
      (report.parent ? ' 代模型逐弯复测后的组合 `' : ' 代冻结组合 `') +
      id +
      '`。疾影从发车格按原生键盘规则连续跑两圈。' + startName + '用时 ' +
      sec(row.timeMs) +
      ' 秒，碰撞 ' +
      row.collisions +
      ' 次。[播放完整回放](' +
      link(0) +
      ')',
    '',
    '## 同起点两圈复验',
    '',
    '| 发车偏移（米） | 组合用时（秒） | 碰撞 | 同组合关闭 EX（秒） | 上一轮直接接管拖漂（秒） | 上一轮准备入弯 Link（秒） |',
    '|---:|---:|---:|---:|---:|---:|',
    ...paired.map(
      ({ row: r, withoutExMs: x, withoutExCompleted: done, directDragMs: d, approachLinkMs: a }) =>
        '| ' +
        [
          r.offset,
          r.completed ? sec(r.timeMs) : '未完赛',
          r.collisions,
          done ? sec(x) : '未完赛',
          sec(d),
          sec(a),
        ].join(' | ') +
        ' |',
    ),
    '',
    '五个复验偏移均独立于搜索使用的三个调参起点和五个常规复验起点。两份历史策略均冻结种子 42 的权重。',
    '',
    '## ' + startName + '逐弯操作',
    '',
    '每行从该弯的进弯准备区开始计时。用时差以同起点、相同分段的初始抓地控制器为参照。漂移数和小喷数来自物理引擎。',
    '',
    '| 圈 | 弯段 | 配置手法 | 进入 → 驶出（km/h） | 用时（秒） | 用时差（秒） | 制动（毫秒） | 起漂 / 小喷 | 扣罐 | 碰撞 |',
    '|---:|---|---|---:|---:|---:|---:|---:|---:|---:|',
    ...sectors.map(
      (s) =>
        '| ' +
        [
          s.lap,
          '[' + s.name + '](' + link(s.ms) + ')',
          s.technique,
          Math.round(s.speed) + ' → ' + Math.round(s.exitSpeed),
          sec(s.duration),
          sec(s.delta),
          s.braking,
          s.drifts + ' / ' + s.sprays,
          s.nitro,
          s.contacts,
        ].join(' | ') +
        ' |',
    ),
    '',
    startName + '的 ' +
      poseCount +
      ' 个姿态、全部按键、起漂、小喷和库存事件均由保存的原生按键重新复现。[逐场数据和控制参数](report.json) · [按键文件](' + keyFile + ')',
    '',
  ].join('\n');
}
