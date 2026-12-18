import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, existsSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { restoreReferenceHistory } from './reference-evaluation.mjs';
import { randomUUID } from 'node:crypto';
import { dataDirectory, onlineUser } from './user-context.mjs';

export function atomicJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  renameSync(temp, file);
}
export function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT' && arguments.length > 1) return fallback; throw e; }
}
export function taskDir(id) {
  if (!/^[a-z0-9-]{1,80}$/.test(id)) throw new Error('Invalid task ID.');
  return path.join(dataDirectory(), 'tasks', id);
}
// Only expose the training method and numeric evidence, never uploaded file paths.
export function importedTraining(checkpoint) {
  const { imitation, refinement, recoveryTraining, trackTransfer, trackAdaptation, distillation, distillationSelection } = checkpoint;
  const ex = checkpoint.progress?.exceedImitation;
  if (checkpoint.config?.exceedFadeSteps && Number.isSafeInteger(ex?.releaseLabels) && ex.releaseLabels > 0 &&
      Number.isSafeInteger(ex.batches) && ex.batches > 0)
    return 'EX action imitation ' + ex.releaseLabels + ' Demonstrate release samples, then gradually remove position prompts to train PPO';
  const teachers = new Map([['route', 'Route rules'], ['cornering', 'Drift and nitro'], ['grip', 'Grip cornering'], ['clearance', 'Wall distance and pre-corner braking']]);
  const trackName = id => typeof id === 'string' && /^[a-z]+_R\d{2}$/.test(id)
    ? ({ village_R01: 'Village Highway', forest_R02: 'Forest hairpin' })[id] ?? id : 'Original track';
  if (Array.isArray(distillationSelection?.stages)) {
    const { stages, fraction } = distillationSelection;
    if (stages.length === 2 && stages.every(Number.isSafeInteger) && Number.isFinite(fraction) && fraction >= 0 && fraction <= 1)
      return 'Dual track student learns action probabilities of two specialized models · Phase ' + stages[0] + ' Phase weight ' + Math.round((1 - fraction) * 100) + '% , Phase ' + stages[1] + ' Phase weight ' + Math.round(fraction * 100) + '%';
    if (stages.length === 1 && Number.isSafeInteger(stages[0]))
      return stages[0] === 0 ? 'Dual track model · Pre-distillation weights' : 'Dual track distilled model · Phase ' + stages[0] + ' Phase';
  }
  if (Array.isArray(distillation?.provenance))
    return 'Inherit previous student weights, then learn action probabilities of specialized models for each track';
  if (trackAdaptation?.sourceSignature && trackAdaptation?.targetSignature)
    return 'Inherit' + trackName(trackAdaptation.sourceSignature.trackId) + 'weights, then' +
      trackName(trackAdaptation.targetSignature.trackId) + 'Learn' + (teachers.get(trackAdaptation.teacher) ?? 'Demonstration') + 'actions, while retaining original track driving';
  if (trackTransfer?.sourceSignature && trackTransfer.targetTrainingSteps === 0)
    return 'Directly import' + trackName(trackTransfer.sourceSignature.trackId) + 'model weights';
  if (!Number.isSafeInteger(imitation?.trainingLabels) || imitation.trainingLabels <= 0) return '';
  const teacher = teachers.get(imitation.teacher ?? 'route') ?? 'Driving';
  if (recoveryTraining?.sourceHash) return 'Inherit' + teacher + 'Imitation model, continue training with corrective actions after steering perturbation';
  if (refinement?.sourceHash) return 'Inherit' + teacher + 'Imitation model, then adjust brake and steering output bias';
  return teacher + 'Demonstration controller annotates actions, accumulating ' + imitation.trainingLabels.toLocaleString('en-US') + ' training labels';
}
export function archivedTrack(id) {
  if (!id || !/^[a-z0-9-]{1,80}$/.test(id)) return null;
  const root = path.join(dataDirectory(), 'archives');
  if (!existsSync(root)) return null;
  for (const archive of readdirSync(root, { withFileTypes: true })) {
    if (!archive.isDirectory()) continue;
    const saved = readJson(path.join(root, archive.name, id, 'task.json'), null);
    if (saved?.id === id && saved.config?.trackId) return saved.config.trackId;
  }
  return null;
}
export function loadTasks() {
  const dir = path.join(dataDirectory(), 'tasks'); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tasks = new Map();
  for (const id of readdirSync(dir)) {
    const file = path.join(taskDir(id), 'task.json'); if (!existsSync(file)) continue;
    try {
      const task = readJson(file);
      // Older imports kept their provenance only in the unmodified step-zero checkpoint.
      if (!task.parentId && !task.importedTraining && !task.steps && (!task.initialPolicy || task.initialPolicy === 'imported')) {
        let training;
        try {
          const checkpoint = readJson(path.join(taskDir(id), 'latest.json'), null);
          training = checkpoint?.progress?.steps === 0 && importedTraining(checkpoint);
        } catch (e) { console.warn(`Cannot read task ${id} Model source: ${e.message}`); }
        if (training) {
          task.initialPolicy = 'imported'; task.importedTraining = training;
          atomicJson(file, task);
        }
      }
      if (['running', 'loading', 'queued', 'pausing', 'stopping', 'evaluating'].includes(task.status)) {
        task.status = 'paused'; task.message = 'Service restarted, recent checkpoint saved, can continue training';
        const checkpoint = readJson(path.join(taskDir(id), 'latest.json'), null);
        if (checkpoint?.progress) Object.assign(task, checkpoint.progress);
        atomicJson(file, task);
      }
      restoreReferenceHistory(task, task.config, taskDir(id));
      tasks.set(id, task);
    } catch (e) { console.error(`Skip unreadable tasks ${id}: ${e.message}`); }
  }
  return tasks;
}
const settingsFile = () => path.join(dataDirectory(), 'settings.json');
export function readSettings() {
  return { baseUrl: 'https://api.deepseek.com', model: '', apiKey: '', ...readJson(settingsFile(), {}),
    ...(!onlineUser() && process.env.AI_API_KEY ? { apiKey: process.env.AI_API_KEY } : {}),
    ...(!onlineUser() && process.env.AI_BASE_URL ? { baseUrl: process.env.AI_BASE_URL } : {}),
    ...(!onlineUser() && process.env.AI_MODEL ? { model: process.env.AI_MODEL } : {}) };
}
export function publicSettings() {
  const s = readSettings(); return { baseUrl: s.baseUrl, model: s.model, hasKey: !!s.apiKey,
    keyFromEnvironment: !onlineUser() && !!process.env.AI_API_KEY };
}
export function saveSettings(input) {
  const current = readJson(settingsFile(), {});
  const baseUrl = String(input.baseUrl ?? current.baseUrl ?? 'https://api.deepseek.com').trim().replace(/\/+$/, '');
  let url; try { url = new URL(baseUrl); } catch { throw new Error('API address format incorrect'); }
  if (url.username || url.password || url.search || url.hash) throw new Error('API address cannot contain username, password, query parameters, or anchors');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    throw new Error('API address must use HTTPS, local service can use HTTP');
  if (onlineUser() && (url.protocol !== 'https:' || (url.port && url.port !== '443'))) throw new Error('Online model address must be public HTTPS on port 443');
  const model = String(input.model ?? current.model ?? '').trim();
  if (model.length > 200) throw new Error('Model name too long');
  const apiKey = input.clearKey ? '' : String(input.apiKey || current.apiKey || '').trim();
  if (apiKey.length > 4096 || /[\r\n]/.test(apiKey)) throw new Error('API Key format invalid');
  atomicJson(settingsFile(), { baseUrl, model, apiKey }); chmodSync(settingsFile(), 0o600);
  return publicSettings();
}
