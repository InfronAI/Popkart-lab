// Side-looking ray in the vehicle frame, matching the native simulator's outer wall sensor.
export function wallDistance(env, side) {
  const { position, forward, right } = env.vehicle.body;
  const across = Math.sin(1.3) * side,
    ahead = Math.cos(1.3),
    range = 45;
  const hit = env.world.rayQuery(
    { x: position.x, y: position.y + 0.5, z: position.z },
    {
      x: range * (forward.x * ahead + right.x * across),
      y: 0,
      z: range * (forward.z * ahead + right.z * across),
    },
    true,
  );
  return hit ? Math.hypot(hit.point.x - position.x, hit.point.z - position.z) : range;
}

// Check once at the configured distance into a bend. Preserve throttle, brake and boosts.
export function wallSteering(env, rule, state, key, distance, ms, mask) {
  if (distance < rule.after) return mask;
  if (state.key !== key) {
    state.key = key;
    const clearance = wallDistance(env, rule.side);
    const lateralSpeed = rule.minLateralSpeed === undefined ? undefined : Math.abs(env.vehicle.runtime.localRightSpeed);
    const applied = clearance <= rule.within && (lateralSpeed === undefined || lateralSpeed >= rule.minLateralSpeed);
    state.until = applied ? ms + rule.hold : ms;
    state.checks?.push({ key, ms, distance, clearance, applied, hold: rule.hold, steer: rule.steer,
      ...(lateralSpeed !== undefined && { lateralSpeed, minLateralSpeed: rule.minLateralSpeed }) });
  }
  return ms < state.until ? (mask & ~12) | (rule.steer > 0 ? 8 : 4) : mask;
}
