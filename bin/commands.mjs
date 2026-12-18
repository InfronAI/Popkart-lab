// The directory is the command group. Adding a script makes it discoverable.
import { readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
export const workspace = new URL('../', import.meta.url);
export const commandGroups = [
  'experiments/highway/search', 'experiments/highway/diagnostics', 'experiments/highway/tuning',
  'experiments/training', 'experiments/evaluation', 'tools/assets',
];
const libraries = new Set(['prepare-rider-assets.mjs', 'prepare-vehicle-assets.mjs']);
export function commands() {
  const result = new Map();
  for (const group of commandGroups) {
    const directory = new URL(group + '/', workspace);
    const files = readdirSync(directory, { recursive: true, withFileTypes: true });
    for (const file of files.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      if (!file.isFile() || !file.name.endsWith('.mjs') || libraries.has(file.name)) continue;
      const name = file.name.slice(0, -4);
      if (result.has(name)) throw Error('Duplicate Experiment Command ' + name);
      result.set(name, { group, url: pathToFileURL(path.join(file.parentPath, file.name)) });
    }
  }
  return result;
}
