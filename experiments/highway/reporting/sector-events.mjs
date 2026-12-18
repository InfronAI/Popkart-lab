const names = {
  grip: '抓地转向',
  single: '单漂小喷',
  link: 'Link 双喷',
  drag: '松键拖漂',
  landing: '着地漂移',
};

export function reviewSectors({ row, replay, wallChecks, plan, corners, baseline }) {
  // Compressed held-mask spans can change steering while the brake stays down.
  const moments = [];
  let brakeHeld = false;
  for (const [ms, , mask] of replay.controls.samples) {
    const braking = (mask & 2) !== 0;
    if (braking !== brakeHeld) moments.push({ ms, label: braking ? '开始制动' : '松开制动' });
    brakeHeld = braking;
  }
  for (const d of replay.controls.driftStarts.filter((d) => d.outcome === 'accepted'))
    moments.push({ ms: d.timeMs, label: d.direction < 0 ? '右漂生效' : '左漂生效' });
  for (const ms of replay.shortBoostActivations) moments.push({ ms, label: '有效小喷' });
  for (const t of replay.stockEvents.releases) moments.push({ ms: t - 16, label: '按氮气并扣罐' });
  for (const e of replay.controls.exceedAttempts.filter((e) => e.outcome === 'activated'))
    moments.push({ ms: e.timeMs, label: 'EX 生效' });
  for (const [ms] of replay.collisionSounds) moments.push({ ms, label: '碰撞音效' });
  for (const s of row.sectors) {
    if (s.deferredNitroAfter !== undefined) moments.push({
      ms: s.ms, label: '上一弯保留氮气，本弯 ' + s.deferredNitroAfter + ' 米后可放氮',
    });
    if (s.fastLine?.measured != null) moments.push({
      ms: s.ms,
      label: '入弯 ' + s.fastLine.measured.toFixed(1) + ' km/h · ' +
        (s.fastLine.applied ? '高速走线' : '常规走线'),
    });
  }
  for (const check of wallChecks) {
    moments.push({
      ms: check.ms,
      label: '侧墙距离 ' + check.clearance.toFixed(2) + ' 米 · ' +
        (check.lateralSpeed === undefined ? '' : '横向速度 ' + check.lateralSpeed.toFixed(2) +
          ' m/s（门槛 ' + check.minLateralSpeed.toFixed(2) + '） · ') +
        (check.applied ? (check.steer > 0 ? '右键 ' : '左键 ') + check.hold + ' 毫秒' : '沿用当前转向'),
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
