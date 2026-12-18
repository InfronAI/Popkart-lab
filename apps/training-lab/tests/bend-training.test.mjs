import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const temp = mkdtempSync(path.join(os.tmpdir(), 'bend-training-'));
process.env.KART_AI_DATA = temp;
const { runCorner, config } = await import('../src/bend-course.mjs');
const { humanLabels } = await import('../src/bend-training.mjs');
const { encodeTicks } = await import('../src/keyboard-input.mjs');
const line = [
  [144, -725],
  [147, -743],
  [156, -778],
  [181, -808],
  [219, -824],
  [261, -822],
  [301, -815],
  [370, -814],
];

test('Replay once with right drift and mini-boost from the same entry point, human demonstration must reproduce original trajectory step-by-step to be used for pre-training', async (t) => {
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const entry = { speed: 178, offset: 0 },
    fixed = (actions) => (phase) => ({ action: actions[phase] });
  const normal = await runCorner(line, entry, fixed([0]));
  const drive = await runCorner(line, entry, fixed([2, 2]), true);
  assert.deepEqual(normal.gate, drive.gate);
  assert.equal(normal.accepted, 0);
  assert.equal(drive.skill, true);
  const dir = path.join(temp, 'demos', 'driver');
  mkdirSync(dir, { recursive: true });
  const meta = { id: 'driver', config, status: 'saved', inputVersion: 5, startBoosterWindow: true };
  const run = drive.replay,
    { samples, orderedMasks } = run.controls;
  writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta));
  writeFileSync(path.join(dir, 'run.json'), JSON.stringify(run));
  const edges = new Map(orderedMasks.map(([ms, ...a]) => [ms, a]));
  const ticks = samples.flatMap(([a, b, mask]) =>
    Array.from({ length: (b - a) / 16 }, (_, i) => edges.get(a + i * 16) ?? mask),
  );
  writeFileSync(path.join(dir, 'keys.bin'), encodeTicks(ticks));
  const admitted = await humanLabels(line);
  assert.equal(admitted.length, 1);
  assert.deepEqual(
    admitted[0].rows,
    drive.decisions.map(({ phase, action, obs }) => ({ phase, action, obs })),
  );
  run.poses[60][1] += 1;
  writeFileSync(path.join(dir, 'run.json'), JSON.stringify(run));
  assert.deepEqual(await humanLabels(line), []);
});

test('Use different lookahead distances for gentle and initial corners, steering and drift for the same gentle corner entry share preparation trajectory', async () => {
  const entry = { section: 'gentle', speed: 178, offset: -2 };
  const fixed = (actions) => (phase) => ({ action: actions[phase] });
  const normal = await runCorner(line, entry, fixed([0]));
  const drift = await runCorner(line, entry, fixed([1, 1]));
  const sharp = await runCorner(line, { ...entry, section: 'sharp' }, fixed([0]));
  assert.deepEqual(normal.gate, drift.gate);
  assert.ok(normal.exit && drift.exit && normal.ms < drift.ms);
  assert.equal(normal.decisions[0].obs.length, 14);
  assert.ok(normal.decisions[0].obs[6] < sharp.decisions[0].obs[6]);
});

test('Consistent car state when releasing drift at the start of a corner, re-pressing during cooldown does not count as valid consecutive drift initiation', async () => {
  const { repeatOutcome } = await import('../src/repeat-training.mjs');
  const run = (waitMs) =>
    runCorner(
      line,
      { speed: 178, offset: -2 },
      (phase) => ({ action: [2, 2][phase] }),
      false,
      () => (waitMs ? { waitMs, holdMs: 160 } : null),
    );
  const single = await run(0),
    early = await run(48),
    late = await run(1120);
  assert.deepEqual(single.releaseState, late.releaseState);
  assert.deepEqual(single.gate, early.gate);
  assert.equal(early.requests[1].outcome, 'cooldown');
  assert.equal(repeatOutcome(early).repeated, false);
  assert.equal(repeatOutcome(late).repeated, true);
  const double = { ...late, firstTapMs: 1000, repeatTapMs: 2000, boosts: [1000, 2000] };
  assert.equal(repeatOutcome(double).doubleBoost, true);
  assert.equal(repeatOutcome({ ...double, boosts: [1000] }).doubleBoost, false);
});

