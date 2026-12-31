/**
 * Субагенты Claude: список, своя лента, сообщения через агента чата и остановка.
 * Последовательности событий записаны с настоящего SDK 0.3.355.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import { loadConfig } from '../src/config.js';
import type { Engine } from '../src/engine.js';
import { ClaudeSession } from '../src/engines/claude/index.js';
import { Letters } from '../src/engines/claude/letters.js';
import { ENGINES } from '../src/engines/index.js';
import { Media } from '../src/media.js';
import { Runtime, type ServerEvent } from '../src/runtime.js';
import { Store, type Entry } from '../src/store.js';

const AGENT = 'adc9193ee5d6feddd';
const LAUNCH = 'toolu_launch';
type Sent = { priority?: string; message: { content: string } };

function setup(t: TestContext, load?: Engine['loadSubagent']) {
  const dir = mkdtempSync(join(tmpdir(), 'remote-subagents-'));
  const config = loadConfig(join(dir, 'config.json'));
  config.engine = 'subagents-fixture';
  config.defaultPermissionMode = 'default';
  const sent: Sent[] = [], stops: string[] = [], events: ServerEvent[] = [], feeds: string[] = [];
  let session!: ClaudeSession, letters!: Letters, finish!: () => void;
  ENGINES[config.engine] = () => ({
    id: 'subagents-fixture', displayName: 'Fixture', agentName: 'Claude', canSteer: true, steerByDefault: true,
    models: async () => [], permissionModes: ['default'], loadSubagent: load ?? (async () => null),
    start(opts) {
      letters = new Letters();
      session = Object.assign(Object.create(ClaudeSession.prototype), {
        opts, costBefore: 0, inTurn: false, acted: false, unanswered: false, steerTarget: 'first', queue: [], steers: [], letters,
        done: new Promise<void>((resolve) => { finish = resolve; }),
        close() { finish(); },
        input: { push: (m: Sent) => sent.push(m), close() {} },
        q: {
          getContextUsage: () => Promise.reject(new Error('no process')), interrupt: async () => {}, cancelAsyncMessage: async () => true,
          stopTask: async (id: string) => { stops.push(id); },
        },
      });
      return session;
    },
  });
  const media = new Media(dir);
  const open = () => {
    const store = new Store(dir, { onChat() {}, onEntry: (feed) => feeds.push(feed) });
    return { store, runtime: new Runtime(config, store, media, (e) => events.push(e)) };
  };
  const { store, runtime } = open();
  t.after(async () => {
    runtime.shutdown();
    await new Promise((resolve) => setImmediate(resolve));
    delete ENGINES[config.engine];
    rmSync(dir, { recursive: true, force: true });
  });
  const { id } = runtime.createChat(config.projects[0].id);
  const feed = (msg: object) => (session as unknown as { handle(m: object): void }).handle(msg);
  const inside = { parent_tool_use_id: LAUNCH, agent_id: AGENT };
  const say = (role: 'assistant' | 'user', block: object, from: object = {}) => feed({ type: role, message: { role, content: [block] }, parent_tool_use_id: null, ...from });
  const f = {
    dir, store, runtime, id, sent, stops, events, feeds, open, feed,
    exit: async () => { finish(); await new Promise((resolve) => setImmediate(resolve)); },
    send: (text = 'go') => runtime.send(id, text),
    init: () => feed({ type: 'system', subtype: 'init', session_id: 's', model: 'm', apiKeySource: 'none' }),
    result: (extra: object = {}) => feed({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 1, total_cost_usd: 0, ...extra }),
    start: (extra: object = {}) => feed({
      type: 'system', subtype: 'task_started', task_id: AGENT, tool_use_id: LAUNCH, description: 'Counter A', subagent_type: 'general-purpose',
      is_backgrounded: true, spawn_depth: 1, task_type: 'local_agent', prompt: 'Count to three', ...extra,
    }),
    end: (status: string) => feed({
      type: 'system', subtype: 'task_notification', task_id: AGENT, tool_use_id: LAUNCH, status, output_file: '', summary: 'x',
      usage: { total_tokens: 1, tool_uses: 3, duration_ms: 21_000 },
    }),
    main: (block: object) => say('assistant', block),
    does: (block: object) => say('assistant', block, inside),
    gets: (block: object) => say('user', block, inside),
    /** Агент чата вызывает SendMessage: сначала хук, потом результат. */
    async sendMessage(message: string, answer = '{"success":true,"message":"Message queued"}', to = AGENT) {
      const tool_use_id = 'toolu_send_' + Math.random();
      const input = { hook_event_name: 'PreToolUse', tool_name: 'SendMessage', tool_use_id, tool_input: { to, summary: 's', message, recipient: to } };
      say('assistant', { type: 'tool_use', id: tool_use_id, name: 'SendMessage', input: input.tool_input });
      const out = await letters.hook(input as unknown as PreToolUseHookInput) as { hookSpecificOutput?: { permissionDecision?: string; updatedInput?: { message: string } } };
      say('user', { type: 'tool_result', tool_use_id, content: [{ type: 'text', text: answer }] });
      return out.hookSpecificOutput;
    },
    code: () => /\[\[user-message-\w+\]\]/.exec(sent.at(-1)!.message.content)![0],
    list: () => runtime.subagents(id).map(({ id: sub, title, status, last, locked, fresh }) => ({ id: sub, title, status, last, locked, fresh })),
    page: async () => (await runtime.subagentPage(id, AGENT, { limit: 100 })).map(({ seq, at, ...e }) => e as Entry),
    async running() { await f.send(); f.init(); f.start(); f.result(); },
  };
  return f;
}

