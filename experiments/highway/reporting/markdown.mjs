const sec = (ms) => (ms / 1000).toFixed(3);

export function reviewMarkdown(report, poseCount, keyFile) {
  const { id, replayId, row, paired, sectors } = report;
  const offset = row.offset;
  const startName = offset ? 'Start Offset ' + (offset > 0 ? '+' : '') + offset + ' m' : 'Center Start';
  const link = (t) => 'http://127.0.0.1:8790/drive.html?evolution=' + replayId + '&at=' + t;
  return [
    '# Village Highway Corner-by-Corner Run',
    '',
    'Lap ' +
      report.generation +
      (report.parent ? ' Combined after rollout re-test of model `' : ' Frozen combination `') +
      id +
      '`Shadow Xun runs two laps from start gate by native keyboard rules.' + startName + 'Time ' +
      sec(row.timeMs) +
      ' sec, Collisions ' +
      row.collisions +
      ' [Play Full Replay](' +
      link(0) +
      ')',
    '',
    '## Two-Lap Re-test from Same Start',
    '',
    '| Start Offset (m) | Combined Time (sec) | Collisions | Same Combo EX Off (sec) | Previous Direct Drift Control (sec) | Previous Entry Link Prep (sec) |',
    '|---:|---:|---:|---:|---:|---:|',
    ...paired.map(
      ({ row: r, withoutExMs: x, withoutExCompleted: done, directDragMs: d, approachLinkMs: a }) =>
        '| ' +
        [
          r.offset,
          r.completed ? sec(r.timeMs) : 'Not finished',
          r.collisions,
          done ? sec(x) : 'Not finished',
          sec(d),
          sec(a),
        ].join(' | ') +
        ' |',
    ),
    '',
    'The five re-test offsets are independent of the three tuning starts and five regular re-test starts used for search. Both historical strategies freeze weights for seed 42.',
    '',
    '## ' + startName + 'Corner-by-Corner Operation',
    '',
    'Each row times from the entry preparation zone of that corner. Time difference is referenced against the initial grip controller from the same start and same segment. Drift count and mini-boost count are from the physics engine.',
    '',
    '| Lap | Corner Segment | Setup Method | Entry → Exit (km/h) | Time (sec) | Time Diff (sec) | Braking (ms) | Drift Init / Mini-Boost | Nitro Drain | Collisions |',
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
    startName + 'of ' +
      poseCount +
      ' poses, all keys, drift initiations, mini-boosts, and stock events are reproduced by saved native keys. [Per-Race Data and Control Parameters](report.json) · [Key File](' + keyFile + ')',
    '',
  ].join('\n');
}
