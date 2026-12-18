export const $ = id => document.getElementById(id);
export const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const running = t => ['queued', 'loading', 'running', 'evaluating', 'pausing', 'stopping'].includes(t.status);
export const labels = { queued: '排队中', loading: '加载中', running: '训练中', evaluating: '评估中', pausing: '保存中', stopping: '保存中', paused: '已暂停', stopped: '已停止', completed: '已完成', failed: '发生错误' };
export const count = n => Number(n || 0).toLocaleString('zh-CN');
export const time = (ms, digits = 2) => ms == null ? '—' : `${Math.floor(ms / 60000)}:${String(Math.floor(ms % 60000 / 1000)).padStart(2, '0')}.${String(Math.floor(ms % 1000)).padStart(3, '0').slice(0, digits)}`;
export const percentage = n => n == null ? '—' : `${(n * 100).toFixed(0)}%`;
