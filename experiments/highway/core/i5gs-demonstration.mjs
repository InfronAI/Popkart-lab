import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { getReplay, replayDir } from '../../../apps/training-lab/src/replays.mjs';

export const hash = 'ca6fc4b772723364167f272d98e77e9880684528cbc3b21495353561383a8c50';
export const id = hash.slice(0, 24);
const dataset = getReplay(id);
assert.equal(createHash('sha256').update(readFileSync(path.join(replayDir(id), 'original.ksv'))).digest('hex'), hash);
assert.equal(dataset.hash, hash);
export const rider = dataset.players[0];
assert.ok(rider.name === 'i5gs' && rider.kart === 1587 && dataset.trackId === 'village_R01' && dataset.speed === 7);
export const frames = [...new Map(rider.frames.map(f => [f[0], f])).values()];
const start = frames[0];
const firstMoving = frames.find(f => Math.hypot(f[1] - start[1], f[2] - start[2]) >= 0.5);
const dx = firstMoving[1] - start[1], dz = firstMoving[2] - start[2];
const plane = f => (f[1] - start[1]) * dx + (f[2] - start[2]) * dz;
const crossings = [];
for (let i = 1; i < frames.length; i++) {
  const a = frames[i - 1], b = frames[i];
  if (a[0] > firstMoving[0] + 10000 && plane(a) < 0 && plane(b) >= 0 && Math.hypot(b[1]-start[1], b[2]-start[2]) < 25)
    crossings.push(Math.round(a[0] - plane(a) / (plane(b) - plane(a)) * (b[0] - a[0])));
}
assert.equal(crossings.length, 2);
const edges = [firstMoving[0] - 100, ...crossings];
function intervals(active) {
  const spans = [];
  let span;
  for (const f of frames) {
    if (f[0] < edges[0] || f[0] >= edges[2]) continue;
    if (active(f[8]) && !span) span = { start: f[0], x: f[1], z: f[2] };
    if (!active(f[8]) && span) { spans.push({ ...span, end: f[0] }); span = null; }
  }
  if (span) spans.push({ ...span, end: edges[2] });
  return spans;
}
export const drifts = intervals(s => s & 128);
export const exceeds = intervals(s => s & 32768);
export const nitros = intervals(s => [1, 2].includes(s & 7) || ((s & 8192) && !(s & 4096)));
export const laps = edges.slice(0, 2).map((a, i) => {
  const b = edges[i+1];
  const entries = drifts.filter(d => d.start >= a && d.start < b);
  const driftMs = drifts.reduce((sum,d) => sum + Math.max(0, Math.min(b,d.end)-Math.max(a,d.start)),0);
  let distance = 0;
  for (let j=1; j<frames.length; j++) {
    const p=frames[j-1], q=frames[j];
    const fraction=Math.max(0,Math.min(b,q[0])-Math.max(a,p[0]))/(q[0]-p[0]);
    distance+=fraction*Math.hypot(q[1]-p[1],q[2]-p[2]);
  }
  return {lap:i+1,startMs:a,finishMs:b,timeMs:b-a,meanKmh:Math.round(distance*360000/(b-a))/100,
    driftOnsets:entries.length,driftMs,nitroOnsets:nitros.filter(e=>e.start>=a&&e.start<b).length,exOnsets:exceeds.filter(e=>e.start>=a&&e.start<b).map(e=>e.start-a)};
});

// Project the simulated vehicle onto the demonstration's chronological trajectory.
// Drift is an observed visual state. A short initiating action is a weak label,
// not an inference of how long the driver physically held Shift.
export function demonstrationAction(env, observation, guided) {
  const match = env.reference.current;
  const a = env.reference.points[match.index], b = env.reference.points[match.index+1];
  const t = a.time + (b.time-a.time)*(match.distance-a.distance)/(b.distance-a.distance);
  const speed = observation[0]*100;
  const normal = { action:guided, type:'line' };
  if (match.deviation > 7 || speed < 22 || t < edges[0] || t > edges[2]) return normal;
  const drift = drifts.find(d => t >= d.start && t < Math.min(d.end,d.start+150));
  if (drift && !observation[5]) {
    const point = env.reference.ahead(32);
    if (point) {
      const body = env.vehicle.body;
      const side = (point.x-body.position.x)*body.right.x+(point.z-body.position.z)*body.right.z;
      if (Math.abs(side)>2) return {action:side>0?4:3, type:'drift'};
    }
  }
  if (observation[29] && exceeds.some(e=>Math.abs(t-e.start)<=150)) {
    const steer=env.actions[guided].steer;
    return {action:steer<0?13:steer>0?14:12,type:'ex'};
  }
  if (observation[4] > 0 && nitros.some(e => Math.abs(t-e.start) <= 150)) {
    const steer=env.actions[guided].steer;
    return {action:steer<0?6:steer>0?7:5,type:'nitro'};
  }
  return normal;
}
