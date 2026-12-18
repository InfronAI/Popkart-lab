const physicsViews = {
  physics: { query: '', label: 'Replay' },
  'physics-start': { query: '?start=window', label: 'Replay' },
  'physics-tap': { query: '?start=window&tap=first-short', label: 'Throttle Re-press', baseline: 'physics-start', priorLabel: 'Original Key Replay' },
  'physics-shift': { query: '?start=window&tap=first-short&shift=early', label: 'Early Drift Initiation', baseline: 'physics-tap', priorLabel: 'Throttle Re-press Only' },
  'physics-model': { query: '?start=window&tap=two-short&body=native&exit=early&vehicle=model', label: 'Car Parameters', baseline: 'physics-exit', priorLabel: 'General Parameters' },
  'physics-exit': { query: '?start=window&tap=two-short&body=native&exit=early', label: 'EARLY DRIFT RELEASE', baseline: 'physics-transform', priorLabel: 'Original Timing · Deformation Feedback' },
  'physics-transform': { query: '?start=window&tap=two-short&body=native', label: 'Deformation Feedback', baseline: 'physics-two-short', priorLabel: 'Same Keys · Old Physics' },
  'physics-two-short': { query: '?start=window&tap=two-short', label: 'Two Mini-Boosts', baseline: 'physics-shift', priorLabel: 'Early Drift Initiation' },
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
