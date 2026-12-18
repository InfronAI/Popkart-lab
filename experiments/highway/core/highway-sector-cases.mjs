import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { readJson, atomicJson } from '../../../apps/training-lab/src/storage.mjs';
import { raceHighway } from './highway-driving.mjs';

// Reuse only completed verification groups. A collision must reproduce on today's plan
// to receive collision priority. The next challenger's fresh draws remain independent.
const duelIncidents = new Map();
const replayIncidents = new Map();
const failedApproaches = new Map();
function replayContacts(lab, plans, champion, reviewedStarts) {
  const result = [];
  for (const plan of [...plans].sort()) {
    const dir = path.join(lab, 'reviews', plan);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)
      .filter((n) => n.startsWith('offset-'))
      .sort()) {
      const file = path.join(dir, name, 'report.json'),
        keys = path.join(dir, name, 'offset.keys');
      if (!existsSync(file) || !existsSync(keys)) continue;
      const stamp = [statSync(file).mtimeMs, statSync(keys).mtimeMs].join('/');
      if (replayIncidents.get(file)?.stamp !== stamp) {
        const report = readJson(file);
        if (
          report.id !== plan ||
          !report.row.completed ||
          createHash('sha256').update(readFileSync(keys)).digest('hex') !== report.keySha256
        )
          continue;
        const incidents = report.row.sectors
          .filter((s) => s.contacts)
          .map((s) => ({
            replay: report.replayId,
            plan,
            offset: report.row.offset,
            key: s.key,
          }));
        replayIncidents.set(file, { stamp, incidents, offset: report.row.offset });
      }
      const replay = replayIncidents.get(file);
      if (plan === champion) reviewedStarts.add(replay.offset);
      result.push(...replay.incidents);
    }
  }
  return result;
}

function historicalContacts(lab, champion, reviewedStarts) {
  const directory = path.join(lab, 'verified', 'duels');
  const plans = new Set([champion]);
  if (!existsSync(directory)) return replayContacts(lab, plans, champion, reviewedStarts);
  const result = [];
  for (const name of readdirSync(directory)
    .filter((n) => /^[a-f0-9]{20}\.json$/.test(n))
    .sort()) {
    const file = path.join(directory, name);
    if (!duelIncidents.has(file)) {
      const duel = readJson(file),
        incidents = [];
      if (!duel.promoted && duel.rare?.groups?.length) {
        const rows = [duel.first, duel.fresh, ...duel.rare.groups].filter(Boolean)
          .flatMap(group => group.rows)
          .filter(r => r.previous.timeMs !== r.candidate.timeMs ||
            r.previous.collisions !== r.candidate.collisions);
        if (rows.some(r => r.candidate.timeMs > r.previous.timeMs || r.candidate.collisions > r.previous.collisions)) {
          failedApproaches.set(file, { lab, previous: duel.previous, id: duel.challenger, plan: duel.plan, rows });
        }
      }
      for (const group of [duel.fresh, ...(duel.rare?.groups ?? [])].filter(Boolean)) {
        for (const row of group.rows) {
          for (const side of duel.promoted ? ['previous', 'candidate'] : ['previous']) {
            for (const [key, count] of row[side].contacts ?? []) {
              if (count > 0)
                incidents.push({
                  duel: duel.challenger,
                  plan: side === 'previous' ? duel.previous : duel.challenger,
                  offset: row.offset,
                  key,
                });
            }
          }
        }
      }
      duelIncidents.set(file, {
        incidents,
        lab,
        parent: duel.previous,
        plans: duel.promoted ? [duel.previous, duel.challenger] : [duel.previous],
      });
    }
    const duel = duelIncidents.get(file);
    result.push(...duel.incidents);
    for (const id of duel.plans) plans.add(id);
  }
  return [...result, ...replayContacts(lab, plans, champion, reviewedStarts)];
}

// Recover single wall corrections already raced against this reference. Their completed
// duels also supply clean starts where changing the steering affected the lap time.
export function verifiedWallRules(lab, champion, key) {
  const rules = [];
  for (const [file, entry] of duelIncidents) {
    if (entry.lab !== lab || entry.parent !== champion.id) continue;
    if (entry.wallRule === undefined) {
      const duel = readJson(file);
      const changed = duel.plan.flatMap((g, i) =>
        JSON.stringify(g) === JSON.stringify(champion.plan[i]) ? [] : [i]);
      const i = changed[0];
      const rule = duel.plan[i]?.wallSteer;
      entry.wallRule = null;
      if (changed.length === 1 && rule &&
          JSON.stringify({ ...champion.plan[i], wallSteer: rule }) === JSON.stringify(duel.plan[i])) {
        const witnesses = [duel.first, duel.fresh, ...(duel.rare?.groups ?? [])].filter(Boolean)
          .flatMap(g => g.rows).filter(r => r.previous.timeMs !== r.candidate.timeMs ||
            r.previous.collisions !== r.candidate.collisions).map(r => r.offset);
        entry.wallRule = { key: i, id: duel.challenger, rule, witnesses };
      }
    }
    if (entry.wallRule?.key === key) rules.push(entry.wallRule);
  }
  return rules;
}

