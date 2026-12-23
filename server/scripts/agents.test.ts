import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadConfig } from '../src/config.js';
import type { Engine } from '../src/engine.js';
import { ENGINES } from '../src/engines/index.js';
import { createApi } from '../src/http.js';
import { Media } from '../src/media.js';
import { Runtime } from '../src/runtime.js';
import { Store } from '../src/store.js';

/** Сервер с двумя подставными агентами. Настоящие Codex и Claude не запускаются. */
async function setup(t: TestContext, second: Partial<Engine> = {}, defaultMode: 'default' | 'plan' = 'plan') {
  const dir = mkdtempSync(join(tmpdir(), 'remote-agents-'));
  const config = loadConfig(join(dir, 'config.json'));
  const original = { ...ENGINES };
  for (const id of Object.keys(ENGINES)) delete ENGINES[id];
  const started: string[] = [];
  const fake = (id: string, extra: Partial<Engine> = {}) => (): Engine => ({
    id, displayName: id + ' product', agentName: id, permissionModes: ['plan', 'default'],
    models: async () => [{ value: id, displayName: id, description: '', effortLevels: [] }],
    listSessions: async () => [{ sessionId: id + '-session', title: id, lastModified: 1 }],
    loadSession: async () => ({ title: id, entries: [] }),
    start() {
      started.push(id);
      let close!: () => void;
      return {
        done: new Promise<void>(resolve => { close = resolve; }),
        close() { close(); }, send() {}, async interrupt() {},
        async setPermissionMode() {}, async setModel() {}, async setEffort() {},
      };
    },
    ...extra,
  });
  ENGINES.second = fake('second', second);
  ENGINES.first = fake('first', { ready: async () => { throw new Error('the default agent is not probed'); } });
  config.engine = 'first';
  config.defaultPermissionMode = defaultMode;
  const store = new Store(dir, { onChat() {}, onEntry() {} });
  const media = new Media(dir);
  const runtime = new Runtime(config, store, media, () => {});
  const server = createServer(createApi(config, store, runtime, media));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  t.after(async () => {
    server.close();
    runtime.shutdown();
    await new Promise(resolve => setImmediate(resolve));
    for (const id of Object.keys(ENGINES)) delete ENGINES[id];
    Object.assign(ENGINES, original);
    rmSync(dir, { recursive: true, force: true });
  });
  const api = async (path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
      method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
      headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
    });
    return { status: res.status, json: await res.json() as any };
  };
  return { api, started, projectId: config.projects[0].id, runtime };
}

test('agents: the config engine comes first, others only when signed in', async t => {
  let probes = 0;
  const { api } = await setup(t, { ready: async () => { probes++; return true; } });
  const { json } = await api('agents');
  assert.deepEqual(json.map((a: any) => [a.id, a.defaultMode]), [['first', 'plan'], ['second', 'default']],
    'режим из config.json выбран для своего агента, другой начинает с запросов');
  await api('agents');
  assert.equal(probes, 1, 'ответ запомнен: процесс агента не запускается на каждое подключение');
});

for (const [name, ready] of [
  ['is not signed in', async () => false],
  ['is not installed', async () => { throw new Error('ENOENT'); }],
] as const) {
  test(`agents: an agent that ${name} is not offered`, async t => {
    const { api } = await setup(t, { ready });
    assert.deepEqual((await api('agents')).json.map((a: any) => a.id), ['first']);
  });
}

test('each new chat keeps the agent it was created with', async t => {
  const { api, started, projectId } = await setup(t);
  const plain = await api('chats', { projectId });
  const picked = await api('chats', { projectId, engineId: 'second' });
  assert.deepEqual([plain.json.agent.id, plain.json.permissionMode], ['first', 'plan']);
  assert.deepEqual([picked.json.agent.id, picked.json.permissionMode], ['second', 'default']);
  for (const { json } of [picked, plain]) await api(`chats/${json.id}/messages`, { text: 'hi' });
  assert.deepEqual(started, ['second', 'first'], 'оба агента работают на одном сервере');
  assert.equal((await api('agent')).json.id, 'first', 'агент по умолчанию не изменился');
});

test('models, sessions and import follow the requested agent', async t => {
  const { api, projectId } = await setup(t);
  assert.equal((await api('models')).json[0].value, 'first');
  assert.equal((await api('models?engineId=second')).json[0].value, 'second');
  assert.equal((await api(`projects/${projectId}/sessions`)).json[0].sessionId, 'first-session');
  assert.equal((await api(`projects/${projectId}/sessions?engineId=second`)).json[0].sessionId, 'second-session');
  const chat = await api(`projects/${projectId}/import`, { sessionId: 'second-session', engineId: 'second' });
  assert.deepEqual([chat.status, chat.json.agent.id, chat.json.permissionMode], [201, 'second', 'default']);
  assert.equal((await api('models?chatId=' + chat.json.id + '&engineId=first')).json[0].value, 'second', 'у чата свой агент');
});

test('an unknown agent is a bad request and creates nothing', async t => {
  const { api, projectId } = await setup(t);
  for (const engineId of ['nope', 'constructor', '__proto__']) {
    assert.equal((await api('chats', { projectId, engineId })).status, 400, engineId);
    assert.equal((await api('models?engineId=' + engineId)).status, 400, engineId);
  }
  assert.deepEqual((await api('chats')).json, []);
});
