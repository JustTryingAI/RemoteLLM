/**
 * Очередь и уточнения в чате Claude. Последовательности событий записаны с настоящего SDK 0.3.355:
 * уточнение после последнего шага Claude читает уже отдельным ходом, без idle между ходами.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadConfig } from '../src/config.js';
import { ClaudeEngine, ClaudeSession } from '../src/engines/claude/index.js';
import { Letters } from '../src/engines/claude/letters.js';
import { ENGINES } from '../src/engines/index.js';
import { Media } from '../src/media.js';
import { Runtime } from '../src/runtime.js';
import { Store } from '../src/store.js';

type Sent = { uuid?: string; priority?: string; message: { content: string } };

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'remote-claude-steer-'));
  const config = loadConfig(join(dir, 'config.json'));
  config.engine = 'claude-steer-fixture';
  config.defaultPermissionMode = 'default';
  const sent: Sent[] = [];
  const calls: string[] = [];
  let session!: ClaudeSession;
  ENGINES[config.engine] = () => ({
    id: 'claude-steer-fixture', displayName: 'Fixture', agentName: 'Fixture',
    canSteer: true, models: async () => [], permissionModes: ['default'],
    start(opts) {
      // Настоящая сессия без процесса Claude Code: вместо него записываем, что ему отправлено.
      session = Object.assign(Object.create(ClaudeSession.prototype), {
        opts, costBefore: 0, inTurn: false, acted: false, unanswered: false,
        steerTarget: 'first', queue: [], letters: new Letters(), steers: [],
        done: new Promise<void>(() => {}),
        close() {},
        input: { push: (m: Sent) => sent.push(m), close() {} },
        q: {
          getContextUsage: () => Promise.reject(new Error('no process')),
          interrupt: async () => { calls.push('interrupt'); },
          cancelAsyncMessage: async (uuid: string) => { calls.push('cancel ' + uuid); return true; },
        },
      });
      return session;
    },
  });
  const statuses: string[] = [];
  const store = new Store(dir, { onChat: (chat) => statuses.push(chat.status), onEntry() {} });
  const runtime = new Runtime(config, store, new Media(dir), () => {});
  t.after(async () => {
    runtime.shutdown();
    await new Promise((resolve) => setImmediate(resolve));
    delete ENGINES[config.engine];
    rmSync(dir, { recursive: true, force: true });
  });
  const { id } = runtime.createChat(config.projects[0].id);
  const feed = (msg: object) => (session as unknown as { handle(m: object): void }).handle(msg);
  return {
    runtime, id, sent, calls,
    target: () => runtime.steering(runtime.chat(id)).steerTarget!,
    send: (text: string) => runtime.send(id, text),
    steer: (text: string, target = runtime.steering(runtime.chat(id)).steerTarget) => runtime.send(id, text, [], target),
    init: () => feed({ type: 'system', subtype: 'init', session_id: 's', model: 'm', apiKeySource: 'none' }),
    idle: () => feed({ type: 'system', subtype: 'session_state_changed', state: 'idle' }),
    result: (extra: object = {}) => feed({
      type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 1, total_cost_usd: 0.5, ...extra,
    }),
    texts: () => sent.map((m) => m.message.content),
    status: () => runtime.chat(id).status,
    results: () => store.entries(id).filter((e) => e.kind === 'result').length,
    delivery: () => store.entries(id).flatMap((e) => (e.kind === 'user' ? [e.delivery] : [])),
    /** Какие статусы видел телефон с прошлого вызова. */
    seen: () => [...new Set(statuses.splice(0))],
  };
}

test('Claude supports both message modes', () => {
  const engine = new ClaudeEngine({ anyProjectDir: () => undefined, saveImage: () => undefined });
  assert.equal(engine.canSteer, true);
  assert.equal(engine.steerByDefault, true);
});

test('until a mode is chosen, the engine decides; a chosen queue survives a restart', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'remote-claude-mode-'));
  const config = loadConfig(join(dir, 'config.json'));
  const engine = (id: string, steerByDefault: boolean) => () => ({
    id, displayName: id, agentName: id, canSteer: true, steerByDefault,
    models: async () => [], permissionModes: ['default' as const],
    start(): never { throw new Error('not used'); },
  });
  ENGINES['mode-steer'] = engine('mode-steer', true);
  ENGINES['mode-queue'] = engine('mode-queue', false);
  t.after(() => {
    delete ENGINES['mode-steer'];
    delete ENGINES['mode-queue'];
    rmSync(dir, { recursive: true, force: true });
  });
  const projectId = config.projects[0].id;
  const open = () => {
    const store = new Store(dir, { onChat() {}, onEntry() {} });
    const runtime = new Runtime(config, store, new Media(dir), () => {});
    return { store, mode: (id: string) => runtime.steering(runtime.chat(id)).messageMode };
  };
  const create = (store: Store, id: string) => store.create({ projectId, engine: id, title: id, permissionMode: 'default' }).id;
  const first = open();
  const a = create(first.store, 'mode-steer');
  const b = create(first.store, 'mode-queue');
  assert.deepEqual([first.mode(a), first.mode(b)], ['steer', 'queue']);

  const again = open();
  assert.deepEqual([again.mode(a), again.mode(b)], ['steer', 'queue'], 'queue saved by default is not a choice');
  again.store.setProjectMessageMode(projectId, 'queue');
  assert.deepEqual([again.mode(a), again.mode(create(again.store, 'mode-steer'))], ['queue', 'queue']);

  const last = open();
  assert.deepEqual([last.mode(a), last.mode(b)], ['queue', 'queue']);
  last.store.setProjectMessageMode(projectId, 'steer');
  assert.deepEqual([last.mode(a), last.mode(b)], ['steer', 'steer']);
});

