import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadConfig } from '../src/config.js';
import type { AskQuestion, Engine, SessionOptions } from '../src/engine.js';
import { askQuestions, summarizeTool } from '../src/engines/claude/convert.js';
import { ENGINES } from '../src/engines/index.js';
import { Media } from '../src/media.js';
import { Runtime } from '../src/runtime.js';
import { endsWithQuestion, Store } from '../src/store.js';

/** Runtime с подставным движком: сессии запоминаются, отправленный текст складывается в sent. */
function setup(t: TestContext, extra: Partial<Engine> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'remote-runtime-'));
  const config = loadConfig(join(dir, 'config.json'));
  config.engine = extra.id ?? 'runtime-fixture';
  const original = ENGINES[config.engine];
  config.defaultPermissionMode = 'default';
  const starts: SessionOptions[] = [];
  const sent: string[] = [];
  ENGINES[config.engine] = () => ({
    id: 'runtime-fixture', displayName: 'Fixture', agentName: 'Fixture',
    models: async () => [], permissionModes: ['default'],
    start(opts) {
      starts.push(opts);
      let close!: () => void;
      return {
        done: new Promise<void>(resolve => { close = resolve; }),
        close() { close(); },
        send(text) { sent.push(text); },
        async interrupt() {},
        async setPermissionMode() {}, async setModel() {}, async setEffort() {},
      };
    },
    ...extra,
  });
  const store = new Store(dir, { onChat() {}, onEntry() {} });
  const runtime = new Runtime(config, store, new Media(dir), () => {});
  t.after(async () => {
    runtime.shutdown();
    // Закрытая сессия ещё запишет chats.json — даём ей закончить до удаления папки.
    await new Promise(resolve => setImmediate(resolve));
    if (original) ENGINES[config.engine] = original;
    else delete ENGINES[config.engine];
    rmSync(dir, { recursive: true, force: true });
  });
  return { runtime, store, starts, sent, projectId: config.projects[0].id };
}

test('a new permission mode reopens an idle Codex session, so a turn started elsewhere cannot keep the old rights', async t => {
  const modes: string[] = [];
  const { runtime, starts, sent, projectId } = setup(t, { id: 'codex', permissionModes: ['default', 'plan'], settingsBetweenTurns: true });
  const { id } = runtime.createChat(projectId);
  await runtime.send(id, 'first');
  starts[0].events.turnEnd({ ok: true, subtype: 'completed', durationMs: 1, numTurns: 1 });
  await runtime.setPermissionMode(id, 'default');
  assert.equal(runtime.isLive(id), true, 'the same mode changes nothing');
  await runtime.setPermissionMode(id, 'plan');
  assert.equal(runtime.isLive(id), false);
  await new Promise(resolve => setImmediate(resolve));
  await runtime.send(id, 'second');
  for (const s of starts) modes.push(s.permissionMode);
  assert.deepEqual(modes, ['default', 'plan']);
  assert.deepEqual(sent, ['first', 'second']);
});

test('a mode changed during a turn also reopens the session, but never cuts a turn that was waiting', async t => {
  const { runtime, starts, projectId } = setup(t, {
    id: 'codex', permissionModes: ['default', 'plan'], settingsBetweenTurns: true,
    start(opts) {
      starts.push(opts);
      let close!: () => void;
      return {
        done: new Promise<void>(resolve => { close = resolve; }), close() { close(); }, send() {}, async interrupt() {},
        configureNextTurn() {}, async setPermissionMode() {}, async setModel() {}, async setEffort() {},
      };
    },
  });
  const { id } = runtime.createChat(projectId);
  await runtime.send(id, 'first');
  const { events } = starts[0];
  const end = () => events.turnEnd({ ok: true, subtype: 'completed', durationMs: 1, numTurns: 1 });
  await runtime.setPermissionMode(id, 'plan');
  end();
  assert.equal(runtime.chat(id).permissionMode, 'plan');
  events.turnStart(); // Codex взял сообщение, которое ждало конца хода
  await new Promise(resolve => setTimeout(resolve, 1300));
  assert.equal(runtime.isLive(id), true, 'work in progress is not cut');
  await runtime.send(id, 'never started'); // встало в очередь, и «Стоп» его снял: Codex нового режима не увидел
  await runtime.interrupt(id);
  end();
  await new Promise(resolve => setTimeout(resolve, 1300));
  assert.equal(runtime.isLive(id), false);
  await runtime.send(id, 'second');
  assert.equal(starts[1].permissionMode, 'plan');
});

