export const $ = id => document.getElementById(id);
export const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const running = t => ['queued', 'loading', 'running', 'evaluating', 'pausing', 'stopping'].includes(t.status);
export const labels = { queued: 'Queuing', loading: 'Loading', running: 'Training', evaluating: 'Evaluating', pausing: 'Saving', stopping: 'Saving', paused: 'Paused', stopped: 'Stopped', completed: 'Completed', failed: 'Error occurred' };
export const count = n => Number(n || 0).toLocaleString('en-US');
export const time = (ms, digits = 2) => ms == null ? '—' : `${Math.floor(ms / 60000)}:${String(Math.floor(ms % 60000 / 1000)).padStart(2, '0')}.${String(Math.floor(ms % 1000)).padStart(3, '0').slice(0, digits)}`;
export const percentage = n => n == null ? '—' : `${(n * 100).toFixed(0)}%`;
