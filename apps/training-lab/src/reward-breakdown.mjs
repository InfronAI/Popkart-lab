// Read the state on both sides of the real step. The simulator owns the reward
// used by PPO. Expose a breakdown only if it reconciles with that reward.
export function rewardBreakdown(env, previousDistance, previousCrashes, reward) {
  const c = env.config, delta = env.previousDistance - previousDistance;
  const parts = {
    progress: Math.max(-15, Math.min(15, delta)) * c.progressReward,
    time: -0.006,
    collision: -(env.vehicle.runtime.resultCrashCount - previousCrashes) * c.collisionPenalty,
    referenceLine: null,
    referenceSpeed: null,
    terminal: env.done ? (env.reason === 'finished' ? 20 : -5) : 0,
  };
  const match = env.reference?.current;
  if (match && match.distance < env.reference.length - 1) {
    const { x, z } = env.vehicle.body.linearVelocity;
    const speedError = Math.abs(Math.hypot(x, z) - match.speed);
    parts.referenceLine = -c.imitationWeight * Math.min(4, match.deviation / 5);
    parts.referenceSpeed = -c.imitationWeight * 0.25 * Math.min(2, speedError / 50);
  }
  const total = Object.values(parts).reduce((sum, n) => sum + (n ?? 0), 0);
  return Math.abs(total - reward) <= 1e-10 ? parts : null;
}