test('rights chosen during a turn reach the engine at once, a cancelled choice brings the old ones back', async t => {
  const rights: unknown[] = [];
  const { runtime, starts, projectId } = setup(t, {
    id: 'codex', permissionModes: ['default', 'plan'], settingsBetweenTurns: true, canFullAuto: true, canFullAccess: true,
    models: async () => [{ value: 'other', displayName: 'Other', description: '', effortLevels: [] }],
    start(opts) {
      starts.push(opts);
      let close!: () => void;
      return {
        done: new Promise<void>(resolve => { close = resolve; }), close() { close(); }, send() {}, async interrupt() {},
        configureNextTurn() {}, nextRights: r => rights.push(r), async setPermissionMode() {}, async setModel() {}, async setEffort() {},
      };
    },
  });
  const { id } = runtime.createChat(projectId);
  runtime.enableFullAuto(id, projectId, 'codex', true);
  await runtime.send(id, 'first');
  await runtime.setPermissionMode(id, 'plan');
  await runtime.setPermissionMode(id, 'plan');
  await runtime.setModel(id, 'other');
  runtime.enableFullAuto(id, projectId, 'codex', true);
  assert.deepEqual(rights, [
    { permissionMode: 'plan', fullAuto: false, fullAccess: false },
    { permissionMode: 'default', fullAuto: true, fullAccess: true },
  ]);
});

test('a mode chosen while the session is opening applies to the first turn at once', async t => {
  const next: unknown[] = [];
  const { runtime, starts, projectId } = setup(t, {
    id: 'codex', permissionModes: ['default', 'plan'], settingsBetweenTurns: true, canFullAuto: true, canFullAccess: true,
    start(opts) {
      starts.push(opts);
      return {
        opening: true, done: new Promise<void>(() => {}), close() {}, send() {}, async interrupt() {},
        configureNextTurn: s => next.push(s), nextRights: () => assert.fail('nothing runs with the old rights yet'),
        async setPermissionMode() {}, async setModel() {}, async setEffort() {},
      };
    },
  });
  const { id } = runtime.createChat(projectId);
  runtime.enableFullAuto(id, projectId, 'codex', true);
  await runtime.send(id, 'first');
  await runtime.setPermissionMode(id, 'plan');
  const { permissionMode, fullAuto, fullAccess, nextSettings } = runtime.chat(id);
  assert.deepEqual([permissionMode, fullAuto, fullAccess, nextSettings], ['plan', false, false, undefined]);
  assert.equal(next.length, 1);
  assert.equal(runtime.isLive(id), true, 'the message is not lost');
});

test('a turn the agent starts by itself keeps the chat working until it ends', async t => {
  const { runtime, starts, projectId } = setup(t);
  const { id } = runtime.createChat(projectId);
  await runtime.send(id, 'first');
  const { events } = starts[0];
  events.turnEnd({ ok: true, subtype: 'completed', durationMs: 1, numTurns: 1 });
  events.turnStart();
  assert.equal(runtime.chat(id).status, 'working');
  events.turnEnd({ ok: true, subtype: 'completed', durationMs: 1, numTurns: 1 });
  assert.equal(runtime.chat(id).status, 'idle');
});

test('Fast is rejected outside Codex without mutating model or pending settings', async t => {
  const { runtime, projectId } = setup(t);
  const { id } = runtime.createChat(projectId);
  await assert.rejects(runtime.setModel(id, undefined, true), /Fast/);
  assert.equal(runtime.chat(id).fast, undefined);
  assert.equal(runtime.chat(id).nextSettings, undefined);
});

