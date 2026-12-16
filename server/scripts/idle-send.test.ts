import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { loadConfig } from '../src/config.js';
import { ENGINES } from '../src/engines/index.js';
import { Media } from '../src/media.js';
import { Runtime } from '../src/runtime.js';
import { Store } from '../src/store.js';

function setup(t: TestContext, engine: string) {
  const dir = mkdtempSync(join(tmpdir(), 'remote-idle-'));
  const config = loadConfig(join(dir, 'config.json'));
  config.engine = engine;
  config.defaultPermissionMode = 'default';
  const original = ENGINES[engine];
  const sessions: { finish: () => void; sent: string[] }[] = [];
  ENGINES[engine] = () => ({
    id: engine,
    displayName: engine,
    agentName: engine,
    canFullAuto: true,
    models: async () => [],
    permissionModes: ['default'],
    start(opts) {
      let finish!: () => void;
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const sent: string[] = [];
      sessions.push({ finish, sent });
      return {
        done,
        close() {
          /* the test controls when the process finishes */
        },
        send(text) {
          sent.push(text);
        },
        async interrupt() {},
        async setPermissionMode() {},
        async setModel() {},
        async setEffort() {},
      };
    },
  });
  const store = new Store(dir, { onChat() {}, onEntry() {} });
  const runtime = new Runtime(config, store, new Media(dir), () => {});
  t.after(async () => {
    runtime.shutdown();
    for (const session of sessions) session.finish();
    await tick();
    ENGINES[engine] = original;
    rmSync(dir, { recursive: true, force: true });
  });
  const project = config.projects[0].id;
  const { id } = runtime.createChat(project);
  const close = async () => {
    await runtime.send(id, 'first');
    store.update(id, { status: 'idle' });
    runtime.enableFullAuto(id, project, engine, false);
    assert.equal(runtime.isLive(id), false);
  };
  return { runtime, store, sessions, id, project, close };
}

for (const engine of ['codex', 'claude']) {
  test(
    engine + ': late close cannot deliver rejected input, other chats remain usable',
    { timeout: 6000 },
    async (t) => {
      const { runtime, store, sessions, id, project, close } = setup(t, engine);
      await close();
      const pending = assert.rejects(runtime.send(id, 'not accepted'), { status: 409 });
      const other = runtime.createChat(project);
      await runtime.send(other.id, 'other');
      assert.deepEqual(sessions[1].sent, ['other']);
      await pending;
      sessions[0].finish();
      await tick();
      assert.equal(store.entries(id).filter((e) => e.kind === 'user').length, 1);
      await runtime.send(id, 'retry');
      assert.deepEqual(
        sessions.map((s) => s.sent),
        [['first'], ['other'], ['retry']],
      );
    },
  );

  test(engine + ': concurrent sends reuse one replacement', async (t) => {
    const { runtime, store, sessions, id, close } = setup(t, engine);
    await close();
    const pending = [runtime.send(id, 'a'), runtime.send(id, 'b')];
    sessions[0].finish();
    await Promise.all(pending);
    assert.deepEqual(
      sessions.map((s) => s.sent),
      [['first'], ['a', 'b']],
    );
    assert.equal(store.entries(id).filter((e) => e.kind === 'user').length, 3);
  });

  test(engine + ': archive while closing rejects the waiting send', async (t) => {
    const { runtime, store, sessions, id, close } = setup(t, engine);
    await close();
    const pending = assert.rejects(runtime.send(id, 'late'), { status: 409 });
    await runtime.archive(id, true);
    sessions[0].finish();
    await pending;
    assert.equal(store.entries(id).filter((e) => e.kind === 'user').length, 1);
  });
}
