// Reproduce a conditional nitro release at the second-lap bridge using native keyboard races.
// Arguments: offsets file, group, shard index, shard count, release station, then optional
// lower and upper request stations [from, until), overpass wall clearance, split station and late release station.
// Optional final pair: use another release station when the first request is at or beyond the split.
import assert from 'node:assert/strict';
import path from 'node:path';
import { readJson, atomicJson } from '../../../apps/training-lab/src/storage.mjs';
import { createKeyboardDrive } from '../../../apps/training-lab/src/human-drive.mjs';
import { config } from '../../../apps/training-lab/src/bend-course.mjs';
import { corners, course, raceHighway } from '../core/highway-driving.mjs';

// --boost=ex or --boost=both limits the experiment to a simultaneous first request for EX and nitro.
const args = process.argv.slice(2);
const targetArg = args.at(-1)?.startsWith('--boost=') ? args.pop() : null;
const boostTarget = targetArg?.slice('--boost='.length) ?? 'nitro';
assert(['nitro', 'ex', 'both'].includes(boostTarget));
const [offsetFile, group, part = '0', count = '1', releaseAt = '35', from, until, overpassWithin, splitAt, lateReleaseAt] = args;
const { parent, [group]: cases } = readJson(offsetFile);
const dir = path.dirname(offsetFile), shard = Number(part), shards = Number(count);
assert(Array.isArray(cases) && cases.length);
assert(Number.isInteger(shard) && Number.isInteger(shards) && shard >= 0 && shard < shards);
const station = Number(releaseAt);
assert(Number.isFinite(station) && station >= 12 && station < 135);
const window = from === undefined ? null : { from: Number(from), until: Number(until) };
assert(!window || (window.from >= 12 && window.from < window.until && window.until <= station));
assert(boostTarget === 'nitro' || window);
const plan = readJson(path.join(dir, 'verified', 'duels', parent + '.json')).plan;
const key = 26, bridge = plan[key];
assert.equal(bridge.nitroAfter, 12);
assert.equal(bridge.fastLine.fromCorner, 6);
assert.equal(bridge.fastLine.minKmh, 207.2);
assert(!bridge.wallSteer && !bridge.fastLine.wallSteer && bridge.fastLine.nitroAfter === undefined);
// A zero-duration pulse records the vehicle's lateral speed before the first input in this sector.
const probe = plan.with(key, { ...bridge, wallSteer: {
  side: 1, after: 0, within: 45, minLateralSpeed: 20, hold: 0, steer: 1,
} });
function delayPlan(at) {
  return plan.with(key, { ...bridge, ...(boostTarget !== 'ex' && { nitroAfter: at }),
    ...(boostTarget !== 'nitro' && { exAfter: at }) });
}
const delayed = delayPlan(station);
assert.equal(splitAt === undefined, lateReleaseAt === undefined);
const split = splitAt === undefined ? null : Number(splitAt);
const lateStation = Number(lateReleaseAt);
if (split !== null) assert(window && window.from < split && split < window.until && lateStation >= window.until && lateStation < 135);
const delayedLate = split === null ? null : delayPlan(lateStation);
const overpassKey = 31;
const overpass = plan[overpassKey];
const within = overpassWithin === undefined ? null : Number(overpassWithin);
if (within !== null) {
  assert(Number.isFinite(within) && within >= 0 && within <= 45);
  assert(overpass.wallSteer && !overpass.fastLine?.wallSteer);
}
function outcome(row) {
  assert(row.completed);
  return [row.timeMs, row.collisions];
}
function releaseTimes(result) {
  const sector = result.row.sectors[key];
  return result.replay.stockEvents.releases.filter(t => t >= sector.ms && t < sector.ms + sector.duration)
    .map(t => t - sector.ms);
}

