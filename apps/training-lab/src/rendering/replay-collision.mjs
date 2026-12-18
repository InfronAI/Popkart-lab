import { collisionCooldownElapsed } from '../../../../KartSim/client/src/vehicle/kart-audio-runtime.ts';

// Consume the same impact pulse as the client's audio stage at the end of each physics tick.
export function collisionRecorder() {
  const hits = [];
  return {
    sample(time, vehicle) {
      const strength = vehicle.consumeCollisionAudioStrength();
      if (strength > 0 && collisionCooldownElapsed(time, hits.at(-1)?.[0])) hits.push([time, strength]);
    },
    snapshot(full) {
      // Keep the preceding impact when the playhead trails a rolling live snapshot.
      return full ? hits.slice() : hits.slice(-3);
    },
  };
}
