import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const KARTSIM = path.resolve(process.env.KARTSIM_ROOT || path.join(ROOT, '../../KartSim'));
export const DATA = path.resolve(process.env.KART_AI_DATA || path.join(ROOT, 'data'));
export const RULES = 'kartsim-static-ppo-v1';
export const OBS_VERSION = 'route-rays-28-v1';
export const ACTION_VERSION = 'kart-12-v1';
export const DEFAULT_CONFIG = Object.freeze({
  trackId: 'village_R01', vehicleId: 373, laps: 2, seed: 42,
  totalSteps: 100_000, rolloutSteps: 1024, learningRate: 0.0003,
  entropy: 0.01, epochs: 4, batchSize: 64, gamma: 0.99, gaeLambda: 0.95,
  clip: 0.2, evaluationEvery: 5, evaluationEpisodes: 3,
  maxEpisodeSeconds: 240, guidance: 3, collisionPenalty: 2, progressReward: 0.05,
  exceedPolicy: false, exceedFadeSteps: 0, referenceId: '', referencePlayer: 0, imitationWeight: 0.15,
});
export const TRACK_IDS = ['village_R01', 'desert_R01', 'ice_R01', 'forest_R02',
  'village_R02', 'beach_R01', 'village_R06', 'factory_R01'];
export const VEHICLES = [
  { id: 373, name: 'Practice Benchmark Car · 373', grade: 5 },
  { id: 1, name: 'Basic Car · 1', grade: 5 },
  { id: 1587, name: 'Model · 1587', grade: 9 },
  { id: 1574, name: 'Model · 1574', grade: 9 },
  { id: 1636, name: 'Light Knight Xun · 1636', grade: 9 },
  { id: 1449, name: 'Subwoofer V1 · 1449', grade: 8 },
];

export function validateConfig(input, tracks = TRACK_IDS) {
  const c = { ...DEFAULT_CONFIG };
  for (const key of Object.keys(c)) if (input[key] !== undefined) c[key] = input[key];
  if (!tracks.includes(c.trackId)) throw new Error('Please select track from list');
  if (!VEHICLES.some(v => v.id === c.vehicleId)) throw new Error('Unsupported model');
  if (typeof c.exceedPolicy !== 'boolean' || (c.exceedPolicy && ![1587, 1574, 1636, 1449].includes(c.vehicleId)))
    throw new Error('EX strategy only supports Xun and V1 models (1587 / 1574 / 1636 / 1449)');
  if (typeof c.referenceId !== 'string' || (c.referenceId && !/^[a-f0-9]{24}$/.test(c.referenceId))) throw new Error('Invalid learning replay ID');
  if (c.exceedFadeSteps && (!c.exceedPolicy || !c.referenceId)) throw new Error('EX hint requires EX model and learning replay');
  const limits = {
    exceedFadeSteps: [0, 10000000, true],
    laps: [1, 5, true], seed: [0, 2147483647, true], totalSteps: [64, 10000000, true],
    rolloutSteps: [64, 4096, true], learningRate: [0.000001, 0.01], entropy: [0, 0.2],
    epochs: [1, 10, true], batchSize: [16, 256, true], gamma: [0.8, 0.9999],
    gaeLambda: [0.8, 1], clip: [0.05, 0.4], evaluationEvery: [1, 50, true],
    evaluationEpisodes: [1, 10, true], maxEpisodeSeconds: [10, 600], guidance: [0, 8],
    collisionPenalty: [0, 20], progressReward: [0.001, 1],
    referencePlayer: [0, 7, true], imitationWeight: [0, 1],
  };
  for (const [key, [min, max, integer]] of Object.entries(limits)) {
    if (typeof c[key] !== 'number' || !Number.isFinite(c[key]) || c[key] < min || c[key] > max || (integer && !Number.isInteger(c[key])))
      throw new Error(`${key} must be ${integer ? 'an integer' : 'a number'} between ${min} and ${max}`);
  }
  return c;
}
