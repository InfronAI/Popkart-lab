const physicsViews = {
  physics: { query: '', label: '复跑' },
  'physics-start': { query: '?start=window', label: '复跑' },
  'physics-tap': { query: '?start=window&tap=first-short', label: '补按油门', baseline: 'physics-start', priorLabel: '原按键复跑' },
  'physics-shift': { query: '?start=window&tap=first-short&shift=early', label: '提前起漂', baseline: 'physics-tap', priorLabel: '仅补按油门' },
  'physics-model': { query: '?start=window&tap=two-short&body=native&exit=early&vehicle=model', label: '车型参数', baseline: 'physics-exit', priorLabel: '通用参数' },
  'physics-exit': { query: '?start=window&tap=two-short&body=native&exit=early', label: '提前收漂', baseline: 'physics-transform', priorLabel: '原时序 · 变形反馈' },
  'physics-transform': { query: '?start=window&tap=two-short&body=native', label: '变形反馈', baseline: 'physics-two-short', priorLabel: '相同按键 · 旧物理' },
  'physics-two-short': { query: '?start=window&tap=two-short', label: '两次小喷', baseline: 'physics-shift', priorLabel: '提前起漂' },
};
function physicalView(replay) {
  if (replay.signature?.vehiclePhysics) return physicsViews['physics-model'];
  if (replay.controls?.firstDriftRelease) return physicsViews['physics-exit'];
  if (replay.controls?.source === 'video-hud-transform-experiment') return physicsViews['physics-transform'];
  if (replay.controls?.secondShort) return physicsViews['physics-two-short'];
  if (replay.controls?.earlyShift) return physicsViews['physics-shift'];
  if (Number.isFinite(replay.controls?.throttleTapMs)) return physicsViews['physics-tap'];
  return physicsViews.physics;
}

export { physicsViews, physicalView };