test('Landing drift replays from the same airborne car state, press button in air waiting for ground contact, pressing upon landing takes effect immediately', async () => {
  const { runLanding } = await import('../src/landing-training.mjs');
  const entry = { speed: 185, offset: 0 };
  const run = (plan) => runLanding(entry, () => ({ plan }), true);
  const normal = await run(null),
    early = await run({ anchor: 'air', wait: 32, hold: 160 }),
    contact = await run({ anchor: 'ground', wait: 0, hold: 160 });
  assert.deepEqual(early.takeoff, normal.takeoff);
  assert.deepEqual(contact.state, early.state);
  assert.ok(normal.exit && contact.exit && contact.ms < normal.ms);
  assert.ok(early.landing - early.takeoff.ms >= 160 && early.request < early.landing);
  assert.equal(early.outcome, 'pending-contact');
  assert.equal(early.physicalStart, early.landing);
  assert.equal(contact.outcome, 'accepted');
  assert.equal(contact.request, contact.landing);
  assert.equal(contact.physicalStart, contact.landing + 16);
  assert.ok(contact.landingDrift);
  assert.equal(normal.landingDrift, false);
  assert.ok(early.contacts.some((e) => !e.ground && e.ms === early.takeoff.ms));
  assert.ok(early.contacts.some((e) => e.ground && e.ms === early.landing));
});

test('Drag drift only changes steering after releasing the initial drift, consecutive slides end upon first loss of ground contact or insufficient angle', async () => {
  const { slideControl } = await import('../src/drag-training.mjs');
  const ctl = slideControl(() => ({ plan: { steerMs: 320, period: 128, rightMs: 32 } }), true);
  ctl.release({ lateral: -5, x: 0, z: 0 }, 1000);
  assert.equal(ctl.steer(5, 16), 9);
  assert.equal(ctl.steer(5, 64), 1);
  assert.equal(ctl.steer(5, 320), 5);
  for (const [j, speed] of [-6, -6, -1, -6].entries()) {
    ctl.sample(
      {
        runtime: { localForwardSpeed: 25, localRightSpeed: speed, resultCrashCount: 0 },
        wheels: { grounded: true },
        body: { position: { x: j + 1, z: 0 } },
      },
      1016 + j * 16,
      1,
    );
  }
  assert.equal(ctl.result().duration, 32);
  assert.equal(ctl.result().distance, 2);
  const entry = { speed: 178, offset: -2 },
    pick = (phase) => ({ action: [2, 2][phase] });
  const base = await runCorner(line, entry, pick, true);
  const actual = await runCorner(
    line,
    entry,
    pick,
    true,
    undefined,
    slideControl(() => ({ plan: null })),
  );
  assert.deepEqual(actual.replay.poses, base.replay.poses);
  assert.equal(actual.requests.length, 1);
  assert.equal(actual.refills, actual.replay.stockEvents.gains.filter((t) => t > actual.gate.time).length);
});

test('The button sequence of the same second drift determines the Link, two window consumptions and collision-free passes are calculated separately', async () => {
  const { linkControl, linkEvidence } = await import('../src/link-training.mjs');
  const { summarizeLink } = await import('../public/controls.js');
  const run = (ordinary) =>
    runCorner(
      line,
      { speed: 185, offset: 0 },
      (phase) => ({ action: [3, 2][phase] }),
      true,
      undefined,
      linkControl(() => ({ plan: { wait: 0, hold: 128, counter: 16 } }), ordinary),
    );
  const practice = await run(false),
    ordinary = await run(true);
  assert.deepEqual(practice.releaseState, ordinary.releaseState);
  const check = (replay) => linkEvidence(replay, practice.gate.time);
  const actual = check(practice.replay),
    other = check(ordinary.replay);
  assert.ok(practice.exit && ordinary.exit && actual.link && actual.double && other.double);
  assert.equal(actual.second, other.second);
  assert.equal(actual.release, other.release);
  assert.ok(actual.counter < actual.boosts[0] && other.counter > other.boosts[0]);
  assert.equal(other.link, false);
  const early = structuredClone(practice.replay);
  early.controls.commands.unshift({ kind: 'forward-down', timeMs: actual.release });
  assert.equal(check(early).link, false);
  const truncated = structuredClone(practice.replay);
  truncated.controls.samples = truncated.controls.samples.filter(([start]) => start < actual.release);
  truncated.shortBoostActivations = [];
  assert.equal(check(truncated).release, undefined);
  assert.equal(check(truncated).link, false);
  const rejected = structuredClone(practice.replay);
  rejected.controls.driftStarts[1].outcome = 'cooldown';
  assert.equal(check(rejected).double, false);
  assert.equal(check(rejected).link, false);
  const one = { ...practice.replay, shortBoostActivations: actual.boosts.slice(0, 1) };
  assert.equal(check(one).link, false);
  assert.equal(check(one).double, false);
  const success = { ...actual, exit: true, collisions: 0, ms: 4000 };
  const rows = [success, { ...success, exit: false, collisions: 1 }, { ...success, ...check(one) }].map(
    (result) => ({ practice: result, single: { exit: true, collisions: 0, ms: 3900 } }),
  );
  assert.deepEqual(summarizeLink(rows, 'practice'), {
    clean: 2,
    doubles: 1,
    links: 1,
    interval: actual.boosts[1] - actual.boosts[0],
    saved: -100,
  });
});
