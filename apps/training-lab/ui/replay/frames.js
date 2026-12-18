import { atTime } from '../../public/controls.js';

export function frameInterval(rows, time) {
  if (!rows?.length) return { i: 0, a: [0], b: [0], mix: 0 };
  const t = Number.isFinite(time) ? time : 0;
  const i = Math.max(0, atTime(rows, t)),
    a = rows[i] ?? rows[0],
    b = rows[i + 1] || a;
  const mix = Math.min(1, Math.max(0, (t - a[0]) / (b[0] - a[0] || 1)));
  return { i, a, b, mix };
}
