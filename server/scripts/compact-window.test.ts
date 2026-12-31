/** Предел автосжатия чата: его читает только запуск сессии, поэтому после смены она открывается заново. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { loadConfig } from '../src/config.js';
import type { SessionOptions } from '../src/engine.js';
import { ClaudeSession, sessionSettings } from '../src/engines/claude/index.js';
import { ENGINES } from '../src/engines/index.js';
import { createApi, type ChatView } from '../src/http.js';
import { Media } from '../src/media.js';
import { Runtime } from '../src/runtime.js';
import { Store } from '../src/store.js';

const listeners = { onChat() {}, onEntry() {} };
const done = { ok: true, subtype: 'success', durationMs: 1, numTurns: 1 };

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'remote-compact-'));
  const config = loadConfig(join(dir, 'config.json'));
  config.engine = 'compact-yes';
  config.defaultPermissionMode = 'default';
  const started: { opts: SessionOptions; sent: string[]; closed: boolean }[] = [];
  const engine = (id: string, compactWindows?: number[]) => () => ({
    id, displayName: id, agentName: id, compactWindows, models: async () => [], permissionModes: ['default' as const],
    start(opts: SessionOptions) {
      let finish!: () => void;
      const session = { opts, sent: [] as string[], closed: false };
      started.push(session);
      return {
        done: new Promise<void>((resolve) => { finish = resolve; }),
        close() { session.closed = true; finish(); },
        send(text: string) { session.sent.push(text); },
        async interrupt() {}, async setPermissionMode() {}, async setModel() {}, async setEffort() {},
      };
    },
  });
  ENGINES['compact-yes'] = engine('compact-yes', [200_000, 500_000]);
  ENGINES['compact-no'] = engine('compact-no');
  const store = new Store(dir, listeners);
  const media = new Media(dir);
  const runtime = new Runtime(config, store, media, () => {});
  const server = createServer(createApi(config, store, runtime, media));
  t.after(async () => {
    runtime.shutdown();
    server.close();
    await wait(20); // закрытые сессии ещё допишут чаты на диск
    delete ENGINES['compact-yes'];
    delete ENGINES['compact-no'];
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  const patch = async (id: string, compactWindow: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/chats/${id}`, {
      method: 'PATCH', headers: { authorization: 'Bearer ' + config.token, 'content-type': 'application/json' }, body: JSON.stringify({ compactWindow }),
    });
    return { status: res.status, chat: (await res.json()) as ChatView };
  };
  return { dir, store, runtime, started, patch, projectId: config.projects[0].id };
}

test('Claude gets the limit together with the hook switch, and nothing when neither is set', () => {
  assert.deepEqual(sessionSettings({}), {});
  assert.deepEqual(sessionSettings({ hooksOff: true }), { settings: { disableAllHooks: true } });
  assert.deepEqual(sessionSettings({ compactWindow: 200_000 }), { settings: { autoCompactWindow: 200_000 } });
  assert.deepEqual(sessionSettings({ hooksOff: true, compactWindow: 200_000 }), { settings: { disableAllHooks: true, autoCompactWindow: 200_000 } });
});

test('the compaction window is never reported as the model window', async () => {
  const usage = { model: 'm', totalTokens: 1, maxTokens: 200_000, rawMaxTokens: 200_000, percentage: 0, isAutoCompactEnabled: true, autoCompactThreshold: 167_000, categories: [], memoryFiles: [] };
  const summary = async (windows: Record<string, number>) => {
    const session = Object.assign(Object.create(ClaudeSession.prototype), { opts: {}, windows, q: { getContextUsage: async () => usage } }) as ClaudeSession;
    return (await session.contextUsage()).summary;
  };
  assert.equal((await summary({})).modelWindow, undefined);
  const known = await summary({ m: 1_000_000, other: 5 });
  assert.deepEqual([known.modelWindow, known.maxTokens, known.compactAt], [1_000_000, 200_000, 167_000]);
});

test('the context tells which limit its session was opened with', async () => {
  const usage = { model: 'm', totalTokens: 1, maxTokens: 1_000_000, percentage: 0, isAutoCompactEnabled: true, categories: [], memoryFiles: [] };
  const limit = async (opts: { compactWindow?: number }) => {
    const session = Object.assign(Object.create(ClaudeSession.prototype), { opts, windows: {}, q: { getContextUsage: async () => usage } }) as ClaudeSession;
    return (await session.contextUsage()).summary.compactWindow;
  };
  assert.deepEqual([await limit({}), await limit({ compactWindow: 500_000 })], [null, 500_000]);
});

test('an idle chat reopens with the new limit, its history goes on', async (t) => {
  const { dir, store, runtime, started, patch, projectId } = await setup(t);
  const { id } = runtime.createChat(projectId);
  const other = runtime.createChat(projectId);
  assert.deepEqual(runtime.agentOf(other).compactWindows, [200_000, 500_000]);
  await runtime.send(id, 'one');
  assert.equal(started[0].opts.compactWindow, undefined);
  started[0].opts.events.started({ sessionId: 'session' });
  started[0].opts.events.turnEnd(done);

  const set = await patch(id, 200_000);
  assert.deepEqual([set.status, set.chat.compactWindow, started[0].closed], [200, 200_000, true]);
  assert.equal(new Store(dir, listeners).get(id)?.compactWindow, 200_000, 'survives a restart');
  assert.equal(store.get(other.id)?.compactWindow, undefined, 'only this chat');
  await runtime.send(id, 'two');
  assert.deepEqual([started[1].opts.compactWindow, started[1].opts.resume, started[1].opts.sessionId], [200_000, true, 'session']);
  started[1].opts.events.turnEnd(done);

  await patch(id, 200_000);
  assert.equal(started[1].closed, false, 'the same limit does not reopen the session');
  const reset = await patch(id, null);
  assert.deepEqual([reset.status, reset.chat.compactWindow, started[1].closed], [200, undefined, true]);
  await runtime.send(id, 'three');
  assert.equal(started[2].opts.compactWindow, undefined);
});

test('a new chat starts with the limit picked last', async (t) => {
  const { store, runtime, started, patch, projectId } = await setup(t);
  const limit = () => runtime.createChat(projectId).compactWindow;
  const a = runtime.createChat(projectId);
  assert.equal(a.compactWindow, undefined, 'nothing picked yet');
  await patch(a.id, 500_000);
  await wait(5);
  const b = runtime.createChat(projectId);
  assert.equal(b.compactWindow, 500_000);
  await runtime.send(b.id, 'first');
  assert.equal(started[0].opts.compactWindow, 500_000, 'from the very first message');
  await wait(5);
  await patch(a.id, 200_000);
  assert.deepEqual([limit(), store.get(b.id)?.compactWindow], [200_000, 500_000], 'an older chat counts too, other chats keep theirs');
  await wait(5);
  await patch(b.id, 500_000);
  assert.deepEqual([limit(), started[0].closed], [500_000, false], 'the same limit again is a pick, but the session stays open');
  assert.equal(runtime.createChat(projectId, undefined, undefined, 'en', 'compact-no').compactWindow, undefined, 'another agent');
  await wait(5);
  await patch(b.id, null);
  assert.equal(limit(), undefined, 'an older client can still go back to the computer setting');
});

test('a limit the agent does not offer is refused', async (t) => {
  const { store, runtime, patch, projectId } = await setup(t);
  const { id } = runtime.createChat(projectId);
  for (const bad of [300_000, 0, -1, '200000', '', [200_000], {}, true]) assert.equal((await patch(id, bad)).status, 400, JSON.stringify(bad));
  const no = store.create({ projectId, engine: 'compact-no', title: 'no', permissionMode: 'default' });
  assert.equal((await patch(no.id, 200_000)).status, 400);
  assert.equal((await patch(no.id, null)).status, 200);
  assert.deepEqual([store.get(id)?.compactWindow, store.get(no.id)?.compactWindow], [undefined, undefined]);
});

test('a busy chat finishes its turn and background tasks before it reopens', { timeout: 10_000 }, async (t) => {
  const { runtime, started, patch, projectId } = await setup(t);
  const { id } = runtime.createChat(projectId);
  await runtime.send(id, 'long work');
  const [{ opts }] = started;
  opts.events.background(1);
  assert.equal((await patch(id, 500_000)).status, 200);
  assert.equal(started[0].closed, false, 'the turn is not cut');
  opts.events.turnEnd(done);
  await wait(1300);
  assert.equal(started[0].closed, false, 'the background task is not cut');
  opts.events.background(0);
  await wait(1300);
  assert.equal(started[0].closed, true);
  await runtime.send(id, 'next');
  assert.deepEqual([started.length, started[1].opts.compactWindow, started[1].sent], [2, 500_000, ['next']]);
});
