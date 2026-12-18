import { fileURLToPath } from 'node:url';
import { commands, workspace } from './commands.mjs';

const [name, ...args] = process.argv.slice(2);
const catalog = commands();
if (!name || ['--help', '--list', 'list'].includes(name)) {
  for (const group of new Set([...catalog.values()].map(command => command.group))) {
    console.log('\n' + group);
    for (const [key, command] of catalog) if (command.group === group) console.log('  ' + key);
  }
} else if (!catalog.has(name)) {
  console.error('未知命令 ' + name + '。用 node bin/lab.mjs --list 查看可用命令。');
  process.exitCode = 2;
} else {
  const { url } = catalog.get(name);
  const bootstrap = new URL('apps/training-lab/src/bootstrap.mjs', workspace);
  await import(bootstrap);
  // The process-locked workers re-execute their entry point in a fresh Node process.
  process.execArgv.push('--import', bootstrap.href);
  process.argv = [process.execPath, fileURLToPath(url), ...args];
  await import(url);
}