async function compareOverpass(result, setup, offset) {
  const check = result.wallChecks.find(w => w.key === overpassKey);
  assert(check);
  const applied = check.clearance <= within &&
    (check.minLateralSpeed === undefined || check.lateralSpeed >= check.minLateralSpeed);
  let run = result;
  if (applied !== check.applied) {
    const modified = setup.with(overpassKey, { ...overpass, wallSteer: { ...overpass.wallSteer, within } });
    run = await raceHighway(modified, offset, true);
    const next = run.wallChecks.find(w => w.key === overpassKey);
    assert.equal(next.applied, applied);
    assert.equal(next.clearance, check.clearance);
    assert.equal(next.ms, check.ms);
    const index = check.ms / 16;
    assert.deepEqual(run.keys.slice(0, index), result.keys.slice(0, index));
  }
  return { result: outcome(run.row), clearance: check.clearance, lateralSpeed: check.lateralSpeed,
    before: check.applied, after: applied, contacts: run.row.sectors.filter(s => s.contacts).map(s => [s.key, s.contacts]) };
}

async function firstStockRequest(base, offset, entry) {
  const start = entry.ms / 16, end = (entry.ms + entry.duration) / 16;
  for (let index = start; index < end; index++) {
    const tick = base.keys[index];
    const masks = Array.isArray(tick) ? tick : [tick];
    if (boostTarget === 'nitro') {
      if (!masks.some(mask => mask & 32)) continue;
    } else {
      const request = masks.find(mask => mask & 96);
      if (request === undefined) continue;
      if ((request & 96) !== 96) return null;
    }
    const drive = await createKeyboardDrive(config, { startOffset: offset, inputVersion: 5, startBoosterWindow: true });
    for (const input of base.keys.slice(0, index)) drive.tick(input);
    assert.equal(drive.env.elapsed, index * 16);
    const length = course(drive.env.track.route).length;
    return { index, station: drive.env.courseProgress() % length - corners[key % corners.length].start };
  }
  return null;
}

const rows = [];
for (const [index, test] of cases.entries()) {
  if (index % shards !== shard) continue;
  const base = await raceHighway(probe, test.o, true);
  const before = outcome(base.row);
  if (test.a) assert.deepEqual(before, test.a);
  const check = base.wallChecks.find(w => w.key === key);
  const entry = base.row.sectors[key];
  assert.equal(check.ms, entry.ms);
  const sliding = !entry.fastLine.applied && check.lateralSpeed >= 20;
  const request = sliding && window ? await firstStockRequest(base, test.o, entry) : null;
  const applied = sliding && (!window || (request !== null && request.station >= window.from && request.station < window.until));
  const later = applied && split !== null && request.station >= split;
  const setup = later ? delayedLate : delayed;
  const candidate = applied ? await raceHighway(setup, test.o, true) : base;
  if (applied) {
    const next = candidate.row.sectors[key];
    assert.equal(entry.ms, next.ms);
    assert.equal(entry.speed, next.speed);
    const beforeChange = request?.index ?? entry.ms / 16;
    assert.deepEqual(base.keys.slice(0, beforeChange), candidate.keys.slice(0, beforeChange));
  }
  const after = outcome(candidate.row);
  let ring;
  if (within !== null) {
    const alone = await compareOverpass(base, plan, test.o);
    const combined = applied ? await compareOverpass(candidate, setup, test.o) : alone;
    ring = { alone, combined };
  }
  if (test.b && station === 35 && !window) assert.deepEqual(after, test.b);
  rows.push({ o: test.o, a: before, b: after, applied, fastLine: entry.fastLine.applied,
    ...(window && { request }), ...(ring && { ring }), ...(split !== null && applied && { releaseStation: later ? lateStation : station }),
    lateralSpeed: check.lateralSpeed, entryKmh: entry.speed, entryMs: entry.ms,
    releases: [releaseTimes(base), releaseTimes(candidate)],
    contacts: [base, candidate].map(result => result.row.sectors.filter(s => s.contacts).map(s => [s.key, s.contacts])) });
}
const windowLabel = window ? `from${from}-to${until}-` : '';
const ringLabel = within !== null ? `overpass${within}-` : '';
const splitLabel = split === null ? '' : `split${split}-late${lateStation}-`;
const boostLabel = boostTarget === 'nitro' ? '' : `boost-${boostTarget}-`;
atomicJson(path.join(dir, `bridge-slide-audit-${boostLabel}${ringLabel}${windowLabel}${splitLabel}${station === 35 ? '' : station + 'm-'}${group}-${shard}-of-${shards}-${parent}.json`), { parent, group, station, shard, shards, ...(boostTarget !== 'nitro' && { boostTarget }), ...(window && { window }), ...(within !== null && { overpassWithin: within }), ...(split !== null && { split, lateStation }), rows });
