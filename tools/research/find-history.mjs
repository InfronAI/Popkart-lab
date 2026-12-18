// Search the notes directly so new Markdown records need no index rebuild.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const docs = path.join(root, 'docs');
const args = process.argv.slice(2);
const terms = args.filter(arg => arg !== '--all').map(arg => arg.toLowerCase());
if (!terms.length || terms.includes('--help')) {
  console.log('Usage: npm run history -- lap 2 bridge head nitro\nEnter a candidate ID or keywords. Use --all to show more than eight results.');
  process.exit(0);
}
if (terms.length === 1 && /^[a-f0-9]{20}$/.test(terms[0])) {
  const archive = path.join(root, 'archives');
  const roots = [root, ...(existsSync(archive) ? readdirSync(archive, { withFileTypes: true })
    .filter(dir => dir.isDirectory()).map(dir => path.join(archive, dir.name)) : [])];
  for (const dir of roots) {
    const duel = path.join(dir, 'results/highway-evolution/live/verified/duels', terms[0] + '.json');
    if (!existsSync(duel)) continue;
    const row = JSON.parse(readFileSync(duel, 'utf8'));
    if (row.challenger === terms[0] && typeof row.promoted === 'boolean') {
      console.log('Official re-verification' + (row.promoted ? 'Adopted' : 'Not adopted') + '  ' + path.relative(root, duel));
    }
  }
}
const files = readdirSync(docs, { recursive: true })
  .filter(file => file.endsWith('.md')).sort();
const hits = [];
for (const file of files) {
  const source = path.join(docs, file);
  const lines = readFileSync(source, 'utf8').split(/\r?\n/);
  let heading = file, fenced = false;
  for (const [i, line] of lines.entries()) {
    if (line.trimStart().startsWith('```')) { fenced = !fenced; continue; }
    if (fenced) continue;
    if (/^#+ /.test(line)) { heading = line.replace(/^#+ /, ''); continue; }
    const plain = line.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[`*]/g, '').trim();
    if (!plain) continue;
    const text = plain.toLowerCase();
    const context = heading.toLowerCase();
    if (!terms.every(term => text.includes(term) || context.includes(term))) continue;
    const evidence = [...line.matchAll(/\]\(([^)]+\.json)\)/g)]
      .map(match => path.resolve(path.dirname(source), match[1])).filter(existsSync);
    const direct = terms.filter(term => text.includes(term)).length;
    hits.push({ source: path.relative(root, source), line: i + 1, heading, plain, evidence, direct });
  }
}
hits.sort((a,b) => b.direct - a.direct || Number(!!b.evidence.length) - Number(!!a.evidence.length));
const seen = new Set();
const unique = hits.filter(hit => {
  if (seen.has(hit.plain)) return false;
  seen.add(hit.plain);
  return true;
});
console.log(unique.length + ' matches');
for (const hit of args.includes('--all') ? unique : unique.slice(0, 8)) {
  const positions = terms.map(term => hit.plain.toLowerCase().indexOf(term)).filter(i => i >= 0);
  const start = positions.length ? Math.max(0, Math.min(...positions) - 25) : 0;
  console.log('\n' + hit.source + ':' + hit.line + '  ' + hit.heading);
  console.log((start ? '…' : '') + hit.plain.slice(start, start + 170) + (hit.plain.length > start + 170 ? '…' : ''));
  for (const file of hit.evidence.slice(0, 2)) console.log('  ' + path.relative(root, file));
}