test('Fast is opt-in per chat and cannot carry over to an unsupported model', async t => {
  const { runtime, projectId } = setup(t, {
    id: 'codex',
    models: async () => ['supported', 'plain'].map(value => ({
      value, displayName: value, description: '', effortLevels: [], supportsFast: value === 'supported',
    })),
  });
  const chat = runtime.createChat(projectId);
  const other = runtime.createChat(projectId);
  await assert.rejects(runtime.setModel(chat.id, 'plain', true), /Fast/);
  assert.equal(chat.modelChoice, undefined);
  await runtime.setModel(chat.id, 'supported', true);
  assert.equal(chat.fast, true);
  assert.equal(other.fast, undefined);
  await runtime.setModel(chat.id, 'plain');
  assert.equal(chat.fast, false);
});

test('persistent effort is accepted for Codex only', async t => {
  const codex = setup(t, { id: 'codex' });
  const { id } = codex.runtime.createChat(codex.projectId);
  await codex.runtime.setEffort(id, 'persistent');
  assert.equal(codex.runtime.chat(id).effort, 'persistent');
  const other = setup(t);
  const chat = other.runtime.createChat(other.projectId);
  await other.runtime.setEffort(chat.id, 'max');
  await assert.rejects(other.runtime.setEffort(chat.id, 'persistent'), (e: { status?: number }) => e.status === 400);
  assert.equal(other.runtime.chat(chat.id).effort, 'max', 'отказ не меняет прежний уровень');
});

test('a message sent while a permission request is open keeps the chat waiting (#4)', async t => {
  const { runtime, starts, sent, projectId } = setup(t);
  const { id } = runtime.createChat(projectId);
  await runtime.send(id, 'first');
  assert.equal(runtime.chat(id).status, 'working');

  const reply = starts[0].events.ask({ toolName: 'Bash', title: 'test', detail: 'ls' }, new AbortController().signal);
  assert.equal(runtime.chat(id).status, 'waiting');

  await runtime.send(id, 'second');
  assert.deepEqual(sent, ['first', 'second'], 'сообщение всё равно ушло агенту');
  assert.equal(runtime.chat(id).status, 'waiting', 'запрос не отвечен — статус не «Работает»');

  const [requestId] = runtime.pendingFor(id);
  runtime.answer(id, requestId, 'allow', false);
  assert.equal((await reply).decision, 'allow');
  assert.equal(runtime.chat(id).status, 'working', 'после ответа агент снова работает');
});

test('the agents window starts with the config engine and asks each engine once', async t => {
  const original = { ...ENGINES };
  const { runtime } = setup(t, { about: async () => { asked++; return { signedIn: true, loginCommand: 'x' }; } });
  let asked = 0;
  for (const id of Object.keys(original)) ENGINES[id] = () => ({ id, agentName: id, displayName: id, permissionModes: ['default'] }) as unknown as Engine;
  t.after(() => { Object.assign(ENGINES, original); });
  const [list] = await Promise.all([runtime.agentStatus(), runtime.agentStatus()]);
  assert.deepEqual(list.map(a => [a.name, a.state]), [['Fixture', 'ready'], ...Object.keys(original).map(id => [id, 'unavailable'])]);
  assert.equal(asked, 1);
});

test('a reply that ends with a question marks the chat until the next message', async t => {
  const { runtime, starts, projectId } = setup(t);
  const { id } = runtime.createChat(projectId);
  await runtime.send(id, 'go');
  const { events } = starts[0];
  const end = () => events.turnEnd({ ok: true, subtype: 'success', durationMs: 1, numTurns: 1 }, false);
  events.entry({ kind: 'assistant', text: 'Проверить тесты?' });
  events.entry({ kind: 'tool_use', toolUseId: 't', name: 'Bash', summary: 'npm test' });
  end();
  assert.equal(runtime.chat(id).asks, false, 'агент спросил и сам пошёл дальше');
  events.entry({ kind: 'assistant', text: 'Готово.\n\nВыложить?' });
  end();
  assert.equal(runtime.chat(id).status, 'idle');
  assert.equal(runtime.chat(id).unread, true);
  assert.equal(runtime.chat(id).asks, true);
  await runtime.send(id, 'да');
  assert.equal(runtime.chat(id).asks, false);
});

