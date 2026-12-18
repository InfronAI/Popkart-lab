// N90 advances the visual axle by speed in world units per second, including
// reverse and vertical motion. Keep completed revolutions for interpolation.
export function wheelRecorder() {
  const rows = [];
  const f = Math.fround, turn = f(6.283185005187988);
  const round = n => Math.round(n * 100000) / 100000;
  let phase = 0, turns = 0;
  return {
    update(time, state) {
      const previous = rows.at(-1);
      if (previous) {
        const xy = f(f(state.vx * state.vx) + f(state.vy * state.vy));
        const speed = f(Math.sqrt(f(xy + f(state.vz * state.vz))));
        const step = f(f(f(time - previous[0]) * f(0.001)) * speed);
        if (phase <= f(turn - step)) phase = f(phase + step);
        else { phase = f(step - f(turn - phase)); turns++; }
      }
      rows.push([time, round(turns * 2 * Math.PI + phase), round(state.steering),
        ...state.wheelCompression.map(v => round(Math.max(-0.1, Math.min(0.1, v - 0.5))))]);
    },
    snapshot(full) { return { source: 'physics', rows: full ? rows.slice() : rows.slice(-128) }; },
  };
}
