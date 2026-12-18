// Shared by the browser and HTTP exports. Timestamps are simulation time from start,
// not wall time and not the seven-second countdown inserted into a KSV file.
export const KEY_LABELS = Object.freeze({ ArrowUp: '↑ 油门', ArrowDown: '↓ 刹车',
  ArrowLeft: '← 左转', ArrowRight: '→ 右转', ShiftLeft: 'Shift 漂移', ControlLeft: 'Ctrl 氮气', Space: '空格 EX' });

// kart-12-v1 action IDs are model outputs. The native steering input is positive for left.
export const policyNames = Object.freeze(['油门', '油门 + 右', '油门 + 左', '右漂移', '左漂移', '氮气',
  '氮气 + 右', '氮气 + 左', '刹车', '刹车 + 右', '刹车 + 左', '滑行', '油门 + EX', '油门 + 右 + EX', '油门 + 左 + EX']);

export function dragPlanLabel(plan) {
  if (!plan) return '沿用原路线转向';
  if (plan.rightMs === 0) return '松开方向键 '+plan.steerMs+' 毫秒，再恢复路线转向';
  if (plan.rightMs === plan.period) return '保持右转 '+plan.steerMs+' 毫秒，再恢复路线转向';
  return '在 '+plan.steerMs+' 毫秒内，每 '+plan.period+' 毫秒向右转 '+plan.rightMs+' 毫秒';
}

export function policyReplay(replay) {
  const trace = replay?.controls;
  if (!(trace?.source === 'simulator-decisions' || (!trace?.source && replay?.signature?.action === 'kart-12-v1'))) return replay;
  const corrected = { ...replay, actions: replay.signature?.action === 'kart-ex-15-v1' ? policyNames : policyNames.slice(0, 12) };
  if (trace?.definitions) corrected.controls = { ...trace, definitions: trace.definitions.map((a, i) =>
    ({ ...a, name: policyNames[i], keySteer: a.steer ? -a.steer : 0 })) };
  return corrected;
}

export function networkProbabilities(decision, guidance) {
  const logits = decision?.logits, guide = decision?.guide;
  if (!logits?.length || !Number.isFinite(guidance) || !Number.isInteger(guide) ||
      guide < 0 || guide >= logits.length || !logits.every(Number.isFinite)) return null;
  // The stored scores already include the one-hot prior added by Policy.forward.
  const raw = logits.map((score, i) => i === guide ? score - guidance : score);
  const max = Math.max(...raw), weights = raw.map(x => Math.exp(x - max));
  const total = weights.reduce((sum, x) => sum + x, 0);
  return weights.map(w => w / total);
}

export function actionKeys(action) {
  if (!action) return [];
  const direction = action.keySteer ?? action.steer;
  return [action.forward && 'ArrowUp', action.reverse && 'ArrowDown',
    direction < 0 && 'ArrowLeft', direction > 0 && 'ArrowRight',
    action.drift && 'ShiftLeft', action.boost && 'ControlLeft', action.exceed && 'Space'].filter(Boolean);
}

export function atTime(rows, time, field = 0) {
  let low = 0,
    high = rows?.length || 0;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (rows[mid]?.[field] <= time) low = mid + 1;
    else high = mid;
  }
  return low - 1;
}

// Both runs have first-passage times on the same distance grid. Use the last
// threshold reached if one physics tick crossed several thresholds at once.
export function pairedClock(lead, other, elapsed) {
  let low = 0, high = lead.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (lead[mid] <= elapsed) low = mid + 1;
    else high = mid;
  }
  const tick = Math.max(0, low - 1);
  if (tick === lead.length - 1 || elapsed <= lead[tick]) return { tick, otherTime: other[tick] };
  const fraction = (elapsed - lead[tick]) / (lead[tick + 1] - lead[tick]);
  return { tick, otherTime: Math.round(other[tick] + fraction * (other[tick + 1] - other[tick])) };
}

