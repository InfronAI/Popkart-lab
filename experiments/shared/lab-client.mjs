import { setTimeout as delay } from 'node:timers/promises';

const base = new URL(`http://127.0.0.1:${process.env.PORT || 8790}/api/`);

export async function request(route, payload) {
  const response = await fetch(new URL(route, base), {
    method: payload === undefined ? 'GET' : 'POST',
    headers: payload === undefined ? {} : { 'Content-Type': 'application/json', 'X-Kart-AI': '1' },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw Error(`${route} (HTTP ${response.status}): ${await response.text()}`);
  return response;
}

export async function waitForTask(id, finished) {
  let lastMessage;
  for (;;) {
    const task = await (await request(`tasks/${id}`)).json();
    const message = `${task.name} · ${task.status} · ${task.steps}/${task.config.totalSteps}`;
    if (message !== lastMessage) console.log(message);
    lastMessage = message;
    if (finished(task)) return task;
    if (['failed', 'stopped', 'paused', 'completed'].includes(task.status)) throw Error(`${message} · ${task.message}`);
    await delay(1000);
  }
}
