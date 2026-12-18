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
  if (!/^[a-z0-9-]{1,80}$/.test(id)) throw new Error('无效任务编号');
  return path.join(dataDirectory(), 'tasks', id);
}
// Only expose the training method and numeric evidence, never uploaded file paths.
export function importedTraining(checkpoint) {
  const { imitation, refinement, recoveryTraining, trackTransfer, trackAdaptation, distillation, distillationSelection } = checkpoint;
  const ex = checkpoint.progress?.exceedImitation;
  if (checkpoint.config?.exceedFadeSteps && Number.isSafeInteger(ex?.releaseLabels) && ex.releaseLabels > 0 &&
      Number.isSafeInteger(ex.batches) && ex.batches > 0)
    return 'EX 动作先模仿 ' + ex.releaseLabels + ' 个示范释放样本，再逐步撤除位置提示训练 PPO';
  const teachers = new Map([['route', '路线规则'], ['cornering', '漂移与氮气'], ['grip', '抓地过弯'], ['clearance', '墙距与弯前制动']]);
  const trackName = id => typeof id === 'string' && /^[a-z]+_R\d{2}$/.test(id)
    ? ({ village_R01: '城镇高速', forest_R02: '森林发夹' })[id] ?? id : '原赛道';
  if (Array.isArray(distillationSelection?.stages)) {
    const { stages, fraction } = distillationSelection;
    if (stages.length === 2 && stages.every(Number.isSafeInteger) && Number.isFinite(fraction) && fraction >= 0 && fraction <= 1)
      return '双赛道学生学习两位专用模型的动作概率 · 第 ' + stages[0] + ' 阶段权重 ' + Math.round((1 - fraction) * 100) + '%，第 ' + stages[1] + ' 阶段权重 ' + Math.round(fraction * 100) + '%';
    if (stages.length === 1 && Number.isSafeInteger(stages[0]))
      return stages[0] === 0 ? '双赛道模型 · 蒸馏前的权重' : '双赛道蒸馏模型 · 第 ' + stages[0] + ' 阶段';
  }
  if (Array.isArray(distillation?.provenance))
    return '继承前一版学生权重，再学习各赛道专用模型的动作概率';
  if (trackAdaptation?.sourceSignature && trackAdaptation?.targetSignature)
    return '继承' + trackName(trackAdaptation.sourceSignature.trackId) + '权重，在' +
      trackName(trackAdaptation.targetSignature.trackId) + '学习' + (teachers.get(trackAdaptation.teacher) ?? '示范') + '动作，同时保留原赛道跑法';
  if (trackTransfer?.sourceSignature && trackTransfer.targetTrainingSteps === 0)
    return '原样迁入' + trackName(trackTransfer.sourceSignature.trackId) + '的模型权重';
  if (!Number.isSafeInteger(imitation?.trainingLabels) || imitation.trainingLabels <= 0) return '';
  const teacher = teachers.get(imitation.teacher ?? 'route') ?? '驾驶';
  if (recoveryTraining?.sourceHash) return '继承' + teacher + '模仿模型，用转向受扰后的纠正动作继续训练';
  if (refinement?.sourceHash) return '继承' + teacher + '模仿模型，再调整刹车和转向的输出偏置';
  return teacher + '示范控制器标注动作，累计 ' + imitation.trainingLabels.toLocaleString('zh-CN') + ' 个训练标签';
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
        } catch (e) { console.warn(`无法读取任务 ${id} 的模型来源: ${e.message}`); }
        if (training) {
          task.initialPolicy = 'imported'; task.importedTraining = training;
          atomicJson(file, task);
        }
      }
      if (['running', 'loading', 'queued', 'pausing', 'stopping', 'evaluating'].includes(task.status)) {
        task.status = 'paused'; task.message = '服务重启，已保留最近检查点，可继续训练';
        const checkpoint = readJson(path.join(taskDir(id), 'latest.json'), null);
        if (checkpoint?.progress) Object.assign(task, checkpoint.progress);
        atomicJson(file, task);
      }
      restoreReferenceHistory(task, task.config, taskDir(id));
      tasks.set(id, task);
    } catch (e) { console.error(`跳过无法读取的任务 ${id}: ${e.message}`); }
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
  let url; try { url = new URL(baseUrl); } catch { throw new Error('API 地址格式不正确'); }
  if (url.username || url.password || url.search || url.hash) throw new Error('API 地址不能包含用户名、密码、查询参数或锚点');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    throw new Error('API 地址必须使用 HTTPS，本机服务可使用 HTTP');
  if (onlineUser() && (url.protocol !== 'https:' || (url.port && url.port !== '443'))) throw new Error('线上模型地址必须是公网 HTTPS 的 443 端口');
  const model = String(input.model ?? current.model ?? '').trim();
  if (model.length > 200) throw new Error('模型名称过长');
  const apiKey = input.clearKey ? '' : String(input.apiKey || current.apiKey || '').trim();
  if (apiKey.length > 4096 || /[\r\n]/.test(apiKey)) throw new Error('API Key 格式无效');
  atomicJson(settingsFile(), { baseUrl, model, apiKey }); chmodSync(settingsFile(), 0o600);
  return publicSettings();
}
