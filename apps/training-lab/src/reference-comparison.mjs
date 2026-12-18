// Project each physical pose in the same chronological search window used by
// the next PPO reward. The preview has its own cursor, so sampling extra frames
// cannot advance the trainer to another lap or branch.
export function referenceComparison(reference) {
  if (!reference) return null;
  const preview = Object.create(reference);
  const points = reference.points.map(p => [p.x, p.z, p.time, p.speed]);
  const rows = [];
  return {
    sample(time, body) {
      preview.cursor = reference.cursor;
      const match = time === 0 ? reference.current : preview.locate(body.position);
      const a = reference.points[match.index], b = reference.points[match.index + 1];
      const fraction = (match.distance - a.distance) / (b.distance - a.distance);
      rows.push([time, match.index, fraction, match.deviation,
        Math.hypot(body.linearVelocity.x, body.linearVelocity.z), match.distance < reference.length - 1]);
    },
    snapshot(full) { return { hash: reference.hash, points, samples: full ? rows.slice() : rows.slice(-128) }; },
  };
}
