import { runUnderLock } from '../../shared/process-lock.mjs';
// Continuously tune one sector of the cross-grid reference and hand the winner to the verifier.
import assert from 'node:assert/strict';
import { planId as digest, median } from '../core/scoring.mjs';
import { initialGrid, edits, laterEdits, laterGrid, brief, score, order, phaseFields, copyOrdinaryInputs, optionalDefaults } from '../core/sector-edits.mjs';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { atomicJson, readJson } from '../../../apps/training-lab/src/storage.mjs';
import { corners, raceHighway } from '../core/highway-driving.mjs';
import { traceWallApproach, wallCheckpoints } from '../core/highway-wall-approach.mjs';
import { failedApproach, sectorCases, verifiedWallRules } from '../core/highway-sector-cases.mjs';

const lab = path.resolve(process.argv[2] ?? 'results/highway-evolution/live');
const mode = process.argv[3] ?? 'once';
assert.ok(['once', 'continuous'].includes(mode));
const dir = path.join(lab, 'sweep'),
  file = path.join(dir, 'status.json');
mkdirSync(dir, { recursive: true });
runUnderLock(dir, 'sweep.lock', 'KART_SECTOR_SWEEP_LOCK');
const state = existsSync(file) ? readJson(file) : { processed: 0, races: 0, proposed: 0, slots: [] };
const total = corners.length * 2;
function publish() {
  const phases = ['Line and Lookahead', 'Braking and Coasting', 'Drift Technique', 'Nitro and Steering'];
  const lines = [
    '# Village Highway Per-Corner Fine-tuning',
    '',
    'Tested ' +
      state.processed +
      ' Segment, Cumulative Actual Run ' +
      state.races +
      ' Match, Submit ' +
      state.proposed +
      ' Candidate Sets. Each lap has 19 segments, table keeps the latest record for each segment.',
    '',
    '| Lap | Corner Segment | Adjustment Item | Median Lap Pair Split Time (ms) | Current Result |',
    '|---:|---|---|---:|---|',
  ];
  for (const trial of state.slots.filter(Boolean)) {
    const pick = trial.options.find((t) => t.id === trial.selected);
    let result = 'Use Original Parameters',
      gain = '—';
    if (pick) {
      gain = String(median(pick.rows.map((r, i) => trial.baseline[i].timeMs - r.timeMs)));
      const duel = path.join(lab, 'verified', 'duels', pick.id + '.json');
      result = existsSync(duel)
        ? '[' +
          (readJson(duel).promoted ? 'Verification Uses' : 'Re-verification keeps original run') +
          '](../verified/duels/' +
          pick.id +
          '.json)'
        : 'Waiting for Independent Verification';
    }
    if (trial.wallAlternative) {
      const filename = trial.wallAlternative + '.json';
      if (existsSync(path.join(lab, 'verified', 'duels', filename)))
        result += ' · [Wall Distance Correction Verification](../verified/duels/' + filename + ')';
    }
    if (trial.pedalAlternative) {
      const filename = trial.pedalAlternative + '.json';
      if (existsSync(path.join(lab, 'verified', 'duels', filename)))
        result += ' · [Nitro Release Throttle Verification](../verified/duels/' + filename + ')';
    }
    const linked = trial.options.some(t => t.following || t.transferKeys?.includes(trial.key + 1));
    const nextName = linked ? ', Joint Test' + corners[(trial.key + 1) % corners.length].name : '';
    const otherLap = trial.options.some(t => t.fromLap) ? '(Includes Same Corner of Another Lap)' : '';
    const donorBlock = trial.options.some(t => t.donorBlock) ? '(Includes Consecutive Corners of Leading Search Combination)' : '';
    const topic = (trial.hotOnly ? 'Highway Branch · ' : '') + phases[trial.phase] + otherLap + nextName + donorBlock;
    lines.push('| ' + [trial.lap, trial.name, topic, gain, result].join(' | ') + ' |');
  }
  const latest = state.slots.find(t => t?.key === (state.processed - 1) % total);
  if (latest?.caseFile)
    lines.push('', '[Per-Corner Difficult Start Points and Full Samples of Current Reference Combination](' + latest.caseFile + ')');
  lines.push('', '[Per-Match Data and Candidate Parameters](status.json) · [Current Reference Combination](../verified/progress.md)', '');
  const report = path.join(dir, 'progress.md');
  writeFileSync(report + '.tmp', lines.join('\n'));
  renameSync(report + '.tmp', report);
}
async function sector(verified) {
  const key = state.processed % total,
    cycle = Math.floor(state.processed / total);
  const phase = (Math.floor(key / corners.length) + cycle) % 4;
  const champion = verified.champion;
  const sectorGene = champion.plan[key];
  const hotOnly = Boolean(sectorGene.fastLine && Math.floor(cycle / 4) % 2);
  let grid = initialGrid;
  let caseFile;
  let releaseOffset;
  let carry;
  let carryTrace;
  let carryProbes = 0;
  let speedCases;
  let nextTurnContacts;
  let approachTrial;
  let wallDonors;
  if (cycle > 0) {
    const bank = await sectorCases(lab, champion, verified.version);
    const slot = bank.slots[key];
    const hard = hotOnly ? [...slot.hot, ...slot.ordinary] : slot.ordinary;
    const contacts = hard.filter(row => row.contacts && (!hotOnly || row.hot));
    if (cycle >= 4 && phase === 3)
      releaseOffset = hard.filter(r => !hotOnly || r.hot).toSorted((a,b) => b.combinedMs - a.combinedMs)[0]?.offset;
    const local = key % corners.length;
    if (cycle >= 4 && phase === 3 && local < corners.length - 1 &&
        !champion.plan[key + 1].fastLine) {
      const span = corners[local + 1].start - corners[local].start;
      const downstream = bank.rows.filter(r => (!sectorGene.fastLine || r.sectors[key]?.hot === hotOnly) &&
        r.sectors.slice(key + 1,key + 5).some(s => s.contacts));
      const elapsed = r => r.sectors.slice(key,key + 5).reduce((ms,s) => ms + s.ms,0);
      for (const incident of downstream.toSorted((a,b) => elapsed(b) - elapsed(a)).slice(0, 3)) {
        const trace = await traceWallApproach(champion.plan, incident.offset, key, true);
        carryProbes++;
        if (trace.nitroStations.some(s => s >= span - 16) ||
            trace.followingNitroStations.some(s => s < 7)) {
          carryTrace = trace;
          carry = { offset: incident.offset, stations: trace.nitroStations,
            followingStations: trace.followingNitroStations, span,
            ...(sectorGene.fastLine && { hot: hotOnly }) };
          releaseOffset = incident.offset;
          break;
        }
      }
    }
    const anchor = carry?.offset ?? (contacts.length ? contacts[cycle % contacts.length].offset : releaseOffset);
    grid = laterGrid(cycle, key, [...new Set([anchor, ...hard.map(x => x.offset)].filter(Number.isFinite))]);
    if (cycle >= 4 && phase === 3 && !contacts.length && !carry && bank.reviewedStarts.length) {
      const clean = bank.rows.filter(r => r.completed && !r.collisions && r.sectors[key] &&
        (!hotOnly || r.sectors[key].hot)).map(r => ({
        offset: r.offset, ms: r.sectors[key].ms + (r.sectors[key + 1]?.ms ?? 0),
      })).sort((a, b) => a.ms - b.ms);
      if (clean.length >= 4) {
        const q1 = clean[Math.floor(clean.length / 4)].ms;
        const q3 = clean[Math.floor(3 * clean.length / 4)].ms;
        const slow = clean.filter(r => r.ms > q3 + 1.5 * (q3 - q1)).reverse();
        const reviewed = slow.find(r => bank.reviewedStarts.includes(r.offset));
        if (reviewed) {
          releaseOffset = reviewed.offset;
          grid = [...new Set([0, releaseOffset, slow[0].offset, ...grid])].slice(0, 7);
        }
      }
    }
    // A release before the lap line can change the next lap's first hairpin entry.
    if (cycle >= 4 && phase === 3 && key === corners.length - 1) {
      const affected = bank.rows.filter(r => r.sectors[key + 2]?.contacts &&
        !r.sectors[key].contacts && !r.sectors[key + 1].contacts && (!hotOnly || r.sectors[key].hot));
      const split = r => r.sectors.slice(key, key + 3).reduce((ms, s) => ms + s.ms, 0);
      const starts = affected.toSorted((a, b) => split(b) - split(a)).slice(0, 2).map(r => r.offset);
      if (starts.length) {
        releaseOffset = starts[0];
        grid = [...new Set([0, ...starts, ...grid])].slice(0, 7);
      }
    }
    if (cycle >= 4 && phase === 0 && !hotOnly && local < corners.length - 1) {
      const incidents = bank.rows.filter(r => r.sectors[key + 1]?.contacts && !r.sectors[key]?.contacts)
        .toSorted((a,b) => b.sectors[key + 1].ms - a.sectors[key + 1].ms);
      if (incidents.length) {
        nextTurnContacts = incidents.slice(0,3).map(r => r.offset);
        grid = [...new Set([0, nextTurnContacts[0], anchor, ...nextTurnContacts.slice(1), ...grid]
          .filter(Number.isFinite))].slice(0,7);
        approachTrial = failedApproach(lab, champion, key);
        if (approachTrial) {
          const loss = approachTrial.rows.find(r => r.candidate.timeMs > r.previous.timeMs ||
            r.candidate.collisions > r.previous.collisions);
          grid = [...new Set([0, nextTurnContacts[0], loss.offset, ...grid])].slice(0,7);
        }
      }
    }
    const gate = sectorGene.fastLine;
    const nextGate = champion.plan[key + 1]?.fastLine;
    if (cycle >= 4 && phase === 1 && gate) {
      const impacts = bank.rows.filter(r => r.sectors[key]?.contacts)
        .sort((a,b) => b.sectors[key].ms - a.sectors[key].ms);
      const cold = impacts.filter(r => !r.sectors[key].hot);
      const hot = impacts.filter(r => r.sectors[key].hot);
      if (cold.length && hot.length) {
        const donors = verifiedWallRules(lab, champion, key);
        if (donors.length >= 2) {
          wallDonors = donors;
          grid = [...new Set([0, cold[0].offset, hot[0].offset, cold[1]?.offset, hot[1]?.offset,
            ...donors.flatMap(d => d.witnesses), ...grid].filter(Number.isFinite))].slice(0, 7);
        }
      }
    }
    if (cycle >= 4 && phase === 2 && gate && nextGate && local < corners.length - 1 &&
        gate.fromCorner === nextGate.fromCorner && gate.minKmh === nextGate.minKmh) {
      const incidents = bank.rows.filter(r => r.sectors[key + 1]?.contacts && !r.sectors[key + 1].hot)
        .toSorted((a,b) => b.sectors[key + 1].ms - a.sectors[key + 1].ms).slice(0,2);
      const active = bank.slots[key + 1].hot[0];
      if (incidents.length && active) {
        speedCases = { incidents: incidents.map(r => r.offset), active: active.offset };
        grid = [...new Set([0, incidents[0].offset, active.offset, ...speedCases.incidents, ...grid])].slice(0,7);
      }
    }
    if (!grid.slice(0,3).includes(releaseOffset)) releaseOffset = undefined;
    caseFile = 'cases/' + champion.id + '-' + verified.version + '.json';
  }
  const effective = hotOnly ? { ...sectorGene, ...sectorGene.fastLine } : sectorGene;
  const changes = cycle < 4 ? edits(effective, phase) : laterEdits(effective, phase, cycle, key);
  if (nextTurnContacts) {
    for (const step of [-0.75, -0.5, -0.25, 0.25, 0.5, 0.75])
      changes.push({ entryLine: effective.entryLine + step });
  }
  assert.equal(champion.id, digest(champion.plan));
  const source = { id: champion.id, generation: champion.generation };
  const cache = new Map();
  async function sample(plan, offsets) {
    const id = digest(plan),
      rows = [];
    for (const offset of offsets) {
      const k = id + '/' + offset;
      if (!cache.has(k)) cache.set(k, brief(await raceHighway(plan, offset), key));
      rows.push(cache.get(k));
    }
    return rows;
  }
  const baseline = await sample(champion.plan, grid);
  const lookMax = effective.lookMax ?? 60;
  if (cycle >= 4 && phase === 0 && baseline.some(r =>
    (!hotOnly || r.hot) && Math.max(r.entryKmh, r.exitKmh) / 3.6 * effective.look >= lookMax - 2)) {
    for (const delta of [-2, 2, 6]) changes.push({ lookMax: Math.max(40, Math.min(80, lookMax + delta)) });
  }
  const missedSprays = baseline.slice(0, 3).filter(r =>
    (!hotOnly || r.hot) && r.cornerDrifts > 0 && r.cornerSprays === 0);
  const tuneDriftHold = cycle >= 4 && phase === 2 && effective.hold > 0 && missedSprays.length > 0;
  if (tuneDriftHold) {
    for (const delta of [-48, 32, 48, 96]) changes.push({ hold: Math.max(16, effective.hold + delta) });
  }
  const options = [];
  const ids = new Set([champion.id]);
  async function pilot(plan, edit, following, fromLap) {
    const id = digest(plan);
    const isDownstreamControl = following && !Object.keys(edit).length;
    if (ids.has(id) || (!isDownstreamControl && verified.seen.includes(id))) return;
    ids.add(id);
    const rows = await sample(plan, grid.slice(0, 3));
    options.push({ id, edit, ...(following && { following }), ...(fromLap && { fromLap }), plan, rows, rank: score(rows) });
  }
  let wallCase;
  let approachWallCase;
  let releaseCase;
  const releaseWindows = new Set();
  if (releaseOffset !== undefined) {
    const trace = carry ? carryTrace : await traceWallApproach(champion.plan, releaseOffset, key);
    for (const station of trace.nitroStations) {
      const halfMeter = Math.ceil(station * 2) / 2;
      releaseWindows.add((Math.floor(station * 4) + 1) / 4);
      for (const delay of [0.5, 1.5, 3, 5, 7]) releaseWindows.add(halfMeter + delay);
    }
    releaseCase = { offset: releaseOffset, stations: trace.nitroStations, brakeDelays: trace.brakeDelays };
    for (const nitroAfter of releaseWindows) changes.push({ nitroAfter });
    const exStations = new Set();
    for (const station of trace.nitroStations) {
      for (const gap of [8, 16, 24]) exStations.add(Math.round(station + gap));
    }
    for (const exAfter of exStations) changes.push({ ex: true, exAfter });
    const brakeWindows = new Set(trace.brakeDelays.filter(ms => ms <= 800).map(ms => 64 * Math.ceil(ms / 64)));
    for (const windowMs of brakeWindows) {
      for (const pedal of [0, 1]) for (const margin of [0.25, 0.75]) {
        changes.push({ nitroPedal: { windowMs, pedal, margin } });
      }
    }
  }
  const incident = baseline.slice(0, 3).find(r => r.cornerContacts && (!hotOnly || r.hot));
  if (cycle >= 4 && incident) {
    const trace = await traceWallApproach(champion.plan, incident.offset, key);
    const checkpoints = wallCheckpoints(trace.frames, key, [64, 52, 48, 24, 16, 8, 4]);
    wallCase = { offset: incident.offset, checkpoints };
    if (trace.wallNitro) {
      const rule = trace.wallNitro;
      changes.push({ wallNitro: rule });
      for (const armBefore of [rule.after - 1, rule.after]) {
        changes.push({ wallNitro: { side: rule.side, within: Math.ceil(rule.within), after: armBefore + 10, armBefore } });
      }
    }
    for (const { after,within,side } of checkpoints) {
      for (const steer of [-side,side]) {
        for (const hold of [16,32,48,96]) changes.push({ wallSteer: { after,within,hold,side,steer } });
      }
    }
  }
  if (nextTurnContacts && !effective.wallSteer) {
    const offset = nextTurnContacts[0];
    const trace = await traceWallApproach(champion.plan, offset, key, true);
    const checkpoints = wallCheckpoints(trace.frames, key, [30, 24, 18, 12, 10, 6], true);
    approachWallCase = { offset, checkpoints };
    for (const { after, within, side } of checkpoints) {
      for (const steer of [-side, side]) {
        for (const hold of [16, 48, 96]) changes.push({ wallSteer: { after, within, hold, side, steer } });
      }
    }
  }
  for (const edit of changes) {
    const changed = hotOnly ? { ...sectorGene, fastLine: { ...sectorGene.fastLine, ...edit } } : { ...sectorGene, ...edit };
    await pilot(champion.plan.with(key, changed), edit);
    if (edit.wallNitro?.armBefore !== undefined && sectorGene.fastLine && !hotOnly && incident?.hot === false &&
        !Object.hasOwn(sectorGene.fastLine, 'wallNitro')) {
      const coldOnly = { ...changed, fastLine: { ...sectorGene.fastLine, wallNitro: sectorGene.wallNitro ?? null } };
      await pilot(champion.plan.with(key, coldOnly), edit);
    }
  }
  const carryOptions = [];
  if (carry) {
    const edit = { nitroAfter: Math.ceil((carry.span + 1) / 5) * 5 };
    const heldGene = hotOnly ? { ...sectorGene, fastLine: { ...sectorGene.fastLine, ...edit } }
      : copyOrdinaryInputs(sectorGene, edit);
    const held = champion.plan.with(key, heldGene);
    await pilot(held, edit);
    for (const nitroAfter of [4, 7, 9, 12, 20]) {
      const following = { key: key + 1, edit: { nitroAfter } };
      const next = { ...champion.plan[key + 1], nitroAfter };
      await pilot(champion.plan.with(key + 1, next), {}, following);
      const pair = held.with(key + 1, next);
      await pilot(pair, edit, following);
      const trial = options.find(t => t.id === digest(pair));
      if (trial) carryOptions.push(trial);
      if (nitroAfter > (champion.plan[key + 1].nitroAfter ?? 0)) {
        const deferred = { key: key + 1, edit: { deferredNitroAfter: nitroAfter } };
        const receiver = { ...champion.plan[key + 1], ...deferred.edit };
        await pilot(champion.plan.with(key + 1, receiver), {}, deferred);
        const onCarry = held.with(key + 1, receiver);
        await pilot(onCarry, edit, deferred);
        const conditional = options.find(t => t.id === digest(onCarry));
        if (conditional) carryOptions.push(conditional);
      }
    }
  }
  if (cycle >= 4 && !hotOnly) {
    const opposite = (key + corners.length) % total, donor = champion.plan[opposite];
    const edit = {};
    for (const field of phaseFields[phase]) {
      const value = donor[field] ?? optionalDefaults[field];
      assert.notEqual(value,undefined);
      if (value !== (sectorGene[field] ?? optionalDefaults[field])) edit[field] = value;
    }
    if (Object.keys(edit).length)
      await pilot(champion.plan.with(key,copyOrdinaryInputs(sectorGene,edit)),edit,undefined,1+Math.floor(opposite/corners.length));
  }
  // Re-test an earlier downstream suggestion on today's champion and today's grid before combining it.
  const next = state.slots[key + 1];
  if (cycle >= 4 && !hotOnly && next && !next.hotOnly) {
    const downstream = next.options.filter(t => !t.following && t.rows.length === next.grid.length &&
      t.rows.some((r,i) => r.timeMs !== next.baseline[i].timeMs || r.collisions !== next.baseline[i].collisions))
      .toSorted((a,b) => order(a.rank,b.rank))
      .find(t => Object.entries(t.edit).some(([name,value]) => champion.plan[key + 1][name] !== value));
    if (downstream) {
      const following = { key: key + 1, edit: downstream.edit, ...(downstream.fromLap && {fromLap:downstream.fromLap}) };
      const changed = downstream.fromLap ? copyOrdinaryInputs(champion.plan[key+1],following.edit) : { ...champion.plan[key + 1], ...following.edit };
      const upstream = options.toSorted((a,b) => order(a.rank,b.rank)).slice(0,2);
      await pilot(champion.plan.with(key + 1, changed), {}, following);
      for (const t of upstream) await pilot(t.plan.with(key + 1, changed), t.edit, following, t.fromLap);
    }
  }
  const signatures = new Set();
  const finalists = options
    .toSorted((a, b) => order(a.rank, b.rank))
    .filter((t) => {
      const sig = JSON.stringify(t.rows.map((r) => [r.completed, r.timeMs, r.collisions]));
      if (signatures.has(sig)) return false;
      signatures.add(sig);
      return true;
    })
    .slice(0, 2);
  if (wallCase && incident.cornerDrifts > 0) {
    const i = grid.indexOf(incident.offset);
    const recovered = options.filter(t => t.edit.wallSteer && !t.following && t.rows[i].completed &&
      t.rows[i].cornerContacts < incident.cornerContacts && t.rows[i].timeMs < incident.timeMs);
    const stations = new Set();
    for (const t of recovered.sort((a,b) => order(a.rank,b.rank))) {
      const rule = t.edit.wallSteer;
      if (stations.has(rule.after)) continue;
      const point = wallCase.checkpoints.find(c => c.after === rule.after && c.side === rule.side);
      if (!point) continue;
      stations.add(rule.after);
      const limit = Math.floor(Math.abs(point.lateralSpeed) * 20);
      for (const steps of [limit, limit - 3]) {
        if (steps <= 0) continue;
        const edit = { wallSteer: { ...rule, minLateralSpeed: steps / 20 } };
        const gene = hotOnly ? { ...sectorGene, fastLine: { ...sectorGene.fastLine, ...edit } } : { ...sectorGene, ...edit };
        const plan = champion.plan.with(key, gene);
        await pilot(plan, edit);
        const id = digest(plan);
        const candidate = options.find(x => x.id === id);
        if (candidate && !finalists.includes(candidate)) finalists.push(candidate);
      }
      if (stations.size === 2) break;
    }
  }
  if (wallDonors) {
    const donors = [];
    for (const donor of wallDonors) {
      const gene = { ...sectorGene, wallSteer: donor.rule };
      assert.equal(digest(champion.plan.with(key, gene)), donor.id);
      if (Object.hasOwn(gene.fastLine, 'wallSteer'))
        gene.fastLine = { ...gene.fastLine, wallSteer: donor.rule };
      donors.push({ ...donor, rows: await sample(champion.plan.with(key, gene), grid) });
    }
    const pairs = [];
    for (const cold of donors) for (const hot of donors) {
      if (cold === hot) continue;
      const rows = baseline.map((r, i) => (r.hot ? hot : cold).rows[i]);
      if (!rows.every((r,i) => r.completed && r.timeMs <= baseline[i].timeMs &&
          r.collisions <= baseline[i].collisions) ||
          ![true, false].every(branch => rows.some((r,i) =>
            r.hot === branch && r.cornerContacts < baseline[i].cornerContacts))) continue;
      const edit = { wallSteer: cold.rule, fastLine: { ...sectorGene.fastLine, wallSteer: hot.rule } };
      const plan = champion.plan.with(key, { ...sectorGene, ...edit });
      const id = digest(plan);
      if (!verified.seen.includes(id)) pairs.push({ id, edit, plan, rows, rank: score(rows),
        wallBranches: { ordinary: cold.id, fast: hot.id } });
    }
    for (const t of pairs.sort((a,b) => order(a.rank,b.rank) ||
        a.rows.reduce((n,r,i) => n + r.timeMs - b.rows[i].timeMs,0)).slice(0,2)) {
      const actual = await sample(t.plan, grid);
      assert.deepEqual(actual, t.rows);
      t.rows = actual;
      options.push(t);
      finalists.push(t);
    }
  }
  if (approachTrial) {
    const starts = [...new Set(approachTrial.rows.map(r => r.offset))];
    const before = await sample(champion.plan, starts);
    const after = await sample(approachTrial.plan, starts);
    const choices = [];
    const speeds = before.map(r => r.entryKmh);
    for (let minKmh = Math.ceil(Math.min(...speeds)); minKmh <= Math.floor(Math.max(...speeds)); minKmh++) {
      for (const high of [true, false]) {
        const rows = before.map((r,i) => (r.entryKmh >= minKmh) === high ? after[i] : r);
        if (rows.some((r,i) => !r.completed || r.timeMs > before[i].timeMs || r.collisions > before[i].collisions)) continue;
        const avoided = rows.reduce((n,r,i) => n + before[i].collisions - r.collisions, 0);
        const saving = rows.reduce((n,r,i) => n + before[i].timeMs - r.timeMs, 0);
        if (avoided > 0) choices.push({ minKmh, high, avoided, saving });
      }
    }
    const best = choices.sort((a,b) => b.avoided - a.avoided || b.saving - a.saving)[0];
    if (best) {
      const newLine = approachTrial.plan[key].entryLine;
      const fastLine = { fromCorner: key % corners.length, minKmh: best.minKmh,
        entryLine: best.high ? newLine : sectorGene.entryLine };
      const edit = best.high ? { fastLine } : { entryLine: newLine, fastLine };
      const plan = champion.plan.with(key, { ...sectorGene, ...edit });
      await pilot(plan, edit);
      const trial = options.find(t => t.id === digest(plan));
      if (trial) {
        trial.approachGate = { donor: approachTrial.id, starts, ...best };
        if (!finalists.includes(trial)) finalists.push(trial);
      }
    }
  }
  // Two consecutive turns can share one upstream speed reading. Race the threshold change
  // alone and together with a different drift, including a start already on the faster branch.
  if (speedCases) {
    const gate = sectorGene.fastLine;
    const affected = baseline.filter(r => speedCases.incidents.includes(r.offset) && !r.hot &&
      Number.isFinite(r.measuredKmh) && r.measuredKmh >= gate.minKmh - 15);
    if (affected.length) {
      const minKmh = Math.max(0, 5 * Math.floor((Math.min(...affected.map(r => r.measuredKmh)) - 2) / 5));
      const upstream = { fastLine: { ...gate, minKmh } };
      const nextGene = champion.plan[key + 1];
      const nextGate = { ...nextGene.fastLine, minKmh };
      const drifts = [nextGate];
      if (nextGene.hold > 0 && ['single', 'link', 'drag'].includes(nextGene.technique)) {
        drifts.push({ ...nextGate, technique: 'single', hold: nextGene.hold, lead: nextGene.lead + 10,
          triggerCurve: Math.max(0.001, (nextGate.triggerCurve ?? nextGene.triggerCurve ?? 0.009) - 0.002) });
      }
      const before = champion.plan.with(key, { ...sectorGene, ...upstream });
      const paired = [{ plan: before, edit: upstream }];
      for (const fastLine of drifts) {
        const following = { key: key + 1, edit: { fastLine } };
        const next = { ...nextGene, fastLine };
        paired.push({ plan: champion.plan.with(key + 1, next), edit: {}, following },
          { plan: before.with(key + 1, next), edit: upstream, following });
      }
      for (const { plan, edit, following } of paired) {
        await pilot(plan, edit, following);
        const trial = options.find(t => t.id === digest(plan));
        if (trial && !finalists.includes(trial)) finalists.push(trial);
      }
    }
  }
  const isWindow = t => !t.following && Object.keys(t.edit).length === 1 &&
    (releaseWindows.has(t.edit.nitroAfter) || Boolean(t.edit.nitroPedal || t.edit.wallNitro));
  const saving = t => t.rows.reduce((sum,r,i) => sum + baseline[i].timeMs - r.timeMs, 0);
  const isApproach = t => nextTurnContacts && !t.following && !t.fromLap &&
    Object.keys(t.edit).length === 1 && Object.hasOwn(t.edit, 'entryLine') &&
    t.rows.some((r,i) => nextTurnContacts.includes(r.offset) && r.collisions < baseline[i].collisions);
  if (nextTurnContacts) {
    for (const t of options.filter(isApproach))
      if (!finalists.includes(t)) finalists.push(t);
  }
  if (approachWallCase?.checkpoints.length) {
    const fix = options.filter(t => t.edit.wallSteer && !t.following &&
      t.rows.every((r,i) => r.completed && r.timeMs <= baseline[i].timeMs && r.collisions <= baseline[i].collisions) &&
      t.rows.some((r,i) => r.offset === approachWallCase.offset && r.collisions < baseline[i].collisions))
      .sort((a,b) => order(a.rank,b.rank) || saving(b)-saving(a))[0];
    if (fix && !finalists.includes(fix)) finalists.push(fix);
  }
  const recoveredCarry = carryOptions.filter(t => t.rows.every((r,i) => r.completed && r.collisions <= baseline[i].collisions) &&
    t.rows.some((r,i) => r.offset === carry.offset && r.timeMs < baseline[i].timeMs))
    .sort((a,b) => order(a.rank,b.rank) || saving(b)-saving(a));
  for (const conditional of [false, true]) {
    const best = recoveredCarry.find(t => (t.following?.edit.deferredNitroAfter !== undefined) === conditional);
    if (best && !finalists.includes(best)) finalists.push(best);
  }
  const bestWindow = options.filter(t => isWindow(t) && t.rows.some((r,i) =>
    r.timeMs !== baseline[i].timeMs || r.collisions !== baseline[i].collisions))
    .toSorted((a,b) => order(a.rank,b.rank) || saving(b)-saving(a))[0];
  if (bestWindow && !finalists.includes(bestWindow)) finalists.push(bestWindow);
  const pedalSavesTime = t => t.edit.nitroPedal && !t.following && t.rows.every((r,i) =>
    r.completed && r.timeMs <= baseline[i].timeMs && r.collisions <= baseline[i].collisions) &&
    t.rows.some((r,i) => r.timeMs < baseline[i].timeMs);
  const bestPedal = options.filter(pedalSavesTime).sort((a,b) => saving(b) - saving(a))[0];
  if (bestPedal && !finalists.includes(bestPedal)) finalists.push(bestPedal);
  if (tuneDriftHold) {
    const recovered = options.filter(t => !t.following && Object.hasOwn(t.edit, 'hold') &&
      t.rows.some((r,i) => missedSprays.includes(baseline[i]) && r.cornerSprays > 0 &&
        r.completed && r.timeMs < baseline[i].timeMs && r.collisions <= baseline[i].collisions));
    const bestRecovery = recovered.toSorted((a,b) => order(a.rank,b.rank) || saving(b)-saving(a))[0];
    if (bestRecovery && !finalists.includes(bestRecovery)) finalists.push(bestRecovery);
  }
  // Score both single edits on all seven starts when their pair reaches the final.
  for (const pair of finalists.slice()) {
    if (!pair.following || !Object.keys(pair.edit).length) continue;
    for (const t of options) {
      const upstreamOnly = !t.following && t.edit === pair.edit;
      const downstreamOnly = t.following === pair.following && !Object.keys(t.edit).length;
      if ((upstreamOnly || downstreamOnly) && !finalists.includes(t)) finalists.push(t);
    }
  }
  // A line that works on the other lap can depend on the car's exit from the preceding turn.
  // Run both single transfers and the complete pair from the grid, even if a single transfer loses.
  if (cycle >= 4 && phase === 0 && !hotOnly && key % corners.length < corners.length - 1) {
    const opposite = (key + corners.length) % total;
    const fromLap = 1 + Math.floor(opposite / corners.length);
    const local = key % corners.length;
    const transfers = [[key], [key + 1], [key, key + 1]].map(keys => ({ keys }));
    // A donor can carry stock through its third sector. Test the receiving turn's
    // release separately and with the entire approach, even when either loses alone.
    if (local + 4 < corners.length) {
      const thirdSpan = corners[local + 3].start - corners[local + 2].start;
      const donor = champion.plan[opposite + 2], original = champion.plan[key + 2];
      if ((donor.nitroAfter ?? 0) >= thirdSpan && (original.nitroAfter ?? 0) < thirdSpan) {
        const keys = [key, key + 1, key + 2], receiver = key + 3;
        const span = corners[local + 4].start - corners[local + 3].start;
        transfers.push({ keys });
        for (const fraction of [3 / 4, 5 / 6]) {
          const nitroAfter = 5 * Math.round(span * fraction / 5);
          if (nitroAfter <= (champion.plan[receiver].nitroAfter ?? 0) || nitroAfter >= span) continue;
          const release = { key: receiver, nitroAfter };
          transfers.push({ keys: [], release }, { keys, release });
        }
      }
    }
    for (const { keys, release } of transfers) {
      const plan = champion.plan.slice();
      for (const k of keys) plan[k] = champion.plan[opposite + k - key];
      if (release) plan[release.key] = { ...plan[release.key], nitroAfter: release.nitroAfter };
      const id = digest(plan);
      if (id === champion.id) continue;
      let trial = options.find(t => t.id === id);
      if (!trial) {
        trial = { id, edit: {}, plan };
        options.push(trial);
      }
      if (keys.length) trial.fromLap = fromLap;
      trial.transferKeys = keys.filter(k => JSON.stringify(plan[k]) !== JSON.stringify(champion.plan[k]));
      if (release) trial.releaseAfterTransfer = release;
      if (!finalists.includes(trial)) finalists.push(trial);
    }
  }
  // Keep the donor's sequence intact through linked bends so the exit of one feeds the next.
  // Read one complete checkpoint and race each block on the same seven starts as the reference.
  if (cycle >= 4 && phase === 0 && !hotOnly && existsSync(path.join(lab, 'search.json'))) {
    const local = key % corners.length;
    const ends = { 0: [4, 13], 4: [6], 6: [13], 13: [16], 16: [19] }[local] ?? [];
    if (ends.length) {
      const live = readJson(path.join(lab, 'search.json'));
      const donor = live.elites[0];
      if (live.version === verified.version && donor.sample.completed && donor.sample.timeMs < champion.centralMs &&
          donor.id === live.validation.id && digest(donor.plan) === donor.id && donor.plan.length === total) {
        for (const end of ends) {
          const stop = key + end - local;
          const plan = champion.plan.slice();
          plan.splice(key, stop - key, ...donor.plan.slice(key, stop));
          const id = digest(plan);
          if (id === champion.id || verified.seen.includes(id)) continue;
          let trial = options.find(t => t.id === id);
          if (!trial) {
            trial = { id, edit: {}, plan };
            options.push(trial);
          }
          trial.donorBlock = { id: donor.id, generation: live.validation.generation, first: key, last: stop - 1 };
          if (!finalists.includes(trial)) finalists.push(trial);
        }
      }
    }
  }
  let winner;
  for (const t of finalists) {
    t.rows = await sample(t.plan, grid);
    t.rank = score(t.rows);
    for (const [i, r] of t.rows.entries()) {
      assert.equal(r.entryMs, baseline[i].entryMs);
      assert.equal(r.entryKmh, baseline[i].entryKmh);
    }
    const saved = median(t.rows.map((r, i) => baseline[i].timeMs - r.timeMs));
    const rareWindow = isWindow(t) && t.rows.every((r,i) =>
      r.completed && r.timeMs <= baseline[i].timeMs && r.collisions <= baseline[i].collisions) &&
      t.rows.some((r,i) => r.timeMs < baseline[i].timeMs || r.collisions < baseline[i].collisions);
    const rankChange = order(t.rank, winner?.rank ?? score(baseline));
    const incumbent = winner?.rows ?? baseline;
    const dominates = rankChange === 0 &&
      t.rows.every((r,i) => r.completed && r.timeMs <= incumbent[i].timeMs && r.collisions <= incumbent[i].collisions) &&
      t.rows.some((r,i) => r.timeMs < incumbent[i].timeMs || r.collisions < incumbent[i].collisions);
    if (
      !verified.seen.includes(t.id) &&
      saved >= 0 &&
      t.rank[0] === 0 &&
      t.rank[1] <= score(baseline)[1] &&
      (rankChange < 0 || dominates || (rankChange === 0 && rareWindow && (!winner || saving(t) > saving(winner))))
    )
      winner = t;
  }
  const record = {
    key,
    lap: 1 + Math.floor(key / corners.length),
    name: corners[key % corners.length].name,
    cycle,
    phase,
    hotOnly,
    ...(caseFile && { caseFile }),
    ...(wallCase && { wallCase }),
    ...(wallDonors && { wallDonors: wallDonors.map(d => d.id) }),
    ...(approachWallCase && { approachWallCase }),
    ...(releaseCase && { releaseCase }),
    ...(carry && { carry }),
    ...(speedCases && { speedCases }),
    ...(nextTurnContacts && { nextTurnContacts }),
    ...(tuneDriftHold && { missedSprayOffsets: missedSprays.map(r => r.offset) }),
    source,
    grid,
    baseline,
    options: options.map(({ plan, ...t }) => t),
    selected: winner?.id ?? null,
    races: cache.size + (wallCase ? 2 : 0) + (approachWallCase ? 2 : 0) +
      (releaseCase && !carry ? 2 : 0) + 2 * carryProbes,
    at: new Date().toISOString(),
  };
  state.processed++;
  state.races += record.races;
  state.slots[key] = record;
  if (winner) {
    state.proposed++;
    state.pending = {
      id: winner.id,
      plan: winner.plan,
      parent: champion.id,
      sourceGeneration: champion.generation,
      key,
      ...((isWindow(winner) || isApproach(winner) || winner.approachGate || (winner.edit.wallSteer && !winner.following)) && { verifyRare: true }),
    };
    if (approachWallCase?.checkpoints.length && !winner.edit.wallSteer) {
      const backup = finalists.filter(t => t.edit.wallSteer && !t.following && !verified.seen.includes(t.id) &&
        t.rows.some((r,i) => r.offset === approachWallCase.offset && r.collisions < baseline[i].collisions) &&
        t.rows.every((r,i) => r.completed && r.collisions <= baseline[i].collisions && r.timeMs <= baseline[i].timeMs))
        .sort((a,b) => order(a.rank,b.rank) || saving(b)-saving(a))[0];
      if (backup) {
        record.wallAlternative = backup.id;
        state.wallAlternative = { ...state.pending, id: backup.id, plan: backup.plan, verifyRare: true };
      }
    }
    if (bestPedal && bestPedal !== winner && pedalSavesTime(bestPedal)) {
      record.pedalAlternative = bestPedal.id;
      state.pedalAlternative = { ...state.pending, id: bestPedal.id, plan: bestPedal.plan, verifyRare: true };
    }
  }
  atomicJson(file, state);
  publish();
  console.log(state.processed, record.lap, record.name, winner?.id ?? 'Keep');
}
publish();
do {
  const verified = readJson(path.join(lab, 'verified', 'standings.json'));
  if (state.pending && verified.seen.includes(state.pending.id)) {
    delete state.pending;
    const alternative = state.wallAlternative ?? state.pedalAlternative;
    if (alternative?.parent === verified.champion.id && !verified.seen.includes(alternative.id)) {
      state.pending = alternative;
      state.proposed++;
    }
    delete state.wallAlternative;
    delete state.pedalAlternative;
    atomicJson(file, state);
  }
  if (!state.pending) await sector(verified);
  if (mode === 'continuous') await wait(state.pending ? 5000 : 2000);
} while (mode === 'continuous');
