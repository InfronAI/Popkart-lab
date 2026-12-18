// The client selector only distinguishes these forward-speed intervals. Store
// changes to its inputs, including the one-tick contact pulses, for random access.
const threshold = Math.fround(0.3);
export function recordRiderMotion(rows, time, vehicle, input, runtime) {
  const speed = vehicle.state.forwardSpeed;
  const band = speed > -threshold && speed < threshold ? 0 : speed <= threshold ? -1 : 1;
  const row = [time, band, input.rawSteer, Number(runtime.tireTransient !== 0),
    runtime.stateCode, +!!runtime.action8, +!!runtime.motorcycleType, runtime.visualScaleMode,
    +!!runtime.landingMotionTrigger, runtime.collisionMotionHit ? runtime.collisionMotionStrength : null];
  const previous = rows.at(-1);
  if (!previous || row.some((value, i) => i > 0 && value !== previous[i])) rows.push(row);
}

export function riderPlayback(controller) {
  let identity, tick = -16, index = 0, pose;
  return (run, time) => {
    const key = run.liveId ?? run.artifactId ?? run;
    const target = Math.floor(time / 16) * 16;
    if (identity !== key || target < tick) {
      controller.reset();
      identity = key;
      tick = -16;
      index = 0;
    }
    const rows = run.riderMotion;
    while (tick < target) {
      tick += 16;
      while (index + 1 < rows.length && rows[index + 1][0] <= tick) index++;
      const [, forwardSpeed, rawSteer, tireTransient, boosterState, instantAccelerationActive,
        motorcycle, visualScaleMode, landingTrigger, strength] = rows[index];
      pose = controller.update(10000 + tick, { forwardSpeed, rawSteer, tireTransient, boosterState,
        instantAccelerationActive, motorcycle, visualScaleMode, landingTrigger, collisionHit: strength != null,
        collisionStrength: strength ?? 0 });
    }
    return pose;
  };
}
