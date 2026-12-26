import { createServer } from 'node:http';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { CONFIG_FILE, loadConfig } from './config.js';
import { Devices, type Identity } from './devices.js';
import { chatView, createApi } from './http.js';
import { Media } from './media.js';
import { refreshProjects } from './projects.js';
import { isRestartResult, Restarter } from './restart.js';
import { Runtime, type ServerEvent } from './runtime.js';
import { Store, type Chat, type StoredEntry } from './store.js';

const AUTH_TIMEOUT_MS = 5_000;
const PING_MS = 30_000;

const cfg = loadConfig();

/** Клиенты WebSocket, прошедшие проверку токена, и чей это ключ. */
const clients = new Map<WebSocket, Identity>();

function broadcast(event: unknown): void {
  const data = JSON.stringify(event);
  for (const ws of clients.keys()) if (ws.readyState === WebSocket.OPEN) ws.send(data);
}

const devices = new Devices(cfg.dataDir, () => cfg.token, ({ revoked, paired }) => {
  // Отключённое устройство теряет доступ сразу: закрываем все его вкладки (4003 — экран входа).
  if (revoked) {
    for (const [ws, who] of clients) {
      if (who.kind !== 'device' || who.id !== revoked) continue;
      clients.delete(ws);
      ws.close(4003, 'revoked');
    }
  }
  broadcast({ type: 'devices', paired });
});

let runtime: Runtime;
const store = new Store(cfg.dataDir, {
  onChat: (chat: Chat) => runtime && broadcast({ type: 'chat', chat: chatView(chat, runtime) }),
  onEntry: (chatId: string, entry: StoredEntry) => broadcast({ type: 'entry', chatId, entry }),
});
const media = new Media(path.join(cfg.dataDir, 'media'));
runtime = new Runtime(cfg, store, media, (ev: ServerEvent) => broadcast(ev));
refreshProjects(cfg, true); // после Runtime: он подключает движки, а они знают, где уже работали
store.recoverAfterRestart();
const restarter = new Restarter(store, undefined, undefined, (id) => runtime.backgroundOf(id) + runtime.mailWaiting(id));
// Метка «запущен супервизором» нужна только этому процессу, не агентам и их программам.
delete process.env.REMOTELLM_SUPERVISOR;

const server = createServer(createApi(cfg, store, runtime, media, devices, restarter));

// WebSocket: живые события по всем чатам. Первое сообщение — {"type":"auth","token":"..."}.
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
server.on('upgrade', (req, socket, head) => {
  if (new URL(req.url ?? '/', 'http://localhost').pathname !== '/ws') {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
});

wss.on('connection', (ws: WebSocket) => {
  let alive = true;
  const authTimer = setTimeout(() => ws.close(4001, 'auth timeout'), AUTH_TIMEOUT_MS);

  ws.on('pong', () => (alive = true));
  const ping = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    ws.ping();
  }, PING_MS);

  ws.on('message', (raw) => {
    let msg: { type?: string; token?: string };
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return ws.close(4000, 'bad json');
    }
    if (!clients.has(ws)) {
      const who = msg.type === 'auth' ? devices.authenticate(msg.token) : null;
      if (!who) return ws.close(4003, 'bad token');
      clearTimeout(authTimer);
      clients.set(ws, who);
      if (who.kind === 'device') devices.connected(who.id, 1);
      ws.send(JSON.stringify({ type: 'hello', serverTime: new Date().toISOString() }));
    }
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    clearInterval(ping);
    const who = clients.get(ws);
    clients.delete(ws);
    if (who?.kind === 'device') devices.connected(who.id, -1);
  });
  ws.on('error', () => ws.terminate());
});

server.listen(cfg.port, cfg.host, () => {
  console.log(`RemoteLLM server: http://${cfg.host}:${cfg.port}`);
  console.log(`Projects: ${cfg.projects.map((p) => p.id).join(', ') || '(none)'}`);
  console.log(`Access token: in ${CONFIG_FILE}`);
  // Супервизор (supervisor.mjs) ждёт этого, чтобы считать новую версию запущенной.
  process.send?.({ type: 'ready', host: cfg.host, port: cfg.port, dataDir: cfg.dataDir });
});

let stopping = false;
function stop(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`\n${signal}: stopping…`);
  runtime.shutdown();
  devices.flush();
  for (const ws of clients.keys()) ws.close(1001, 'server stopping');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3_000).unref();
}
process.on('SIGINT', () => stop('SIGINT'));
// Сообщения супервизора: остановиться перед заменой сборки и итог прошлого перезапуска.
process.on('message', (msg: unknown) => {
  if ((msg as { type?: unknown })?.type === 'stop') stop('restart');
  else if (isRestartResult(msg)) restarter.report(msg);
});
process.on('SIGTERM', () => stop('SIGTERM'));
