/**
 * Смоук-тест работающего сервера: создаёт чат в проекте RemoteLLM, просит Claude
 * выполнить безобидную команду, сам одобряет запрос разрешения, проверяет, что
 * второе сообщение продолжает ту же сессию, и убирает чат в архив.
 *
 *   npm start          (в одном терминале)
 *   npm run smoke      (в другом)
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { SERVER_ROOT } from '../src/config.js';

const cfg = JSON.parse(readFileSync(path.join(SERVER_ROOT, 'config.json'), 'utf8'));
const base = `http://127.0.0.1:${cfg.port}`;
const headers = { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' };

async function api(method: string, url: string, body?: unknown) {
  const res = await fetch(base + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json();
  if (!res.ok) throw new Error(`${method} ${url} → ${res.status} ${JSON.stringify(data)}`);
  return data;
}

function check(cond: unknown, what: string) {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${what}`);
  if (!cond) process.exitCode = 1;
}

const noAuth = await fetch(base + '/api/chats');
check(noAuth.status === 401, 'без токена → 401');
const badMode = await fetch(base + '/api/chats', {
  method: 'POST',
  headers,
  body: JSON.stringify({ projectId: 'remotellm', permissionMode: 'bypassPermissions' }),
});
check(badMode.status === 400, 'bypassPermissions с телефона запрещён → 400');
const badProject = await fetch(base + '/api/chats', { method: 'POST', headers, body: JSON.stringify({ projectId: '..' }) });
check(badProject.status === 404, 'неизвестный проект → 404');

const ws = new WebSocket(base.replace('http', 'ws') + '/ws');
await new Promise((r) => ws.once('open', r));

let chat: any = null;
let deltas = 0;
let permissions = 0;
let hello = false;
let decision: 'allow' | 'deny' = 'allow';
let waitingSeen = false;
const results: any[] = [];
ws.on('message', async (raw) => {
  const ev = JSON.parse(raw.toString());
  if (ev.type === 'hello') hello = true;
  if (!chat || ev.chatId !== chat.id) return;
  if (ev.type === 'delta') deltas++;
  if (ev.type === 'entry') {
    const e = ev.entry;
    const short = e.text ?? e.summary ?? e.preview ?? e.title ?? e.outcome ?? '';
    console.log(`  #${e.seq} ${e.kind}${e.name ? ` [${e.name}]` : ''}: ${String(short).replace(/\s+/g, ' ').slice(0, 120)}`);
    if (e.kind === 'permission') {
      permissions++;
      const current = await api('GET', `/api/chats/${chat.id}`);
      if (current.status === 'waiting' && current.pendingPermissions.includes(e.requestId)) waitingSeen = true;
      console.log(`  → отвечаю: ${decision}`);
      await api('POST', `/api/chats/${chat.id}/permissions/${e.requestId}`, { decision });
    }
    if (e.kind === 'result') results.push(e);
  }
});

ws.send(JSON.stringify({ type: 'auth', token: cfg.token }));
chat = await api('POST', '/api/chats', { projectId: 'remotellm', permissionMode: 'default', title: 'smoke-test' });
console.log(`чат ${chat.id}, сессия ${chat.sessionId}`);

async function turn(text: string, n: number) {
  await api('POST', `/api/chats/${chat.id}/messages`, { text });
  const deadline = Date.now() + 240_000;
  while (results.length < n) {
    if (Date.now() > deadline) throw new Error('нет результата за 4 минуты');
    await new Promise((r) => setTimeout(r, 300));
  }
  return results[n - 1];
}

const r1 = await turn('Выполни в терминале команду `echo remote-ok` и ответь одним словом: готово.', 1);
check(hello, 'WebSocket: авторизация прошла');
check(r1.ok, `ход 1 завершился успешно (${(r1.durationMs / 1000).toFixed(1)} с)`);
check(deltas > 0, `ответ шёл потоком (${deltas} кусочков)`);

const entries1: any[] = await api('GET', `/api/chats/${chat.id}/entries`);
const toolResult = entries1.find((e) => e.kind === 'tool_result');
check(toolResult?.preview?.includes('remote-ok'), 'команда выполнилась, вывод виден в истории');
console.log(`  запросов разрешения: ${permissions} (одобрены автоматически)`);

const r2 = await turn('Какую строку выводила команда, которую ты только что выполнил? Ответь только этой строкой.', 2);
const entries2: any[] = await api('GET', `/api/chats/${chat.id}/entries?after=${entries1.at(-1).seq}`);
const answer = entries2.filter((e) => e.kind === 'assistant').map((e) => e.text).join(' ');
check(r2.ok && answer.includes('remote-ok'), `второй ход помнит контекст: «${answer.trim().slice(0, 60)}»`);

const info = await api('GET', `/api/chats/${chat.id}`);
console.log(`  модель: ${info.model}, доступ: ${info.apiKeySource}, оценка стоимости: $${info.costUsd?.toFixed(4)}`);
check(info.status === 'idle' && info.unread === true, 'статус чата: idle, есть непрочитанное');

const list: any[] = await api('GET', '/api/chats');
check(list.some((c) => c.id === chat.id), 'чат есть в списке');
await api('PATCH', `/api/chats/${chat.id}`, { archived: true });
const after: any[] = await api('GET', '/api/chats');
check(!after.some((c) => c.id === chat.id), 'после архивации чат пропал из основного списка');

// --- Запрос разрешения: сначала отказ, потом одобрение ---
const permFile = path.join(SERVER_ROOT, '..', 'perm-test.txt');
rmSync(permFile, { force: true });
chat = await api('POST', '/api/chats', { projectId: 'remotellm', permissionMode: 'default', title: 'smoke-perm' });
console.log(`\nчат ${chat.id} (проверка разрешений)`);
results.length = 0;
permissions = 0;
decision = 'deny';
await turn(
  'Создай в текущей папке файл perm-test.txt с текстом 1 инструментом Write. Больше ничего не делай; если не вышло — просто скажи об этом.',
  1,
);
check(permissions >= 1, 'Write в режиме default спросил разрешение');
check(waitingSeen, 'пока ждал ответа, статус чата был waiting');
check(!existsSync(permFile), 'после отказа файл не создан');

decision = 'allow';
const permsBefore = permissions;
await turn('Теперь разрешаю. Попробуй ещё раз.', 2);
check(permissions > permsBefore, 'повторная попытка снова спросила разрешение');
check(existsSync(permFile), 'после одобрения файл создан');
rmSync(permFile, { force: true });
await api('PATCH', `/api/chats/${chat.id}`, { archived: true });

ws.close();
console.log(process.exitCode ? '\nЕсть ошибки' : '\nВсё прошло');
