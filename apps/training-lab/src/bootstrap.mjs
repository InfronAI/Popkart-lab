import { registerHooks } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';
import { airModule } from './air-module.mjs';

try { process.loadEnvFile(new URL('../.env', import.meta.url)); }
catch (error) { if (error.code !== 'ENOENT') throw error; }

// Support both the repository subdirectory and the original adjacent layout.
// Keep path discovery outside the physics fingerprint so existing models remain compatible.
if (!process.env.KARTSIM_ROOT && existsSync(new URL('../../../KartSim/client/package.json', import.meta.url)))
  process.env.KARTSIM_ROOT = fileURLToPath(new URL('../../../KartSim/', import.meta.url));

registerHooks({
  load(url, context, next) {
    if (url.startsWith('file:') && url.endsWith('/generated/vehicle.js?race-air'))
      return { format: 'module', shortCircuit: true, source: airModule(new URL(url)) };
    if (url.startsWith('file:') && url.endsWith('?raw')) {
      return { format: 'module', shortCircuit: true,
        source: `export default ${JSON.stringify(readFileSync(new URL(url.slice(0, -4)), 'utf8'))}` };
    }
    return next(url, context);
  },
});
register();
globalThis.document ??= { createElement: () => ({ relList: { supports: () => true } }) };

// A standalone KartSim checkout has no external experiment commands.
const legacyCommands = new URL('../../../bin/legacy-paths.mjs', import.meta.url);
if (existsSync(legacyCommands)) await import(legacyCommands);
