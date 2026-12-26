/** Название чата: первые слова сразу, название от агента следом. */
import assert from 'node:assert/strict';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { loadConfig } from '../src/config.js';
import type { EngineContext, SessionOptions } from '../src/engine.js';
import { ClaudeSession } from '../src/engines/claude/index.js';
import { CodexEngine } from '../src/engines/codex/index.js';
import { chatTitle } from '../src/engines/codex/title.js';
import { ENGINES } from '../src/engines/index.js';
import { Media } from '../src/media.js';
import { Runtime } from '../src/runtime.js';
import { Store } from '../src/store.js';

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

function setup(t: TestContext, title?: (text: string) => Promise<string | undefined>) {
  const dir = mkdtempSync(join(tmpdir(), 'remote-titles-'));
  const config = loadConfig(join(dir, 'config.json'));
  config.engine = 'titles-fixture';
  config.defaultPermissionMode = 'default';
  const asked: string[] = [];
  ENGINES[config.engine] = () => ({
    id: 'titles-fixture', displayName: 'Fixture', agentName: 'Fixture', models: async () => [], permissionModes: ['default'],
    start() {
      let close!: () => void;
      return {
        done: new Promise<void>((resolve) => { close = resolve; }), close() { close(); }, send() {}, async interrupt() {},
        async setPermissionMode() {}, async setModel() {}, async setEffort() {},
        ...(title ? { title: (text: string) => { asked.push(text); return title(text); } } : {}),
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
  const project = config.projects[0].id;
  return { runtime, store, asked, chat: (name?: string) => runtime.createChat(project, name).id };
}

const LONG = 'Посмотри, пожалуйста, почему на странице оплаты после отмены заказа показывается старая сумма';

test('the first words stand until the agent names the chat, and no word is cut', async (t) => {
  let answer!: (title: string) => void;
  const s = setup(t, () => new Promise((resolve) => { answer = resolve; }));
  const id = s.chat();
  await s.runtime.send(id, LONG + '\n\nПроверь и сервер.');
  assert.equal(s.runtime.chat(id).title, 'Посмотри, пожалуйста, почему на странице оплаты после…');
  assert.equal(s.runtime.chat(id).status, 'working', 'the work does not wait for the name');
  answer(' Старая сумма\nпосле отмены заказа ');
  await settle();
  assert.equal(s.runtime.chat(id).title, 'Старая сумма после отмены заказа');
  await s.runtime.send(id, 'И ещё одно');
  assert.deepEqual(s.asked, [LONG + '\n\nПроверь и сервер.'], 'asked once, by the first message');
});

test('a name given by the person is never replaced', async (t) => {
  let answer!: (title: string) => void;
  const s = setup(t, () => new Promise((resolve) => { answer = resolve; }));
  const [renamed, named] = [s.chat(), s.chat('Оплата')];
  await s.runtime.send(renamed, 'Проверь оплату');
  s.store.update(renamed, { title: 'Моё название' });
  answer('Проверка оплаты');
  await s.runtime.send(named, 'Проверь оплату');
  await settle();
  assert.deepEqual([renamed, named].map((id) => s.runtime.chat(id).title), ['Моё название', 'Оплата']);
  assert.equal(s.asked.length, 1);
});

test('no name, an error or an older engine: the first words stay', async (t) => {
  for (const title of [async () => undefined, async () => '  ', async () => 5 as unknown as string, async () => { throw new Error('no'); }, undefined]) {
    const s = setup(t, title);
    const id = s.chat();
    await s.runtime.send(id, 'да');
    await settle();
    assert.equal(s.runtime.chat(id).title, 'да');
  }
});

test('Claude: the title comes from the SDK, an SDK without the method gives none', async () => {
  const calls: unknown[] = [];
  const claude = (q: object) => Object.assign(Object.create(ClaudeSession.prototype), { q }) as ClaudeSession;
  assert.equal(await claude({ generateSessionTitle: async (...args: unknown[]) => { calls.push(args); return 'Сумма заказа'; } }).title('текст'), 'Сумма заказа');
  assert.deepEqual(calls, [['текст', { persist: false }]], 'the files of Claude Code are not changed');
  assert.equal(await claude({ generateSessionTitle: async () => null }).title('да'), undefined);
  assert.equal(await claude({}).title('текст'), undefined);
});

/** Подставной codex app-server: отвечает на запросы и присылает готовый ответ агента. */
function codex(answer?: string) {
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  const state = { closed: false };
  const run = () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), spawnfile: 'codex', exitCode: null, kill: () => { exit(); return true; } });
    const exit = () => { if (state.closed) return; state.closed = true; child.stdout.end(); child.stderr.end(); child.emit('exit', 0, null); child.emit('close', 0, null); };
    const say = (message: object) => child.stdout.write(JSON.stringify(message) + '\n');
    child.stdin.on('finish', exit);
    child.stdin.on('data', (data: Buffer) => {
      for (const line of String(data).split('\n').filter(Boolean)) {
        const m = JSON.parse(line) as { id?: number; method: string; params: Record<string, unknown> };
        sent.push(m);
        if (m.id === undefined) continue;
        say({ id: m.id, result: m.method === 'thread/start' ? { thread: { id: 'tmp' } } : m.method === 'config/read' ? { config: { mcp_servers: { figma: { url: 'x' }, 'my-server': { command: 'y' } } } } : {} });
        if (m.method !== 'turn/start' || answer === 'silence') continue;
        if (answer === undefined) return exit();
        say({ method: 'item/completed', params: { threadId: 'tmp', item: { type: 'agentMessage', text: answer } } });
        say({ method: 'turn/completed', params: { threadId: 'tmp', turn: { id: 'x', status: 'completed' } } });
      }
    });
    return child as unknown as ChildProcessWithoutNullStreams;
  };
  return { run, sent, state };
}

