/**
 * Фоновые задачи Claude: сессию не закрываем, пока они идут, а пустой итог после обрыва — не конец хода.
 * Последовательности событий записаны с настоящего SDK 0.3.355.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadConfig } from '../src/config.js';
import type { SessionOptions } from '../src/engine.js';
import { ClaudeSession } from '../src/engines/claude/index.js';
import { Letters } from '../src/engines/claude/letters.js';
import { ENGINES } from '../src/engines/index.js';
import { Media } from '../src/media.js';
import { Runtime } from '../src/runtime.js';
import { Store } from '../src/store.js';

const MINUTE = 60_000;

/** Свои часы: mock.timers появился в Node позже, чем версия, которую поддерживает сервер. */
function fakeClock(t: TestContext) {
  const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
  const timers = new Map<object, { at: number; fn: () => void }>();
  let now = 0;
  globalThis.setTimeout = ((fn: () => void, ms = 0) => {
    const timer = { unref() {} };
    timers.set(timer, { at: now + ms, fn });
    return timer;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((timer: object) => void timers.delete(timer)) as unknown as typeof clearTimeout;
  t.after(() => {
    globalThis.setTimeout = real.set;
    globalThis.clearTimeout = real.clear;
  });
  return (ms: number) => {
    now += ms;
    for (const [timer, { at, fn }] of [...timers]) {
      if (at <= now && timers.delete(timer)) fn();
    }
  };
}

function setup(t: TestContext) {
  const advance = fakeClock(t);
  const dir = mkdtempSync(join(tmpdir(), 'remote-background-'));
  const config = loadConfig(join(dir, 'config.json'));
  config.engine = 'background-fixture';
  config.defaultPermissionMode = 'default';
  config.idleCloseMinutes = 15;
  let feed!: (msg: object) => void;
  let options!: SessionOptions;
  let closed = 0;
  ENGINES[config.engine] = () => ({
    id: 'background-fixture', displayName: 'Fixture', agentName: 'Fixture',
    models: async () => [], permissionModes: ['default'],
    start(opts) {
      options = opts;
      // Настоящий разбор событий, но без процесса Claude Code.
      const session = Object.assign(Object.create(ClaudeSession.prototype), {
        opts, costBefore: opts.costUsd ?? 0, inTurn: false, acted: false, unanswered: false,
        queue: [], letters: new Letters(), steers: [],
      });
      feed = (msg) => session.handle(msg);
      let finish!: () => void;
      return {
        done: new Promise<void>((resolve) => { finish = resolve; }),
        close() { closed++; finish(); },
        send() { session.unanswered = true; }, async interrupt() {}, async setPermissionMode() {}, async setModel() {}, async setEffort() {},
      };
    },
  });
  const store = new Store(dir, { onChat() {}, onEntry() {} });
  const runtime = new Runtime(config, store, new Media(dir), () => {});
  t.after(async () => {
    runtime.shutdown();
    await new Promise((resolve) => setImmediate(resolve));
    delete ENGINES[config.engine];
    rmSync(dir, { recursive: true, force: true });
  });
  const { id } = runtime.createChat(config.projects[0].id);
  return {
    runtime, id,
    init: () => feed({ type: 'system', subtype: 'init', session_id: 's', model: 'm', apiKeySource: 'none' }),
    say: (text: string) => feed({ type: 'assistant', parent_tool_use_id: null, message: { model: 'm', content: [{ type: 'text', text }] } }),
    tasks: (...tasks: object[]) => feed({ type: 'system', subtype: 'background_tasks_changed', tasks }),
    state: (state: string) => feed({ type: 'system', subtype: 'session_state_changed', state }),
    result: (extra: object = {}) => feed({
      type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 1, total_cost_usd: 0.5, ...extra,
    }),
    ask: () => options.events.ask({ toolName: 'Bash', title: 'x', detail: 'ls' }),
    status: () => runtime.chat(id).status,
    results: () => store.entries(id).filter((e) => e.kind === 'result').length,
    tick: (minutes: number) => advance(minutes * MINUTE),
    closed: () => closed,
  };
}

const EMPTY = { num_turns: 0, total_cost_usd: 0, origin: { kind: 'task-notification' } };

test('the empty result of a cut-off background task does not end the turn', async (t) => {
  const s = setup(t);
  await s.runtime.send(s.id, 'how is it going?');
  s.state('running');
  s.init();
  s.result(EMPTY);
  s.state('idle');
  assert.equal(s.status(), 'working', 'the turn for the message is still ahead');
  assert.equal(s.results(), 0);
  s.init();
  s.say('still counting');
  s.tick(60);
  assert.equal(s.closed(), 0, 'a long turn is not closed as idle');
  s.result();
  s.state('idle');
  assert.equal(s.status(), 'idle');
  assert.equal(s.results(), 1);
  assert.equal(s.runtime.chat(s.id).costUsd, 0.5);
  s.tick(15);
  assert.equal(s.closed(), 1);
});

test('/compact also takes 0 steps, but it is a real turn', async (t) => {
  const s = setup(t);
  await s.runtime.send(s.id, '/compact');
  s.init();
  s.result({ num_turns: 0, local_command: 'compact' });
  assert.equal(s.status(), 'idle');
  assert.equal(s.results(), 1);
});

test('an empty turn with nothing after it does not leave the chat working', async (t) => {
  const s = setup(t);
  await s.runtime.send(s.id, 'hi');
  s.init();
  s.say('hello');
  s.result();
  s.init();
  assert.equal(s.status(), 'working');
  s.result(EMPTY);
  s.state('idle');
  assert.equal(s.status(), 'idle');
  assert.equal(s.results(), 1);
  s.tick(15);
  assert.equal(s.closed(), 1);
});

test('the session stays open for background tasks and the agent wakes up in it', async (t) => {
  const s = setup(t);
  await s.runtime.send(s.id, 'start a sub-session');
  s.init();
  s.tasks({ task_id: '1' }, { task_id: 'watcher', ambient: true });
  s.say('started');
  s.result();
  assert.equal(s.status(), 'idle');
  assert.equal(s.runtime.backgroundOf(s.id), 1, 'ambient watchers are not work');
  s.tick(120);
  assert.equal(s.closed(), 0);

  s.tasks();
  assert.equal(s.runtime.backgroundOf(s.id), 0);
  s.init();
  assert.equal(s.status(), 'working', 'the agent started a turn on its own');
  s.tick(60);
  assert.equal(s.closed(), 0);
  s.say('finished');
  s.result({ origin: { kind: 'task-notification' } });
  assert.equal(s.status(), 'idle');
  assert.equal(s.results(), 2);
  s.tick(15);
  assert.equal(s.closed(), 1);
});

test('a forgotten background command does not hold the session forever', async (t) => {
  const s = setup(t);
  await s.runtime.send(s.id, 'run the dev server');
  s.init();
  s.tasks({ task_id: '1' });
  s.result();
  s.tick(12 * 60 - 1);
  assert.equal(s.closed(), 0);
  s.tick(1);
  assert.equal(s.closed(), 1);
  assert.equal(s.runtime.backgroundOf(s.id), 0);
});

test('a permission request of a background task survives the end of the turn', async (t) => {
  const s = setup(t);
  await s.runtime.send(s.id, 'start a sub-session');
  s.init();
  s.tasks({ task_id: '1' });
  const reply = s.ask();
  s.result();
  assert.equal(s.status(), 'waiting');
  s.runtime.answer(s.id, s.runtime.pendingFor(s.id)[0], 'allow', false);
  assert.equal((await reply).decision, 'allow');
  assert.equal(s.status(), 'idle', 'the agent itself is not in a turn');
});
