// Archived Node invocations preload the lab bootstrap and use a flat filename.
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { commands, workspace } from './commands.mjs';

const legacyDirectory = new URL('bin/legacy/', workspace);
const supportDirectories = ['experiments/shared', 'experiments/highway/core', 'experiments/highway/search', 'tools/assets'];
let catalog;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!/^(?:file:|\/|\.)/.test(specifier) || !/\.(?:mjs|json)$/.test(specifier))
      return nextResolve(specifier, context);

    const url = new URL(specifier, context.parentURL ?? workspace);
    const directory = new URL('.', url).href;
    if ((directory !== workspace.href && directory !== legacyDirectory.href) || existsSync(url))
      return nextResolve(specifier, context);

    const filename = url.pathname.split('/').at(-1);
    catalog ??= commands();
    const command = filename.endsWith('.mjs') && catalog.get(filename.slice(0, -4));
    if (command) return nextResolve(command.url.href, context);

    // Shared modules, asset helpers and the checkpoint manifest are not CLI commands.
    for (const dir of supportDirectories) {
      const source = new URL(dir + '/' + filename, workspace);
      if (existsSync(source)) return nextResolve(source.href, context);
    }
    return nextResolve(specifier, context);
  },
});