export function actionSteer(definitions, id) {
  return definitions?.[id]?.steer ??
    ([1, 3, 6, 9].includes(id) ? -1 : [2, 4, 7, 10].includes(id) ? 1 : 0);
}

export function actionIndexAt(samples, timeMs) {
  const index = atTime(samples, timeMs);
  return index >= 0 && timeMs < samples[index][1] ? index : -1;
}

const keyCodes = Object.keys(KEY_LABELS);
const sampledPolicyMasks = [1,9,5,25,21,33,41,37,2,10,6,0,65,73,69];
export function keyMaskAt(run, time) {
  const trace=run?.controls;
  let mask;
  if (trace?.samples?.length) {
    const index=actionIndexAt(trace.samples,time);
    const id=index<0 ? null : trace.samples[index][2];
    if (id===null) mask=0;
    else if (trace.keyBits || run.signature?.action?.startsWith('human-keymask') || trace.source?.startsWith('video-hud')) mask=id;
    else if (trace.definitions?.[id]) {
      const keys=actionKeys(trace.definitions[id]);
      mask=keyCodes.reduce((bits,code,i)=>keys.includes(code)?bits|(1<<i):bits,0);
    }
  } else if (run?.frames?.length && /^kart-(12|ex-15)-v1$/.test(run.signature?.action)) {
    const frame=run.frames[atTime(run.frames,time)];
    mask=frame && sampledPolicyMasks[frame[5]];
  }
  if (!Number.isInteger(mask)) return null;
  const attempts=trace?.exceedAttempts;
  const recent=attempts?.[atTime(attempts,time,'timeMs')];
  return recent && time<recent.timeMs+16 ? mask|64 : mask;
}

export function adjacentFrameTime(frames, timeMs, direction) {
  const index = atTime(frames, timeMs);
  const next = direction > 0 ? index + 1 : frames?.[index]?.[0] === timeMs ? index - 1 : index;
  return frames?.[next]?.[0] ?? null;
}

export function controlDocument(replay, context = {}) {
  const trace = policyReplay(replay)?.controls;
  if (trace?.format !== 'kart-ai-controls-v1' || !trace.complete || !trace.samples.length)
    throw new Error('这份回放没有完整按键记录。请点击「模型试跑」生成新的跑图结果与操作记录。');
  const commandsByTime = new Map();
  for (const c of trace.commands) {
    if (!commandsByTime.has(c.timeMs)) commandsByTime.set(c.timeMs, []);
    const { timeMs, ...command } = c;
    commandsByTime.get(timeMs).push(command);
  }
  let end = 0;
  const operations = trace.samples.map(([startMs, endMs, actionId], index) => {
    const a = trace.definitions[actionId];
    if (!a || startMs !== end || endMs <= startMs || !Number.isFinite(endMs))
      throw new Error('按键记录的时间轴不完整，无法导出。');
    end = endMs;
    return { index, startMs, endMs, durationMs: endMs - startMs, actionId,
      action: a.name, keys: actionKeys(a), forward: a.forward, reverse: a.reverse,
      steer: a.steer, drift: a.drift, boostRequested: a.boost,
      commands: commandsByTime.get(startMs) || [] };
  });
  if (end !== replay.result.timeMs) throw new Error('按键记录与回放时长不一致，无法导出。');
  return { format: 'kart-ai-actions-v1', source: trace.source, ...context,
    signature: replay.signature, run: replay.run || null, result: replay.result,
    durationMs: end, startOffset: trace.startOffset, keyMapping: KEY_LABELS,
    note: 'AI 实际模拟决策。按键为默认键位的逻辑映射；氮气表示尝试使用，不保证成功。区间为 [startMs, endMs)，零点为起跑，不含 KSV 的 7000ms 倒计时。steer 和 commands.direction 使用物理输入符号（+1 向左，−1 向右）。',
    operations };
}

