import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import { createApi } from '../src/http.js';
import { Media } from '../src/media.js';
import { Runtime } from '../src/runtime.js';
import { Store } from '../src/store.js';

test('global image preference persists independently of chat', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'remote-tools-'));
  const config = loadConfig(join(dir, 'config.json'));
  config.engine = 'claude';
  config.defaultPermissionMode = 'default';
  const listeners = { onChat() {}, onEntry() {} };
  const store = new Store(dir, listeners);
  const media = new Media(dir);
  const sent: unknown[] = [];
  const runtime = new Runtime(config, store, media, e => sent.push(e));
  const server = createServer(createApi(config, store, runtime, media));
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port + '/api/settings/tools';
  const headers = { authorization: 'Bearer ' + config.token, 'content-type': 'application/json' };
  const change = (codexImagePreviews: unknown) =>
    fetch(url, { method: 'PATCH', headers, body: JSON.stringify({ codexImagePreviews }) });
  assert.equal((await fetch(url)).status, 401);
  assert.deepEqual(await (await fetch(url, { headers })).json(), { codexImagePreviews: true, codexImageScope: 'current', agentMail: false });
  assert.equal((await change('true')).status, 400);
  assert.equal((await change(false)).status, 200);
  assert.deepEqual(new Store(dir, listeners).toolSettings(), { codexImagePreviews: false, codexImageScope: 'current', agentMail: false });
  assert.deepEqual(sent, [{ type: 'toolSettings', codexImagePreviews: false, codexImageScope: 'current', agentMail: false }]);
  assert.equal((await change(true)).status, 200);
  assert.deepEqual(new Store(dir, listeners).toolSettings(), { codexImagePreviews: true, codexImageScope: 'current', agentMail: false });
  const scope = (codexImageScope: unknown, auth = headers) =>
    fetch(url, { method: 'PATCH', headers: auth, body: JSON.stringify({ codexImageScope }) });
  assert.equal((await scope('all', { ...headers, authorization: '' })).status, 401);
  assert.equal((await scope('invalid')).status, 400);
  for (const value of ['projects', 'all', 'current']) {
    assert.equal((await scope(value)).status, 200);
    assert.deepEqual(sent.at(-1), { type: 'toolSettings', codexImagePreviews: true, codexImageScope: value, agentMail: false });
    await change(false);
    assert.deepEqual(new Store(dir, listeners).toolSettings(), { codexImagePreviews: false, codexImageScope: value, agentMail: false });
    await change(true);
  }
});

test('broken tool settings file falls back to defaults', t => {
  const dir = mkdtempSync(join(tmpdir(), 'remote-tools-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'tool-settings.json'), '{"codexImagePreviews": fal', 'utf8');
  const store = new Store(dir, { onChat() {}, onEntry() {} });
  assert.deepEqual(store.toolSettings(), { codexImagePreviews: true, codexImageScope: 'current', agentMail: false });
  store.setToolPreviews(false, 'projects');
  assert.deepEqual(new Store(dir, { onChat() {}, onEntry() {} }).toolSettings(), { codexImagePreviews: false, codexImageScope: 'projects', agentMail: false });
});