test('Codex: the name is asked in a temporary read-only chat without instructions and hooks of the project', async () => {
  const c = codex('{"title":"Баг 44: не виден ответ"}');
  assert.equal(await chatTitle(c.run, process.cwd(), 'resume\nбаг 44'), 'Баг 44: не виден ответ');
  const start = c.sent.find((m) => m.method === 'thread/start')!.params;
  assert.deepEqual([start.ephemeral, start.sandbox, start.approvalPolicy, start.config], [true, 'read-only', 'never', { 'features.hooks': false, project_doc_max_bytes: 0, mcp_servers: { figma: { enabled: false }, 'my-server': { enabled: false } } }]);
  assert.match(JSON.stringify(c.sent.find((m) => m.method === 'turn/start')!.params.input), /<message>\\nresume\\nбаг 44\\n<\/message>/);
  assert.equal(c.state.closed, true, 'the process does not stay');
});

test('Codex: a chat asks for its name itself, and does not wait for a silent model longer than 30 seconds', async (t) => {
  const ask = (c: ReturnType<typeof codex>) => {
    const engine = new CodexEngine({} as EngineContext, c.run);
    return (engine.start({ cwd: process.cwd(), sessionId: 's', resume: false, permissionMode: 'default', events: { log() {} } } as unknown as SessionOptions)).title!('Проверь оплату');
  };
  assert.equal(await ask(codex('{"title":"Проверка оплаты"}')), 'Проверка оплаты');
  const c = codex('silence');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const title = chatTitle(c.run, process.cwd(), 'текст');
  while (!c.sent.some((m) => m.method === 'turn/start')) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(30_000);
  assert.equal(await title, undefined);
  assert.equal(c.state.closed, true);
});

test('Codex: a process that dies gives no name', async () => {
  const c = codex();
  assert.equal(await chatTitle(c.run, process.cwd(), 'текст').catch(() => undefined), undefined);
});