export function controlsCsv(document) {
  const columns = ['index', 'startMs', 'endMs', 'durationMs', 'actionId', 'action', 'keys',
    'forward', 'reverse', 'steer', 'drift', 'boostRequested', 'commands'];
  const quote = value => `"${String(value).replaceAll('"', '""')}"`;
  return '\uFEFF' + columns.join(',') + '\r\n' + document.operations.map(row =>
    columns.map(key => quote(key === 'keys' ? row.keys.join('+') : key === 'commands' ? JSON.stringify(row.commands) : row[key])).join(',')
  ).join('\r\n') + '\r\n';
}

// An archived run's timestamp and checkpoint belong to that run alone.
export function archivedTaskLink(state, url) {
  const track = state.resources.tracks.find(t => t.id === state.archivedTrackId);
  if (!track) return null;
  const task = state.tasks.filter(t => t.config.trackId === track.id)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (task) {
    url.searchParams.set('task', task.id);
    if (task.hasReplay) url.searchParams.set('at', '0');
    else url.searchParams.delete('at');
    url.searchParams.delete('kind');
  }
  const message = task ? '旧实验已归档，已打开「' + task.name + '」。' : '旧实验已归档，' + track.name + '暂无新实验。';
  return { track, task, message };
}

// Both task views accept the same checkpoint and millisecond position for a saved replay.
export function taskReplayQuery(taskId, kind, timeMs, view, source) {
  if (!taskId) return '';
  const query = new URLSearchParams({ task: taskId });
  if (Number.isFinite(timeMs)) {
    query.set('at', String(Math.floor(timeMs)));
    if (kind === 'best') query.set('kind', kind);
  }
  if (source) query.set('source', '1');
  if (view === 'map') query.set('view', view);
  return '?' + query;
}

// Nearest point on the surveyed XZ polyline. A clipped end does not measure lateral error.
export function closestSurveyPosition(points, x, z) {
  let best;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i], dx = b[1] - a[1], dz = b[2] - a[2];
    const length2 = dx * dx + dz * dz;
    if (!length2) continue;
    const projection = ((x - a[1]) * dx + (z - a[2]) * dz) / length2;
    const u = Math.max(0, Math.min(1, projection));
    const px = a[1] + u * dx, pz = a[2] + u * dz;
    const distance = Math.hypot(px - x, pz - z);
    if (!best || distance < best.distance) best = {
      x: px, z: pz, distance, side: Math.sign((z - pz) * dx - (x - px) * dz),
      outside: i === 1 && projection < 0 || i === points.length - 1 && projection > 1,
    };
  }
  return best;
}

// Compare displacement vectors over the same interval in the reference travel frame (right is positive).
export function surveyMotion(sourceA, sourceB, drivenA, drivenB) {
  const dt = (sourceB[0] - sourceA[0]) / 1000;
  if (dt <= 0 || drivenA[0] !== sourceA[0] || drivenB[0] !== sourceB[0]) return null;
  const sx = sourceB[1] - sourceA[1], sz = sourceB[2] - sourceA[2];
  const dx = drivenB[1] - drivenA[1], dz = drivenB[2] - drivenA[2];
  const length = Math.hypot(sx, sz);
  if (length < 0.001 || Math.hypot(dx, dz) < 0.001) return null;
  const cross = sx * dz - sz * dx;
  return { angleDeg: Math.atan2(cross, sx * dx + sz * dz) * 180 / Math.PI, lateralMps: cross / length / dt };
}

export function median(values) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const mid = values.length / 2;
  return (values[Math.floor(mid)] + values[Math.ceil(mid) - 1]) / 2;
}

export function summarizeLink(rows, key) {
  const clean = rows.filter(r => r[key].exit && r[key].collisions === 0);
  const doubles = clean.filter(r => r[key].double);
  return {
    clean: clean.length,
    doubles: doubles.length,
    links: doubles.filter(r => r[key].link).length,
    interval: median(doubles.map(r => r[key].boosts[1] - r[key].boosts[0])),
    saved: median(clean.filter(r => r.single.exit && r.single.collisions === 0).map(r => r.single.ms - r[key].ms)),
  };
}
