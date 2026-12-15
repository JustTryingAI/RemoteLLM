import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import { createApi } from '../src/http.js';
import { Media } from '../src/media.js';
import { Runtime } from '../src/runtime.js';
import { Store } from '../src/store.js';

test('настройки подтверждений общие только для чатов выбранного проекта', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'remote-confirmations-'));
  const config = loadConfig(join(dir, 'config.json'));
  config.engine = 'claude';
  config.defaultPermissionMode = 'default';
  const listeners = { onChat() {}, onEntry() {} };
  const store = new Store(dir, listeners);
  const media = new Media(dir);
  const runtime = new Runtime(config, store, media, () => {});
  const server = createServer(createApi(config, store, runtime, media));
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const a = runtime.createChat(config.projects[0].id);
  const b = runtime.createChat(a.projectId);
  const other = store.create({ projectId: 'other', engine: 'claude', title: 'other', permissionMode: 'default' });
  const patch = (confirmations: object) => fetch('http://127.0.0.1:' + address.port + '/api/chats/' + a.id, {
    method: 'PATCH', headers: { authorization: 'Bearer ' + config.token, 'content-type': 'application/json' },
    body: JSON.stringify({ confirmations }),
  });
  assert.equal((await patch({ double: false })).status, 400);
  assert.equal((await patch({ double: 'false', scroll: false })).status, 400);
  for (const double of [false, true]) {
    for (const scroll of [false, true]) {
      const pair = { double, scroll };
      assert.equal((await patch(pair)).status, 200);
      assert.deepEqual(b.confirmations, pair);
      assert.deepEqual(new Store(dir, listeners).get(a.id)?.confirmations, pair);
      assert.deepEqual(runtime.createChat(a.projectId).confirmations, pair);
      assert.equal(other.confirmations, undefined);
    }
  }
});