const kinds = (list: Entry[]) => list.map((e) => (e.kind === 'user' || e.kind === 'assistant' ? `${e.kind}: ${e.text}` : e.kind));

test('a subagent has its own feed; the chat keeps only its launch', async (t) => {
  const f = setup(t);
  await f.send();
  f.init();
  f.main({ type: 'tool_use', id: LAUNCH, name: 'Agent', input: { description: 'Counter A' } });
  f.start();
  f.result();
  f.does({ type: 'text', text: 'First command' });
  f.does({ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'echo one' } });
  assert.deepEqual(f.list(), [{ id: AGENT, title: 'Counter A', status: 'running', last: { name: 'Bash', summary: 'echo one' }, locked: undefined, fresh: undefined }]);
  f.gets({ type: 'tool_result', tool_use_id: 'b1', content: 'one' });
  f.does({ type: 'tool_use', id: 'h', name: 'SubagentHandback', input: { message: 'Counted' } });
  f.end('completed');

  const feed = await f.page();
  assert.deepEqual(kinds(feed), ['user: Count to three', 'assistant: First command', 'tool_use', 'tool_result', 'assistant: Counted', 'result']);
  // Задание дал агент чата: в ленте это письмо от него, а не слова человека.
  assert.equal(feed[0].kind === 'user' && feed[0].peer?.chatId, f.id);
  assert.deepEqual(feed.at(-1), { kind: 'result', ok: true, subtype: 'done', durationMs: 21_000, numTurns: 3 });
  assert.deepEqual(f.store.entries(f.id).map((e) => e.kind), ['user', 'tool_use', 'result']);
  assert.ok(f.feeds.includes(`${f.id}/subagents/${AGENT}`));

  assert.equal(f.list()[0].status, 'done');
  assert.equal(f.list()[0].fresh, true);
  f.runtime.subagentsSeen(f.id);
  assert.equal(f.list()[0].fresh, undefined);
});

test('background commands are not subagents', async (t) => {
  const f = setup(t);
  await f.send();
  f.init();
  f.start({ task_type: 'local_bash' });
  f.end('completed');
  assert.deepEqual(f.list(), []);
});

test('the user\'s message reaches the subagent word for word', async (t) => {
  const f = setup(t);
  await f.running();
  await f.runtime.tellSubagent(f.id, AGENT, 'Скажи «БАНАН»');
  const shown = f.store.entries(f.id).at(-1)!;
  assert.equal(shown.kind === 'user' && shown.text, 'Скажи «БАНАН»');
  assert.deepEqual(shown.kind === 'user' && shown.to, { id: AGENT, title: 'Counter A' });
  assert.equal(f.sent.at(-1)!.priority, undefined);

  f.init();
  const out = await f.sendMessage(f.code());
  assert.match(out!.updatedInput!.message, /\n\nСкажи «БАНАН»$/);
  f.result();
  const [message, state] = (await f.page()).slice(-2);
  assert.equal(message.kind === 'user' && message.text, 'Скажи «БАНАН»');
  assert.equal(message.kind === 'user' && message.peer, undefined);
  assert.deepEqual(state, { kind: 'relayed', relay: message.kind === 'user' && message.relay, ok: true });
});

test('a busy agent gets the message inside its turn; its own letters stay its own', async (t) => {
  const f = setup(t);
  await f.running();
  await f.send('another task');
  f.init();
  await f.runtime.tellSubagent(f.id, AGENT, 'Hurry up');
  assert.equal(f.sent.at(-1)!.priority, 'next');
  // Агент как раз писал субагенту сам: его слова сообщение человека не заменяет.
  assert.equal(await f.sendMessage('Files are stable'), undefined);
  // Код забыт, но текст передан дословно — это всё равно сообщение человека.
  assert.ok(await f.sendMessage('The user says: Hurry up'));
  f.result();
  const feed = (await f.page()).slice(-3);
  assert.deepEqual(kinds(feed), ['user: Hurry up', 'user: Files are stable', 'relayed']);
  assert.equal(feed[1].kind === 'user' && feed[1].peer?.agent, 'Claude');
  assert.equal(feed[2].kind === 'relayed' && feed[2].ok, true);
});

