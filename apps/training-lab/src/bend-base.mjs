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
    throw Error('请选择双弯道实验中疾影的示范组模型');
  const line = surveyPath();
  if (parent.referenceHash !== createHash('sha256').update(JSON.stringify(line)).digest('hex'))
    throw Error('当前标定走线与入弯模型的训练走线不一致');
  return { parent, line, frozen: new BendPolicy(0, weights) };
}
