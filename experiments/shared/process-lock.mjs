// The OS releases this lock even if a worker crashes. The child inherits the CLI and preload flags.
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

export function runUnderLock(directory, filename, environmentKey) {
  if (process.env[environmentKey] === directory) return;
  mkdirSync(directory, { recursive: true });
  const mac = process.platform === 'darwin';
  const args = [
    ...(mac ? ['-k', '-t', '0'] : ['-n']),
    path.join(directory, filename), process.execPath, ...process.execArgv, ...process.argv.slice(1),
  ];
  const child = spawnSync(mac ? '/usr/bin/lockf' : 'flock', args, {
    env: { ...process.env, [environmentKey]: directory }, stdio: 'inherit',
  });
  if (child.error) throw child.error;
  process.exit(child.status ?? 1);
}
