const names = {
  grip: 'Grip Steering',
  single: 'Single Drift Mini-Boost',
  link: 'Link Double Boost',
  drag: 'Release Drift',
  landing: 'Landing Drift',
};

export function reviewSectors({ row, replay, wallChecks, plan, corners, baseline }) {
  // Compressed held-mask spans can change steering while the brake stays down.
  const moments = [];
  let brakeHeld = false;
  for (const [ms, , mask] of replay.controls.samples) {
    const braking = (mask & 2) !== 0;
    if (braking !== brakeHeld) moments.push({ ms, label: braking ? 'Start Braking' : 'Release Braking' });
    brakeHeld = braking;
  }
  for (const d of replay.controls.driftStarts.filter((d) => d.outcome === 'accepted'))
    moments.push({ ms: d.timeMs, label: d.direction < 0 ? 'Right Drift Active' : 'Left Drift Active' });
  for (const ms of replay.shortBoostActivations) moments.push({ ms, label: 'Valid Mini-Boost' });
  for (const t of replay.stockEvents.releases) moments.push({ ms: t - 16, label: 'Press Nitro and Drain Nitro' });
  for (const e of replay.controls.exceedAttempts.filter((e) => e.outcome === 'activated'))
    moments.push({ ms: e.timeMs, label: 'EX active' });
  for (const [ms] of replay.collisionSounds) moments.push({ ms, label: 'Collision Sound' });
  for (const s of row.sectors) {
    if (s.deferredNitroAfter !== undefined) moments.push({
      ms: s.ms, label: 'Nitro carried from previous corner, this corner ' + s.deferredNitroAfter + ' m until nitro release',
    });
    if (s.fastLine?.measured != null) moments.push({
      ms: s.ms,
      label: 'Entry ' + s.fastLine.measured.toFixed(1) + ' km/h · ' +
        (s.fastLine.applied ? 'High-Speed Line' : 'Normal Line'),
    });
  }
  for (const check of wallChecks) {
    moments.push({
      ms: check.ms,
      label: 'Wall Distance ' + check.clearance.toFixed(2) + ' m · ' +
        (check.lateralSpeed === undefined ? '' : 'Lateral Velocity ' + check.lateralSpeed.toFixed(2) +
          ' m/s (Threshold ' + check.minLateralSpeed.toFixed(2) + ') · ') +
        (check.applied ? (check.steer > 0 ? 'Right Click ' : 'Left Click ') + check.hold + ' ms' : 'Use Current Steering'),
    });
  }
  moments.sort((a, b) => a.ms - b.ms);
  return row.sectors.map((s) => {
    const i = s.key % corners.length;
    const g = plan.length === 2 * corners.length ? plan[s.key] : plan[i],
      end = s.ms + s.duration;
    const braking = replay.controls.samples.reduce(
      (sum, [a, b, m]) => sum + (m & 2 ? Math.max(0, Math.min(b, end) - Math.max(a, s.ms)) : 0),
      0,
    );
    return {
      ...s,
      name: corners[i].name,
      lap: 1 + Math.floor(s.key / corners.length),
      technique: names[(s.fastLine?.applied && g.fastLine.technique) || g.technique],
      braking,
      events: moments.filter((e) => e.ms >= s.ms && e.ms < end),
      nitro: replay.stockEvents.releases.filter((t) => t > s.ms && t <= end).length,
      delta: s.duration - baseline.sectors[s.key].duration,
      phase: 6,
    };
  });
}