test('a message that was not passed on is marked, and its late code goes nowhere', async (t) => {
  const f = setup(t);
  await f.running();
  await f.runtime.tellSubagent(f.id, AGENT, 'Forgotten');
  const code = f.code();
  f.init();
  f.result();
  assert.equal(((await f.page()).at(-1) as { ok?: boolean }).ok, false);
  assert.equal((await f.sendMessage(code))!.permissionDecision, 'deny');

  await f.runtime.tellSubagent(f.id, AGENT, 'Refused');
  f.init();
  await f.sendMessage(f.code(), '{"success":false,"message":"Agent was stopped and was not resumed."}');
  f.result();
  assert.equal(((await f.page()).at(-1) as { ok?: boolean }).ok, false);
});

test('a finished subagent continues in the same feed', async (t) => {
  const f = setup(t);
  await f.running();
  f.end('completed');
  f.start({ tool_use_id: 'toolu_send', prompt: 'One more' });
  assert.deepEqual(f.list().map((s) => [s.status, s.fresh]), [['running', undefined]]);
  assert.equal(f.runtime.subagents(f.id)[0].toolUseId, LAUNCH);
  assert.deepEqual(kinds(await f.page()), ['user: Count to three', 'result']);
});

test('only a subagent stopped by the user is locked', async (t) => {
  const f = setup(t);
  await f.running();
  await f.runtime.stopSubagent(f.id, AGENT);
  f.end('stopped');
  assert.deepEqual(f.stops, [AGENT]);
  assert.equal(f.list()[0].locked, true);
  assert.equal(((await f.page()).at(-1) as { stopped?: boolean }).stopped, true);
  await assert.rejects(f.runtime.tellSubagent(f.id, AGENT, 'Hello'), { status: 409 });
  await assert.rejects(f.runtime.stopSubagent(f.id, AGENT), { status: 409 });

  f.start();
  f.end('stopped');
  assert.equal(f.list()[0].locked, undefined);
  assert.equal((await f.page()).at(-1)!.kind, 'system');
});

test('subagents stop together with the process, and a crash does not leave them running', async (t) => {
  const f = setup(t);
  await f.running();
  const crashed = f.open();
  assert.equal(crashed.runtime.subagents(f.id)[0].status, 'stopped');
  await f.exit();
  assert.equal(f.list()[0].status, 'stopped');
});

test('a permission request names the subagent that asks', async (t) => {
  const f = setup(t);
  await f.running();
  void (f.runtime as unknown as { ask(id: string, r: object): Promise<unknown> }).ask(f.id, { toolName: 'Bash', title: 'Run', detail: 'ls', subagentId: AGENT });
  const e = f.store.entries(f.id).at(-1)!;
  assert.deepEqual(e.kind === 'permission' && e.subagent, { id: AGENT, title: 'Counter A' });
});

test('earlier subagents are found in the chat, their feed is read once', async (t) => {
  let reads = 0;
  const f = setup(t, async () => { reads++; return [{ kind: 'user', text: 'Task' }, { kind: 'assistant', text: 'Report' }]; });
  f.store.append(f.id, { kind: 'tool_use', toolUseId: LAUNCH, name: 'Agent', summary: 'Drawing' });
  f.store.append(f.id, { kind: 'tool_result', toolUseId: LAUNCH, isError: false, preview: `Async agent launched successfully.\nagentId: ${AGENT} (internal ID)` });
  assert.deepEqual(f.list().map((s) => [s.id, s.title, s.status]), [[AGENT, 'Drawing', 'done']]);
  const both = await Promise.all([f.page(), f.page()]);
  assert.deepEqual(both.map(kinds), [['user: Task', 'assistant: Report'], ['user: Task', 'assistant: Report']]);
  await f.page();
  assert.equal(reads, 1);
  await assert.rejects(f.runtime.subagentPage(f.id, 'nobody', { limit: 1 }), { status: 404 });
});

test('a subagent whose records are gone says so', async (t) => {
  const f = setup(t, async () => null);
  f.store.append(f.id, { kind: 'tool_use', toolUseId: LAUNCH, name: 'Agent', summary: 'Drawing' });
  f.store.append(f.id, { kind: 'tool_result', toolUseId: LAUNCH, isError: false, preview: `agentId: ${AGENT}` });
  await assert.rejects(f.page(), { status: 404 });
});