test('queued messages wait for the end of the turn and run one by one', async (t) => {
  const s = setup(t);
  await s.send('start');
  s.init();
  await s.send('second');
  await s.send('third');
  assert.deepEqual(s.texts(), ['start'], 'Claude would read them in the current turn');
  assert.deepEqual(s.delivery(), [undefined, 'queue', 'queue']);

  s.seen();
  s.result();
  s.idle();
  assert.deepEqual(s.texts(), ['start', 'second']);
  s.init();
  s.result();
  s.idle();
  assert.deepEqual(s.texts(), ['start', 'second', 'third']);
  s.init();
  assert.deepEqual(s.seen(), ['working'], 'the phone never sees the chat as finished in between');
  s.result();
  s.idle();
  assert.equal(s.status(), 'idle');
  assert.equal(s.results(), 3);
});

test('a steering message goes into the current turn', async (t) => {
  const s = setup(t);
  await s.send('start');
  s.init();
  await s.steer('more details');
  assert.equal(s.sent[1].priority, 'next');
  assert.ok(s.sent[1].uuid);
  assert.deepEqual(s.delivery(), [undefined, 'steer']);
  s.result();
  s.idle();
  assert.equal(s.status(), 'idle');
  assert.equal(s.results(), 1);
});

test('a steering message read after the last step continues as a turn of its own', async (t) => {
  const s = setup(t);
  await s.send('start');
  s.init();
  await s.steer('too late');
  s.seen();
  s.result();
  s.init();
  assert.deepEqual(s.seen(), ['working'], 'the chat does not blink as finished');
  assert.equal(s.results(), 1);
  s.result({ total_cost_usd: 0.7 });
  s.idle();
  assert.equal(s.status(), 'idle');
  assert.equal(s.results(), 2);
  assert.equal(s.runtime.chat(s.id).costUsd, 0.7);
});

test('an answered turn with a steering message does not wait for a background subagent', async (t) => {
  const s = setup(t);
  await s.send('start');
  s.init();
  await s.steer('more details');
  await s.send('queued');
  s.result();
  // SDK не присылает idle, пока работает фоновый субагент.
  assert.equal(s.results(), 0, 'Claude may still start a turn for the message');
  await new Promise((resolve) => setTimeout(resolve, 1700));
  assert.equal(s.results(), 1);
  assert.deepEqual(s.texts(), ['start', 'more details', 'queued']);
  s.init();
  s.result();
  assert.equal(s.status(), 'idle');
  assert.equal(s.results(), 2);
});

test('the mode can change while Claude works: steer first, then queue', async (t) => {
  const s = setup(t);
  await s.send('start');
  s.init();
  await s.send('queued');
  await s.steer('steered');
  assert.deepEqual(s.texts(), ['start', 'steered']);
  s.result();
  s.idle();
  assert.deepEqual(s.texts(), ['start', 'steered', 'queued']);
  assert.equal(s.status(), 'working');
  s.init();
  s.result();
  s.idle();
  assert.equal(s.status(), 'idle');
});

test('a message for a finished turn is refused', async (t) => {
  const s = setup(t);
  await s.send('start');
  s.init();
  const old = s.target();
  await s.send('next');
  s.result();
  s.idle();
  s.init();
  assert.notEqual(s.target(), old);
  await assert.rejects(s.steer('late', old), { status: 409 });
  assert.deepEqual(s.texts(), ['start', 'next']);
});

test('Stop drops everything Claude has not read yet', async (t) => {
  const s = setup(t);
  await s.send('start');
  s.init();
  await s.send('queued');
  await s.steer('steered');
  await s.runtime.interrupt(s.id);
  assert.deepEqual(s.calls, ['cancel ' + s.sent[1].uuid, 'interrupt'], 'unread messages go first');
  s.result({ subtype: 'error_during_execution', errors: [] });
  s.idle();
  assert.deepEqual(s.texts(), ['start', 'steered']);
  assert.equal(s.status(), 'idle');
  await s.send('again');
  assert.equal(s.texts().at(-1), 'again');
});

test('a queued message is not lost when a turn started by a background task turns out empty', async (t) => {
  const s = setup(t);
  await s.send('start');
  s.init();
  s.result();
  s.idle();
  s.init();
  await s.send('while it was waking up');
  assert.deepEqual(s.texts(), ['start']);
  s.idle();
  assert.deepEqual(s.texts(), ['start', 'while it was waking up']);
  assert.equal(s.status(), 'working');
});

test('while a background task asks for permission, a steering message starts a turn', async (t) => {
  const s = setup(t);
  await s.send('start');
  s.init();
  void (s.runtime as unknown as { ask(id: string, r: object): Promise<unknown> })
    .ask(s.id, { toolName: 'Bash', title: 'x', detail: 'ls' });
  s.result();
  s.idle();
  assert.equal(s.status(), 'waiting');
  await s.steer('go on');
  assert.equal(s.sent[1].priority, undefined);
  s.init();
  s.result();
  s.idle();
  assert.equal(s.results(), 2);
});