// Prefer the single entry-line change that prevented the most contacts in the next turn.
export function failedApproach(lab, champion, key) {
  let best, most = 0;
  for (const trial of failedApproaches.values()) {
    if (trial.lab !== lab || trial.previous !== champion.id) continue;
    const original = champion.plan[key], changed = trial.plan[key];
    if (original.fastLine || !Number.isFinite(changed.entryLine) || original.entryLine === changed.entryLine) continue;
    const expected = champion.plan.with(key, { ...original, entryLine: changed.entryLine });
    if (JSON.stringify(expected) !== JSON.stringify(trial.plan)) continue;
    const fixes = trial.rows.filter(r => r.previous.contacts?.some(([k]) => k === key + 1) &&
      r.candidate.collisions < r.previous.collisions);
    if (fixes.length > most) {
      best = trial;
      most = fixes.length;
    }
  }
  return best;
}

// Training starts only. Rank actual split times and contacts from the current champion.
export async function sectorCases(lab, champion, version) {
  const file = path.join(lab, 'sweep', 'cases', champion.id + '-' + version + '.json');
  const existing = existsSync(file) ? readJson(file) : null;
  const reviewed = new Set();
  const incidents = historicalContacts(lab, champion.id, reviewed);
  const reviewedStarts = [...reviewed].sort((a, b) => a - b);
  if (existing && JSON.stringify(existing.incidents) === JSON.stringify(incidents) &&
      JSON.stringify(existing.reviewedStarts) === JSON.stringify(reviewedStarts)) return existing;
  const known = [-1.69629467, -0.08491401, -0.163769, -1.77967889, -0.65898291, -1.87954895, -0.49333532];
  const offsets = [
    ...known,
    ...Array.from({ length: 37 }, (_, i) => {
      const jitter =
        createHash('sha256')
          .update('sector-cases-v1/' + champion.id + '/' + i)
          .digest()
          .readUInt32BE() /
        2 ** 32;
      return Number((-2 + (4 * (i + jitter)) / 37).toFixed(8));
    }),
  ];
  assert.equal(new Set(offsets).size, offsets.length);
  const previous = new Map(existing?.rows.map((row) => [row.offset, row]));
  const rows = [];
  for (const offset of new Set([...offsets, ...incidents.map((r) => r.offset), ...reviewedStarts])) {
    if (previous.has(offset)) {
      rows.push(previous.get(offset));
      continue;
    }
    const r = await raceHighway(champion.plan, offset);
    rows.push({
      offset,
      timeMs: r.timeMs,
      completed: r.completed,
      collisions: r.collisions,
      sectors: r.sectors.map((s) => ({
        key: s.key,
        ms: s.duration,
        contacts: s.contacts,
        hot: s.fastLine?.applied ?? false,
      })),
    });
  }
  const slots = champion.plan.map((g, key) => {
    const cases = rows.flatMap((r) => {
      const i = r.sectors.findIndex((s) => s.key === key);
      if (i < 0) return [];
      const s = r.sectors[i],
        following = r.sectors[i + 1];
      return [
        {
          offset: r.offset,
          hot: s.hot,
          ms: s.ms,
          contacts: s.contacts,
          combinedMs: s.ms + (following?.ms ?? 0),
          combinedContacts: s.contacts + (following?.contacts ?? 0),
        },
      ];
    });
    const choose = (group) => {
      const local = group.toSorted((a, b) => b.contacts - a.contacts || b.ms - a.ms)[0];
      if (!local) return [];
      const linked = group
        .filter((x) => x.offset !== local.offset)
        .toSorted((a, b) => b.combinedContacts - a.combinedContacts || b.combinedMs - a.combinedMs)[0];
      return [local, linked].filter(Boolean);
    };
    return { key, ordinary: choose(cases), hot: g.fastLine ? choose(cases.filter((x) => x.hot)) : [] };
  });
  const result = { id: champion.id, version, known, incidents, reviewedStarts, rows, slots };
  atomicJson(file, result);
  return result;
}