test('a question is found in the last paragraph only, outside code and links', () => {
  for (const text of [
    'Ship it?', 'Done.\n\n**Ставить в игру?**', 'Берём «сначала передний»?»', 'Готово.\n\nВыложить? Вместе с ним уйдёт и остальное.',
    'Какой вариант?\n- первый\n- второй',
  ]) assert.equal(endsWithQuestion(text), true, text);
  for (const text of [
    '', 'Готово.', 'Почему упало? Не хватало файла.\n\nИсправил и отправил.', 'Адрес: https://example.com/page?id=1',
    'Сделано: `a ? b : c`', 'Вот код:\n\n```ts\nconst a = b ? c : d;\n```',
  ]) assert.equal(endsWithQuestion(text), false, text);
});

test('two simultaneous imports of one session create one chat (#6)', async t => {
  let loads = 0;
  const { runtime, store, projectId } = setup(t, {
    async loadSession() {
      loads++;
      await new Promise(resolve => setTimeout(resolve, 20));
      return { title: 'Imported', entries: [{ kind: 'user', text: 'hello' }] };
    },
  });

  const [a, b] = await Promise.all([
    runtime.importSession(projectId, 'session-1'),
    runtime.importSession(projectId, 'session-1'),
  ]);
  assert.equal(loads, 2, 'оба запроса успели начать загрузку — гонка воспроизведена');
  assert.equal(a.id, b.id, 'оба получили один чат');
  assert.equal(store.list(true).filter(c => c.sessionId === 'session-1').length, 1);
  assert.equal(store.entries(a.id).filter(e => e.kind === 'user').length, 1, 'история записана один раз');

  const again = await runtime.importSession(projectId, 'session-1');
  assert.equal(again.id, a.id);
  assert.equal(loads, 2, 'повторный импорт не грузит историю заново');
});

test('a permission request remembers which tool call it is about (#5)', async t => {
  const { runtime, store, starts, projectId } = setup(t);
  const { id } = runtime.createChat(projectId);
  await runtime.send(id, 'go');
  const reply = starts[0].events.ask({ toolName: 'Bash', title: 'test', detail: 'ls', toolUseId: 'toolu_A' });
  const perm = store.entries(id).find(e => e.kind === 'permission');
  assert.equal(perm?.kind === 'permission' && perm.toolUseId, 'toolu_A');
  runtime.answer(id, runtime.pendingFor(id)[0], 'deny', false);
  assert.equal((await reply).decision, 'deny');
});

const QUESTIONS: AskQuestion[] = [
  { question: 'Какой формат?', header: 'Формат', multiSelect: false, options: [
    { label: 'Кратко', description: 'Пара строк' }, { label: 'Подробно', description: 'С примерами' }] },
  { question: 'Какие разделы?', header: 'Разделы', multiSelect: true, options: [
    { label: 'Введение', description: '' }, { label: 'Итоги', description: '' }] },
];

