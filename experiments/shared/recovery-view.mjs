import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

// The self-contained view only needs a few seconds around each intervention.
export async function writeRecoveryView(dir, controllers) {
  const clips = [];
  for (const c of controllers) {
    const e = c.episodes[c.exportedEpisode];
    if (!e.start || !e.release) continue;
    const readReplay = async kind => JSON.parse(await readFile(path.join(dir, c.prefix + '-' + kind + '.json'), 'utf8'));
    const [nominal, disturbed] = await Promise.all([readReplay('nominal'), readReplay('disturbed')]);
    const from = Math.max(0, e.start.timeMs - 2048);
    const to = Math.min(disturbed.result.timeMs, nominal.result.timeMs,
      e.release.timeMs + (e.recoveryMs ?? 8192) + 1536);
    if (to <= from) continue;
    const trim = replay => {
      const cols = replay.columns;
      const rows = replay.frames.filter(r => r[cols.indexOf('timeMs')] >= from - 128 && r[cols.indexOf('timeMs')] <= to + 128);
      return rows.map(row => ['timeMs', 'x', 'z', 'speedKmh'].map(k => row[cols.indexOf(k)]));
    };
    const samples = disturbed.controls.samples.filter(row => row[1] > from && row[0] <= to);
    const folder = path.basename(path.dirname(c.file));
    const labels = { 'clearance-imitation-': 'wall distance braking stable version', 'action-refinement-': 'wall distance braking speedup version', 'recovery-training-': 'correction training version' };
    const matched = Object.entries(labels).find(([prefix]) => folder.startsWith(prefix));
    clips.push({ name: matched ? matched[1] + ' · ' + folder.slice(matched[0].length) : folder, from, to, nominal: trim(nominal),
      disturbed: trim(disturbed), samples, names: disturbed.actions,
      event: { offset: e.offset, distance: e.distance, direction: e.direction,
        start: e.start.timeMs, release: e.release.timeMs, confirmed: e.within?.confirmedMs ?? null,
        deltaMs: e.deltaMs, contacts: e.contacts.filter(h => h.timeMs >= from && h.timeMs <= to), inputs: e.inputs } });
  }
  if (!clips.length) return;
  const template = await readFile(new URL('./recovery-view.html', import.meta.url), 'utf8');
  const payload = JSON.stringify(clips).replaceAll('<', '\\u003c');
  await writeFile(path.join(dir, 'recovery.html'), template.replace('<!--CLIPS-->', () => payload));
}
