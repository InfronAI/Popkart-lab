import path from 'node:path';
import { createHash } from 'node:crypto';
import { dataDirectory } from './user-context.mjs';
import { readJson } from './storage.mjs';
import { BendPolicy } from './bend-policy.mjs';
import { surveyPath } from './bend-course.mjs';
export function loadBendBase(baseId) {
  const parent = readJson(path.join(dataDirectory(), 'bend-training', baseId, 'report.json'));
  const weights = parent.rows?.find((r) => r.mode === 'imitation')?.model;
  if (parent.track !== 'village_R01' || parent.vehicle !== 1587 || weights?.actor?.length !== 14)
    throw Error('Please select Shadow Xun demonstration group model in double corner experiment');
  const line = surveyPath();
  if (parent.referenceHash !== createHash('sha256').update(JSON.stringify(line)).digest('hex'))
    throw Error('Current calibrated line inconsistent with training line of entry model');
  return { parent, line, frozen: new BendPolicy(0, weights) };
}