test('questions from the agent need an answer to each of them and keep it in history (#31)', async t => {
  const { runtime, store, starts, projectId } = setup(t);
  const { id } = runtime.createChat(projectId);
  await runtime.send(id, 'go');
  const reply = starts[0].events.ask({
    toolName: 'AskUserQuestion', title: 'Claude задаёт вопросы', detail: '', toolUseId: 'toolu_Q',
    questions: QUESTIONS, always: { rule: 'AskUserQuestion', scope: 'проект' },
  });
  const perm = store.entries(id).find(e => e.kind === 'permission');
  assert.ok(perm?.kind === 'permission');
  assert.deepEqual(perm.questions, QUESTIONS);
  assert.equal(perm.canAlways, false, 'у вопроса нет «Разрешать всегда»');
  assert.equal(runtime.chat(id).status, 'waiting');

  const [requestId] = runtime.pendingFor(id);
  const fail = (answers: Record<string, string> | undefined) =>
    assert.throws(() => runtime.answer(id, requestId, 'allow', true, undefined, answers), (e: { status?: number }) => e.status === 400);
  fail(undefined);
  fail({ 'Какой формат?': 'Кратко' });
  fail({ 'Какой формат?': 'Кратко', 'Какие разделы?': '   ' });
  fail({ 'Какой формат?': 'Кратко', 'Какие разделы?': 'Итоги', 'Чужой вопрос?': 'да' });
  fail({ 'Какой формат?': 'x'.repeat(2001), 'Какие разделы?': 'Итоги' });
  assert.deepEqual(runtime.pendingFor(id), [requestId], 'после неверных ответов вопрос ещё открыт');

  runtime.answer(id, requestId, 'allow', true, undefined, { 'Какой формат?': ' Кратко ', 'Какие разделы?': 'Введение, Итоги' });
  const r = await reply;
  assert.equal(r.decision, 'allow');
  assert.equal(r.always, false);
  assert.deepEqual(r.answers, { 'Какой формат?': 'Кратко', 'Какие разделы?': 'Введение, Итоги' });
  const saved = store.entries(id).find(e => e.kind === 'permission_answer');
  assert.deepEqual(saved?.kind === 'permission_answer' && saved.answers, r.answers);
  assert.equal(runtime.chat(id).status, 'working');
});

test('declining a question needs no answers and passes the comment on (#31)', async t => {
  const { runtime, starts, projectId } = setup(t);
  const { id } = runtime.createChat(projectId);
  await runtime.send(id, 'go');
  const reply = starts[0].events.ask({ toolName: 'AskUserQuestion', title: 'q', detail: '', questions: QUESTIONS });
  runtime.answer(id, runtime.pendingFor(id)[0], 'deny', false, 'Реши сам');
  const r = await reply;
  assert.equal(r.decision, 'deny');
  assert.equal(r.message, 'Реши сам');
  assert.equal(r.answers, undefined);
});

test('AskUserQuestion input becomes questions; unknown shapes fall back to a plain request (#31)', () => {
  const input = {
    questions: [
      { question: 'Какой формат?', header: 'Формат', multiSelect: false, options: [
        { label: 'Кратко', description: 'Пара строк', preview: '<div/>' }, { label: 'Подробно', description: 'С примерами' }] },
    ],
  };
  assert.deepEqual(askQuestions(input), [{
    question: 'Какой формат?', header: 'Формат', multiSelect: false,
    options: [{ label: 'Кратко', description: 'Пара строк' }, { label: 'Подробно', description: 'С примерами' }],
  }]);
  assert.equal(summarizeTool('AskUserQuestion', input), 'Какой формат?');
  assert.equal(askQuestions({}), undefined);
  assert.equal(askQuestions({ questions: [] }), undefined);
  assert.equal(askQuestions({ questions: [{ question: 'Без вариантов?', options: [] }] }), undefined);
  assert.equal(askQuestions({ questions: [{ question: 'Пустая подпись?', options: [{ label: '' }] }] }), undefined);
});

test('skill discovery uses the chat project, without starting a turn or offering duplicate commands', async t => {
  let cwd = '';
  const { runtime, projectId, starts } = setup(t, {
    async skills(path) {
      cwd = path;
      return ['z', 'a', 'z', 'foo\nbar', '/exit', 'plugin:skill'].map(name => ({ name, description: '' }));
    },
  });
  const chat = runtime.createChat(projectId);
  assert.deepEqual((await runtime.skills(chat.id)).map(s => s.name), ['a', 'plugin:skill', 'z']);
  assert.equal(cwd, runtime.project(projectId).path);
  assert.equal(starts.length, 0);
  await assert.rejects(runtime.skills('missing'));
});
