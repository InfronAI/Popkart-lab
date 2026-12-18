import { labUrl } from '../shared/workspace.mjs';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportSimulationKsv } from '../../apps/training-lab/src/replays.mjs';
import { atomicJson } from '../../apps/training-lab/src/storage.mjs';
import { summarizeEvaluation } from '../../apps/training-lab/src/policy.mjs';
import { replayDrivingEvents } from '../shared/cornering.mjs';

export function validateDrivingPolicy(env, drive, offsets) {
  const episodes = offsets.map(offset => {
    let obs = env.reset(offset);
    while (!env.done) obs = env.step(drive(obs)).observation;
    return { offset, ...env.result() };
  });
  return { ...summarizeEvaluation(episodes), episodes };
}

export async function evaluateModel(dir, env, boosts) {
  const output = path.join(dir, 'evaluation');
  execFileSync(process.execPath, ['--import', './src/bootstrap.mjs', 'scripts/evaluate.mjs',
    '--model', path.join(dir, 'model.json'), '--episodes', '3', '--output', output],
  { cwd: fileURLToPath(labUrl), stdio: 'inherit' });
  const center = JSON.parse(await readFile(path.join(output, 'replay-2.json'), 'utf8'));
  await writeFile(path.join(output, 'replay-2.ksv'), exportSimulationKsv(center));
  if (boosts) atomicJson(path.join(output, 'events-2.json'), replayDrivingEvents(env, center, boosts));
  return JSON.parse(await readFile(path.join(output, 'report.json'), 'utf8'));
}
