// Follow a point ahead on the i5gs line, with an optional lateral clearance margin.
export function referenceSteering(segment, obs) {
  const column = {8:8,20:10,40:12,75:14}[segment.ahead];
  const lateral = obs[column] * segment.ahead + segment.shift;
  const forward = obs[column+1] * segment.ahead;
  const speed = Math.max(1, obs[0]*100);
  const sideslip = Math.asin(Math.max(-1,Math.min(1,obs[1]*30/speed)));
  const error = Math.atan2(lateral,forward) - segment.slip*sideslip;
  const turn = Math.abs(error)>0.045 ? Math.sign(error) : 0;
  const brake = obs[0]*360>segment.brakeKmh && Math.abs(error)>0.15;
  if(brake) return turn<0 ? 9 : turn>0 ? 10 : 8;
  return turn<0 ? 1 : turn>0 ? 2 : 0;
}

// A short throttle pulse can release a stopped kart that repeatedly asks for brake.
export function recoveryOverride(rule) {
  let until = -Infinity;
  return (key, obs, action, at) => {
    if (!rule.keys.includes(key)) return action;
    const heading = Math.atan2(obs[10], obs[11]);
    if (at >= until + 256 && obs[0]*360 <= rule.maxKmh &&
        Math.abs(heading) < rule.angle && [8,9,10].includes(action)) {
      until = at + rule.hold;
    }
    return at < until ? rule.action : action;
  };
}
