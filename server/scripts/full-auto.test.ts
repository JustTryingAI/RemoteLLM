import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import type { SessionOptions } from '../src/engine.js';
import { ENGINES } from '../src/engines/index.js';
import { createApi } from '../src/http.js';
import { Media } from '../src/media.js';
import { Runtime } from '../src/runtime.js';
import { Store } from '../src/store.js';

test('full auto requires confirmation, stays in one chat and stops at the sandbox boundary', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'remote-auto-'));
  const config = loadConfig(join(dir, 'config.json'));
  config.engine = 'fixture';
  config.defaultPermissionMode = 'default';
  const starts: SessionOptions[] = [];
  let stopped = 0;
  ENGINES.fixture = () => ({
    id: 'fixture', displayName: 'Fixture', agentName: 'Fixture', canFullAuto: true, settingsBetweenTurns: true,
    models: async () => [], permissionModes: ['default'],
    modeDescriptions: [{ id: 'default', title: { en: 'Read with approval', ru: 'Чтение с запросами' }, hint: '' }],
    start(opts) {
      starts.push(opts);
      let close!: () => void;
      return {
        done: new Promise<void>(resolve => { close = resolve; }),
        close() { close(); }, send() {},
        async interrupt() {
          stopped++;
          opts.events.turnEnd({ ok: false, subtype: 'interrupted', costUsd: 0, durationMs: 1, numTurns: 1 });
        },
        async setPermissionMode() {}, async setModel() {}, async setEffort() {},
      };
    },
  });
  const listeners = { onChat() {}, onEntry() {} };
  const store = new Store(dir, listeners);
  const media = new Media(dir);
  const runtime = new Runtime(config, store, media, () => {});
  const server = createServer(createApi(config, store, runtime, media));
  t.after(() => {
    runtime.shutdown();
    server.close();
    delete ENGINES.fixture;
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const { id, projectId } = runtime.createChat(config.projects[0].id);
  const url = 'http://127.0.0.1:' + address.port + '/api/chats/' + id + '/full-auto';
  const enable = (overrides = {}) => fetch(url, {
    method: 'POST', headers: { authorization: 'Bearer ' + config.token, 'content-type': 'application/json' },
    body: JSON.stringify({ projectId, engineId: 'fixture', confirmed: true, ...overrides }),
  });
  assert.equal((await enable({ confirmed: false })).status, 400);
  assert.equal((await enable({ projectId: 'other' })).status, 409);
  assert.equal((await enable({ engineId: 'other' })).status, 409);
  assert.ok(!runtime.chat(id).fullAuto);
  await runtime.send(id, 'first');
  assert.equal((await enable()).status, 200);
  assert.ok(!runtime.chat(id).fullAuto);
  assert.equal(runtime.chat(id).nextSettings?.mode?.fullAuto, true);
  await runtime.setEffort(id, 'medium');
  await runtime.setEffort(id, 'high');
  assert.equal(runtime.chat(id).effort, undefined);
  assert.equal(runtime.chat(id).nextSettings?.effort, 'high');
  await runtime.interrupt(id);
  assert.equal(runtime.chat(id).effort, 'high');
  assert.ok(!runtime.chat(id).nextSettings);
  const notices = store.entries(id).flatMap(e => e.kind === 'system' ? [e.text] : []);
  assert.ok(notices.some(s => s.startsWith('Queued:')));
  assert.ok(notices.some(s => s.startsWith('Applied for the next turn:')));
  const ruNotices = store.entries(id).flatMap(e => e.kind === 'system' && e.l10n?.ru ? [e.l10n.ru.text] : []);
  assert.ok(ruNotices.some(s => s.startsWith('В очереди:')));
  assert.ok(ruNotices.some(s => s.startsWith('Применено для следующего хода:')));
  assert.equal((await enable()).status, 200);
  assert.equal(new Store(dir, listeners).get(id)?.fullAuto, true);
  assert.ok(!runtime.createChat(projectId).fullAuto);
  await runtime.send(id, 'second');
  assert.equal(starts[1].fullAuto, true);
  assert.equal(starts[1].fullAccess, false);
  const reply = await starts[1].events.ask({ toolName: 'Shell', title: 'test', detail: 'test' }, new AbortController().signal);
  assert.equal(reply.decision, 'deny');
  assert.deepEqual(runtime.pendingFor(id), []);
  await runtime.setPermissionMode(id, 'default');
  assert.equal(runtime.chat(id).fullAuto, true);
  assert.equal(runtime.chat(id).nextSettings?.mode?.fullAuto, false);
  // Название режима берём у движка, как в меню, а не у Claude.
  assert.ok(store.entries(id).some(e => e.kind === 'system' && e.text === 'Queued: mode "Read with approval"'
    && e.l10n?.ru?.text === 'В очереди: режим «Чтение с запросами»'));
  await runtime.interrupt(id);
  assert.equal(stopped, 2);
  await runtime.setPermissionMode(id, 'default');
  await runtime.send(id, 'third');
  assert.equal(starts[2].fullAuto, false);
  await runtime.interrupt(id);
  const full = (scope?: string) => fetch(url.replace('full-auto', 'full-access'), {
    method: 'POST', headers: { authorization: 'Bearer ' + config.token, 'content-type': 'application/json' },
    body: JSON.stringify({ projectId, engineId: 'fixture', confirmed: true, scope }),
  });
  assert.equal((await full('full-access')).status, 409);
  Object.assign(runtime.engine('fixture'), { canFullAccess: true });
  assert.equal((await full()).status, 400);
  assert.equal((await full('full-access')).status, 200);
  assert.equal(new Store(dir, listeners).get(id)?.fullAccess, true);
  assert.ok(!runtime.createChat(projectId).fullAccess);
  await runtime.send(id, 'mock full');
  assert.equal(starts[3].fullAccess, true);
  await runtime.setPermissionMode(id, 'default');
  assert.equal((await full('full-access')).status, 200);
  assert.equal(runtime.chat(id).nextSettings, undefined);
  await runtime.interrupt(id);
  assert.equal((await enable()).status, 200);
  assert.equal(runtime.chat(id).fullAccess, false);
  await runtime.setPermissionMode(id, 'default');
  Object.assign(runtime.engine('fixture'), { canFullAuto: false });
  assert.equal((await enable()).status, 409);
});
