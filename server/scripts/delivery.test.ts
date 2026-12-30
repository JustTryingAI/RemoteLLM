/** Доставка: повтор той же отправки не становится вторым сообщением, опоздавшее несёт время. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadConfig } from '../src/config.js';
import { ENGINES } from '../src/engines/index.js';
import { createApi } from '../src/http.js';
import { Media } from '../src/media.js';
import { Runtime } from '../src/runtime.js';
import { Store } from '../src/store.js';

const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'remote-delivery-'));
  const config = loadConfig(join(dir, 'config.json'));
  config.engine = 'delivery-fixture';
  config.defaultPermissionMode = 'default';
  const given: string[] = [];
  const engine = { closeMs: 0, steerMs: 0, broken: false };
  ENGINES[config.engine] = () => ({
    id: 'delivery-fixture', displayName: 'Fixture', agentName: 'Fixture', models: async () => [], permissionModes: ['default'], canSteer: true,
    start() {
      let close!: () => void;
      return {
        done: new Promise<void>((resolve) => { close = resolve; }), close() { setTimeout(close, engine.closeMs); }, send(text) { if (engine.broken) throw new Error('queue is closed'); given.push(text); }, async interrupt() {},
        steerTarget: 'turn', async steer(_target: string, text: string) { await new Promise((r) => setTimeout(r, engine.steerMs)); given.push(text); return true; },
        async setPermissionMode() {}, async setModel() {}, async setEffort() {},
      };
    },
  });
  const store = new Store(dir, { onChat() {}, onEntry() {} });
  const media = new Media(dir);
  const runtime = new Runtime(config, store, media, () => {});
  const server = createServer(createApi(config, store, runtime, media));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  t.after(async () => {
    engine.closeMs = 0;
    runtime.shutdown();
    server.close();
    server.closeAllConnections();
    await new Promise((resolve) => setTimeout(resolve, 5));
    delete ENGINES[config.engine];
    rmSync(dir, { recursive: true, force: true });
  });
  const id = runtime.createChat(config.projects[0].id, 'Чат').id;
  const post = async (body: object, chat = id) => (await fetch(`http://127.0.0.1:${port}/api/chats/${chat}/messages`, { method: 'POST', headers: { authorization: 'Bearer ' + config.token, 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
  const mine = (from = store) => from.entries(id).flatMap((e) => (e.kind === 'user' ? [e] : []));
  return { dir, engine, store, runtime, given, id, post, mine };
}

test('a repeated send is accepted once, also after a restart, and the same words can be sent again', async (t) => {
  const s = await setup(t);
  assert.deepEqual([await s.post({ text: 'deploy', sendId: 'a1' }), await s.post({ text: 'deploy', sendId: 'a1' })], [202, 202]);
  assert.deepEqual([s.given, s.mine().map((e) => e.sendId)], [['deploy'], ['a1']]);
  assert.equal(await s.post({ text: 'deploy', sendId: 'a2' }), 202);
  assert.deepEqual(s.given, ['deploy', 'deploy']);
  const later = new Store(s.dir, { onChat() {}, onEntry() {} });
  assert.deepEqual(['a1', 'a2', 'a3'].map((id) => later.wasSent(s.id, id)), [true, true, false]);
});

test('two copies that arrive together make one message with one picture', async (t) => {
  const s = await setup(t);
  const body = { text: 'look', sendId: 'b1', images: [{ mediaType: 'image/png', data: PIXEL }] };
  assert.deepEqual(await Promise.all([s.post(body), s.post(body), s.post(body)]), [202, 202, 202]);
  assert.deepEqual([s.given, s.mine().map((e) => e.images?.length)], [['look'], [1]]);
  // Агент работает, уточнение принимает не сразу.
  s.engine.steerMs = 50;
  assert.deepEqual(await Promise.all([1, 2].map(() => s.post({ text: 'and this', sendId: 'b2', steerTarget: 'turn' }))), [202, 202]);
  assert.deepEqual(s.given, ['look', 'and this']);
});

test('a refused send can be repeated with the same number', async (t) => {
  const s = await setup(t);
  await s.runtime.archive(s.id, true);
  assert.equal(await s.post({ text: 'hello', sendId: 'c1' }), 409);
  await s.runtime.archive(s.id, false);
  assert.equal(await s.post({ text: 'hello', sendId: 'c1' }), 202);
  assert.deepEqual(s.given, ['hello']);
});

test('a message that waited for the connection tells the person and the agent when it was written', async (t) => {
  const s = await setup(t);
  await s.post({ text: 'restart the stand', sendId: 'd1', waitedMs: 18 * 60_000 });
  const [entry] = s.mine();
  assert.equal(entry.text, 'restart the stand', 'the feed keeps the words of the person');
  assert.ok(Math.abs(Date.parse(entry.at) - Date.parse(entry.sentAt!) - 18 * 60_000) < 2000);
  assert.match(s.given[0], /^restart the stand\n\n\[RemoteLLM\] The user wrote this message at \d{4}-\d\d-\d\d \d\d:\d\d\. There was no connection, it was delivered at \d{4}-\d\d-\d\d \d\d:\d\d\.$/);
  await s.post({ text: '/compact', sendId: 'd2', waitedMs: 3_600_000 });
  await s.post({ text: 'quick', sendId: 'd3', waitedMs: 900 });
  assert.deepEqual(s.given.slice(1), ['/compact', 'quick']);
  assert.deepEqual(s.mine().map((e) => !!e.sentAt), [true, true, false]);
});

test('when the agent cannot take an accepted message, the error stands in the feed', async (t) => {
  const s = await setup(t);
  s.engine.broken = true;
  assert.deepEqual([await s.post({ text: 'x', sendId: 'e1' }), await s.post({ text: 'x', sendId: 'e1' })], [202, 202]);
  assert.deepEqual(s.store.entries(s.id).map((e) => e.kind), ['user', 'error']);
  assert.equal(s.runtime.chat(s.id).status, 'error');
});

test('an old client sends as before, a wrong number is refused', async (t) => {
  const s = await setup(t);
  assert.deepEqual([await s.post({ text: 'x' }), await s.post({ text: 'x' })], [202, 202]);
  assert.deepEqual([s.given, s.mine().some((e) => 'sendId' in e)], [['x', 'x'], false]);
  for (const bad of [{ sendId: '../x' }, { sendId: 'x'.repeat(65) }, { sendId: 'ok', waitedMs: -1 }, { sendId: 'ok', waitedMs: 'long' }]) assert.equal(await s.post({ text: 'y', ...bad }), 400);
  assert.equal(s.given.length, 2);
});
