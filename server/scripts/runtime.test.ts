import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadConfig } from '../src/config.js';
import type { Engine, SessionOptions } from '../src/engine.js';
import { ENGINES } from '../src/engines/index.js';
import { Media } from '../src/media.js';
import { Runtime } from '../src/runtime.js';
import { Store } from '../src/store.js';

/** Runtime с подставным движком: сессии запоминаются, отправленный текст складывается в sent. */
function setup(t: TestContext, extra: Partial<Engine> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'remote-runtime-'));
  const config = loadConfig(join(dir, 'config.json'));
  config.engine = 'runtime-fixture';
  config.defaultPermissionMode = 'default';
  const starts: SessionOptions[] = [];
  const sent: string[] = [];
  ENGINES['runtime-fixture'] = () => ({
    id: 'runtime-fixture', displayName: 'Fixture', agentName: 'Fixture',
    models: async () => [], permissionModes: ['default'],
    start(opts) {
      starts.push(opts);
      let close!: () => void;
      return {
        done: new Promise<void>(resolve => { close = resolve; }),
        close() { close(); },
        send(text) { sent.push(text); },
        async interrupt() {},
        async setPermissionMode() {}, async setModel() {}, async setEffort() {},
      };
    },
    ...extra,
  });
  const store = new Store(dir, { onChat() {}, onEntry() {} });
  const runtime = new Runtime(config, store, new Media(dir), () => {});
  t.after(async () => {
    runtime.shutdown();
    // Закрытая сессия ещё запишет chats.json — даём ей закончить до удаления папки.
    await new Promise(resolve => setImmediate(resolve));
    delete ENGINES['runtime-fixture'];
    rmSync(dir, { recursive: true, force: true });
  });
  return { runtime, store, starts, sent, projectId: config.projects[0].id };
}

test('a message sent while a permission request is open keeps the chat waiting (#4)', async t => {
  const { runtime, starts, sent, projectId } = setup(t);
  const { id } = runtime.createChat(projectId);
  await runtime.send(id, 'first');
  assert.equal(runtime.chat(id).status, 'working');

  const reply = starts[0].events.ask({ toolName: 'Bash', title: 'test', detail: 'ls' }, new AbortController().signal);
  assert.equal(runtime.chat(id).status, 'waiting');

  await runtime.send(id, 'second');
  assert.deepEqual(sent, ['first', 'second'], 'сообщение всё равно ушло агенту');
  assert.equal(runtime.chat(id).status, 'waiting', 'запрос не отвечен — статус не «Работает»');

  const [requestId] = runtime.pendingFor(id);
  runtime.answer(id, requestId, 'allow', false);
  assert.equal((await reply).decision, 'allow');
  assert.equal(runtime.chat(id).status, 'working', 'после ответа агент снова работает');
});

test('two simultaneous imports of one session create one chat (#6)', async t => {
  let loads = 0;
  const { runtime, store, projectId } = setup(t, {
    async loadSession() {
      loads++;
      await new Promise(resolve => setTimeout(resolve, 20));
      return { title: 'Imported', entries: [{ kind: 'user', text: 'hello' }] };
    },
  });

  const [a, b] = await Promise.all([
    runtime.importSession(projectId, 'session-1'),
    runtime.importSession(projectId, 'session-1'),
  ]);
  assert.equal(loads, 2, 'оба запроса успели начать загрузку — гонка воспроизведена');
  assert.equal(a.id, b.id, 'оба получили один чат');
  assert.equal(store.list(true).filter(c => c.sessionId === 'session-1').length, 1);
  assert.equal(store.entries(a.id).filter(e => e.kind === 'user').length, 1, 'история записана один раз');

  const again = await runtime.importSession(projectId, 'session-1');
  assert.equal(again.id, a.id);
  assert.equal(loads, 2, 'повторный импорт не грузит историю заново');
});
