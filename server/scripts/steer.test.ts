import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import type { SessionEvents } from '../src/engine.js';
import { ENGINES } from '../src/engines/index.js';
import { createApi } from '../src/http.js';
import { Media } from '../src/media.js';
import { Runtime } from '../src/runtime.js';
import { Store } from '../src/store.js';

test('project mode survives reload, steer is scoped to one turn and never answers permissions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'remote-steer-'));
  const config = loadConfig(join(dir, 'config.json'));
  config.engine = 'fixture';
  config.defaultPermissionMode = 'default';
  const sent: string[] = [];
  let events!: SessionEvents;
  let target = 'first';
  ENGINES.fixture = () => ({
    id: 'fixture', displayName: 'Fixture', agentName: 'Fixture', canSteer: true,
    models: async () => [], permissionModes: ['default'],
    start(opts) {
      events = opts.events;
      return {
        get steerTarget() { return target; },
        send(text) { sent.push('queue:' + text); },
        async steer(key, text) {
          if (text === 'rejected') return false;
          sent.push(key + ':' + text);
          return true;
        },
        done: new Promise<void>(() => {}), close() {},
        async interrupt() {}, async setPermissionMode() {}, async setModel() {}, async setEffort() {},
      };
    },
  });
  const listeners = { onChat() {}, onEntry() {} };
  const store = new Store(dir, listeners);
  const media = new Media(dir);
  const runtime = new Runtime(config, store, media, () => {});
  const server = createServer(createApi(config, store, runtime, media));
  t.after(() => {
    server.close();
    delete ENGINES.fixture;
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const a = runtime.createChat(config.projects[0].id);
  const b = runtime.createChat(config.projects[0].id);
  const other = store.create({ projectId: 'other', engine: 'fixture', title: 'other', permissionMode: 'default' });
  const url = 'http://127.0.0.1:' + address.port + '/api/chats/' + a.id;
  const headers = { authorization: 'Bearer ' + config.token, 'content-type': 'application/json' };
  const patch = (messageMode: string) => fetch(url, { method: 'PATCH', headers, body: JSON.stringify({ messageMode }) });
  const send = (text: string, steerTarget?: string) => fetch(url + '/messages', {
    method: 'POST', headers, body: JSON.stringify({ text, steerTarget }),
  });
  assert.equal((await patch('invalid')).status, 400);
  assert.equal((await patch('steer')).status, 200);
  const restored = new Store(dir, listeners);
  assert.equal(restored.get(a.id)?.messageMode, 'steer');
  assert.equal(restored.get(b.id)?.messageMode, 'steer');
  assert.equal(restored.get(other.id)?.messageMode, 'queue');
  const created = runtime.createChat(a.projectId);
  assert.equal(created.messageMode, 'steer');
  assert.equal((await send('start')).status, 202);
  void events.ask({ title: 'test', toolName: 'Shell', detail: 'test' }, new AbortController().signal);
  const pending = runtime.pendingFor(a.id);
  assert.equal(pending.length, 1);
  assert.equal((await send('later')).status, 202);
  assert.equal((await send('now', 'first')).status, 202);
  assert.equal((await send('rejected', 'first')).status, 409);
  target = 'second';
  assert.equal((await send('late', 'first')).status, 409);
  assert.deepEqual(sent, ['queue:start', 'queue:later', 'first:now']);
  assert.deepEqual(runtime.pendingFor(a.id), pending);
  assert.equal(runtime.chat(a.id).status, 'waiting');
  assert.deepEqual(store.entries(a.id).flatMap(e => e.kind === 'user' ? [e.delivery] : []), [undefined, 'queue', 'steer']);
  const start = a.lastSeq;
  events.delta('one');
  assert.equal((await send('during', 'second')).status, 202);
  events.delta(' two');
  events.entry({ kind: 'assistant', text: 'one two' });
  const next = a.lastSeq;
  events.delta('next');
  events.entry({ kind: 'assistant', text: 'next' });
  events.entry({ kind: 'assistant', text: 'no stream' });
  assert.deepEqual(store.entries(a.id).flatMap(e => e.kind === 'assistant' ? [e.startedAfterSeq] : []),
    [start, next, undefined]);
  Object.assign(runtime.engine('fixture'), { canSteer: false });
  assert.equal((await patch('steer')).status, 409);
  assert.equal((await send('unsupported', 'second')).status, 409);
  assert.equal((await patch('queue')).status, 200);
  assert.equal(b.messageMode, 'queue');
  assert.equal(created.messageMode, 'queue');
  assert.equal(other.messageMode, 'queue');
});
