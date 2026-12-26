import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { CodexEngine } from '../src/engines/codex/index.js';
import { compactAt } from '../src/engines/codex/window.js';
import type { Launch } from '../src/engines/codex/rpc.js';
import type { PermissionReply, SessionEvents, TurnResult } from '../src/engine.js';
import type { Entry } from '../src/store.js';

// Дочерний процесс отражает строки в обе стороны через IPC. Родитель играет роль
// app-server, чтобы проверять реальные каналы stdin/stdout без аккаунта и запросов к модели.
function peer(t: TestContext) {
  const child = spawn(process.execPath, ['-e', `
    process.on('message', m => process.stdout.write(JSON.stringify(m) + '\\n'));
    require('node:readline').createInterface({input: process.stdin})
      .on('line', l => process.send(JSON.parse(l))).on('close', () => process.exit(0));
  `], { stdio: ['pipe', 'pipe', 'pipe', 'ipc'], windowsHide: true });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const messages: { id: number; method: string; params: Record<string, unknown>; result?: unknown; error?: unknown }[] = [];
  let wake: (() => void) | undefined;
  child.on('message', (m: typeof messages[number]) => { messages.push(m); wake?.(); });
  const send = (msg: object) => child.send(msg);
  async function next(method?: string) {
    if (!messages.length) await new Promise<void>((resolve) => { wake = resolve; });
    const m = messages.shift()!;
    if (method) assert.equal(m.method, method);
    return m;
  }
  async function init() {
    const { id } = await next('initialize');
    send({ id, result: {} });
    await next('initialized');
  }
  const engine = new CodexEngine({ anyProjectDir: () => undefined, saveImage: () => undefined }, () => child as ReturnType<Launch>);
  return { engine, next, send, init, messages, child };
}

function session(t: TestContext, resume = false, ask?: SessionEvents['ask'], fullAuto = false, fullAccess = false) {
  const p = peer(t);
  const history: Entry[] = [];
  const deltas: string[] = [];
  const ends: (TurnResult & { queued?: boolean })[] = [];
  const ids: string[] = [];
  const targetsAtStart: (string | undefined)[] = [];
  const contexts: Parameters<SessionEvents['context']>[0][] = [];
  const counts = { turnStart: 0, messageRead: 0, steerRead: 0 };
  const s = p.engine.start({
    cwd: process.cwd(), sessionId: 'old', resume, fullAuto, fullAccess, permissionMode: 'default', effort: 'medium',
    events: {
      started: (info) => { ids.push(info.sessionId); targetsAtStart.push(s.steerTarget); },
      entry: (e) => history.push(e),
      delta: (text) => deltas.push(text),
      turnEnd: (r, queued) => ends.push({ ...r, queued }),
      ask: ask ?? (async () => ({ decision: 'deny', always: false })),
      activity() {}, model() {}, log() {}, context(summary) { contexts.push(summary); },
      turnStart() { counts.turnStart++; }, messageRead() { counts.messageRead++; }, steerRead() { counts.steerRead++; }, turnDropped() {}, background() {},
    },
  });
  t.after(() => s.close(0));
  const threadId = resume ? 'old' : 'new';
  async function open() {
    await p.init();
    const read = await p.next('config/read');
    p.send({ id: read.id, result: { config: {} } });
    const m = await p.next(resume ? 'thread/resume' : 'thread/start');
    assert.equal(m.params.cwd, process.cwd());
    assert.equal(m.params.sandbox, fullAuto && fullAccess ? 'danger-full-access' : fullAuto ? 'workspace-write' : 'read-only');
    assert.equal(m.params.approvalPolicy, fullAuto ? 'never' : 'on-request');
    assert.equal(m.params.approvalsReviewer, 'user');
    assert.equal(m.params.threadId, resume ? threadId : undefined);
    p.send({ id: m.id, result: { thread: { id: threadId }, model: 'test-model', reasoningEffort: 'low' } });
  }
  async function start(id: string) {
    const m = await p.next('turn/start');
    assert.equal(m.params.threadId, threadId);
    p.send({ id: m.id, result: { turn: { id } } });
    return m.params;
  }
  function event(method: string, params: object, id?: number) {
    p.send({ method, id, params: { threadId, ...params } });
  }
  return { ...p, s, history, deltas, ends, ids, targetsAtStart, contexts, counts, open, start, event };
}

const timeout = { timeout: 5000 };

test('порог сжатия учитывает доступное окно и явную настройку', () => {
  const model = { slug: 'fixture', max_context_window: 872000, effective_context_window_percent: 95 };
  const cfg = { model_context_window: 1000000 };
  assert.equal(compactAt(828400, model, cfg), 784800);
  assert.equal(compactAt(828400, model, { ...cfg, model_auto_compact_token_limit: 300000 }), 300000);
  assert.equal(compactAt(828400, model, { ...cfg, model_auto_compact_token_limit: 999999 }), 784800);
  assert.equal(compactAt(828400, model, { ...cfg, model_auto_compact_token_limit_scope: 'body_after_prefix' }), undefined);
  assert.equal(compactAt(200000, model, cfg), undefined);
  assert.equal(compactAt(828400, undefined, cfg), undefined);
});

test('смена настроек между ходами затрагивает уже поставленное в очередь сообщение', timeout, async t => {
  const p = session(t);
  p.s.send('first', []);
  p.s.send('next', []);
  await p.open();
  const first = await p.start('a');
  assert.equal(first.approvalPolicy, 'on-request');
  p.s.configureNextTurn({ permissionMode: 'default', effort: 'high', fullAuto: true, fullAccess: true });
  p.event('turn/completed', { turn: { id: 'a', status: 'completed' } });
  const second = await p.start('b');
  assert.equal(second.effort, 'high');
  assert.equal(second.approvalPolicy, 'never');
  assert.deepEqual(second.sandboxPolicy, { type: 'dangerFullAccess' });
  p.s.close(0);
});

test('Fast меняется на границе хода независимо от усилия', timeout, async t => {
  const p = session(t);
  p.s.send('first', []);
  p.s.send('next', []);
  p.s.send('last', []);
  await p.open();
  const first = await p.start('a');
  assert.equal(Object.hasOwn(first, 'serviceTierForTurn'), false);
  p.s.configureNextTurn({ permissionMode: 'default', effort: 'high', fast: true });
  p.event('turn/completed', { turn: { id: 'a', status: 'completed' } });
  const second = await p.start('b');
  assert.equal(second.serviceTierForTurn, 'priority');
  assert.equal(second.effort, 'high');
  p.s.configureNextTurn({ permissionMode: 'default', effort: 'high', fast: false });
  p.event('turn/completed', { turn: { id: 'b', status: 'completed' } });
  const last = await p.start('c');
  assert.equal(last.serviceTierForTurn, 'default');
  assert.equal(last.effort, 'high');
  p.s.close(0);
});

test('контекст Codex учитывает только последний замер своего хода, включая уменьшение после сжатия', timeout, async t => {
  const p = session(t);
  p.s.send('test', []);
  await p.open();
  await p.start('a');
  const usage = (totalTokens: number, modelContextWindow: number | null, turnId = 'a', threadId = 'new') =>
    p.event('thread/tokenUsage/updated', { turnId, threadId,
      tokenUsage: { total: { totalTokens: 9000000 }, last: { totalTokens }, modelContextWindow },
    });
  usage(1, 100, 'other');
  usage(2, 100, 'a', 'other');
  usage(250973, 828400);
  usage(100, 1000);
  usage(90, null);
  usage(0, 0);
  usage(0, 100);
  usage(101, 100);
  p.event('unknown/request', { turnId: 'a' }, 99);
  await p.next();
  assert.deepEqual(p.contexts.map(c => c?.percentage), [30, 10, undefined, undefined, 0, 100]);
  assert.equal(p.contexts[0]?.model, 'test-model');
  assert.equal(p.contexts[0]?.effort, 'medium');
  assert.equal(p.contexts[0]?.totalTokens, 250973);
  assert.equal(p.contexts[0]?.maxTokens, 828400);
});

for (const [name, result, expected] of [
  ['вход выполнен', { account: { type: 'chatgpt' }, requiresOpenaiAuth: true }, true],
  ['входа нет', { account: null, requiresOpenaiAuth: true }, false],
  ['свой провайдер без входа OpenAI', { account: null, requiresOpenaiAuth: false }, true],
] as const) {
  test('account/read: ' + name, timeout, async (t) => {
    const p = peer(t);
    const ready = p.engine.ready();
    await p.init();
    const ask = await p.next('account/read');
    p.send({ id: ask.id, result });
    assert.equal(await ready, expected);
  });
}

test('model/list: страницы, модель по умолчанию и неизвестные уровни', timeout, async (t) => {
  const p = peer(t);
  const models = p.engine.models();
  await p.init();
  const first = await p.next('model/list');
  p.send({ id: first.id, result: { data: [], nextCursor: 'page2' } });
  const second = await p.next('model/list');
  assert.equal(second.params.cursor, 'page2');
  p.send({ id: second.id, result: { data: [{ model: 'test', isDefault: true,
    serviceTiers: [{ id: 'priority', name: 'Fast' }],
    supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'future' }] },
    { model: 'plain', serviceTiers: [{ id: 'other' }], supportedReasoningEfforts: [] },
    { model: 'old', supportedReasoningEfforts: [{ reasoningEffort: 'persistent' }, { reasoningEffort: 'low' }] }] } });
  const result = await models;
  assert.deepEqual(result.map((m) => m.value), ['default', 'test', 'plain', 'old']);
  assert.deepEqual(result.map(m => !!m.supportsFast), [true, true, false, false]);
  assert.deepEqual(result[0].effortLevels, ['medium']);
  assert.deepEqual(result[3].effortLevels, ['low', 'persistent'], 'persistent доходит до приложения, ultra и future — нет');
});

for (const [name, result, expected] of [
  ['подписка без почты', { account: { type: 'chatgpt', planType: 'pro', email: 'someone@example.com', workspaceName: 'Work' }, requiresOpenaiAuth: true }, [true, 'ChatGPT Pro']],
  ['ключ API', { account: { type: 'apiKey' }, requiresOpenaiAuth: true }, [true, 'API key']],
  ['входа нет', { account: null, requiresOpenaiAuth: true }, [false, undefined]],
  ['свой провайдер', { account: null, requiresOpenaiAuth: false }, [true, undefined]],
] as const) {
  test('about: ' + name, timeout, async (t) => {
    const p = peer(t);
    const about = p.engine.about();
    const hello = await p.next('initialize');
    p.send({ id: hello.id, result: { userAgent: 'remotellm/0.178.0 (Windows 10; x86_64) (remotellm; 0.1.0)' } });
    await p.next('initialized');
    const ask = await p.next('account/read');
    p.send({ id: ask.id, result });
    const info = await about;
    assert.deepEqual([info.signedIn, info.account], expected);
    assert.equal(info.version, '0.178.0');
    assert.doesNotMatch(JSON.stringify(info), /example\.com|Work/, 'почта и рабочее пространство не уходят на устройства');
  });
}

test('первое сообщение ждёт запуска, очередь сохраняет порядок, итог не дублируется', timeout, async (t) => {
  const p = session(t);
  p.s.send('один', []);
  p.s.send('два', [{ type: 'image/png', data: Buffer.from('abc') }]);
  await p.open();
  const first = await p.start('a');
  assert.deepEqual(p.ids, ['new']);
  assert.equal(first.effort, 'medium');
  assert.deepEqual(first.input, [{ type: 'text', text: 'один' }]);
  assert.deepEqual(p.messages, []);
  p.event('item/agentMessage/delta', { turnId: 'a', delta: 'тест' });
  p.event('item/agentMessage/delta', { threadId: 'other', turnId: 'a', delta: 'чужой' });
  for (let i = 0; i < 2; i++) p.event('item/completed', { turnId: 'a', item: { id: 'm', type: 'agentMessage', text: 'тест' } });
  await p.s.setPermissionMode('plan');
  await p.s.setModel('new-model');
  await p.s.setEffort('persistent');
  p.event('turn/completed', { turn: { id: 'a', status: 'completed' } });
  const second = await p.start('b');
  assert.equal(second.model, 'new-model');
  assert.equal(second.effort, 'persistent');
  assert.equal(second.approvalPolicy, 'never');
  assert.deepEqual(second.input, [{ type: 'text', text: 'два' }, { type: 'image', url: 'data:image/png;base64,YWJj' }]);
  assert.deepEqual(p.deltas, ['тест']);
  assert.deepEqual(p.history, [{ kind: 'assistant', text: 'тест' }]);
  assert.equal(p.ends[0].queued, true);
  p.event('turn/completed', { turn: { id: 'a', status: 'completed' } });
  p.event('turn/completed', { turn: { id: 'b', status: 'failed', error: { message: 'test failure' } } });
  await until(() => p.ends.length === 2);
  assert.deepEqual(p.ends[1].errors, ['test failure']);
  p.s.close(1000);
  await p.s.done;
});

async function until(test: () => boolean) {
  for (let i = 0; i < 150 && !test(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(test());
}

test('продолжение, однократное подтверждение и отказ в дополнительных правах', timeout, async (t) => {
  const prompts: string[] = [];
  const p = session(t, true, async (ask) => {
    prompts.push(typeof ask.detail === 'string' ? ask.detail : ask.detail.en);
    return { decision: prompts.length === 1 ? 'allow' : 'deny', always: true };
  });
  p.s.send('продолжить', []);
  await p.open();
  const turnId = 'a';
  await p.start(turnId);
  const item = { type: 'commandExecution', id: 'tool', command: 'echo test' };
  p.event('item/started', { turnId, item });
  p.event('item/commandExecution/requestApproval', { turnId, itemId: item.id }, 3);
  assert.deepEqual(await p.next(), { id: 3, result: { decision: 'accept' } });
  p.event('item/completed', { turnId, item: { ...item, exitCode: 0, aggregatedOutput: 'test' } });
  const edit = { id: 'edit', type: 'fileChange', changes: [{ path: 'example', diff: '+line' }] };
  p.event('item/started', { turnId, item: edit });
  p.event('item/fileChange/requestApproval', { turnId, itemId: edit.id }, 4);
  assert.deepEqual(await p.next(), { id: 4, result: { decision: 'decline' } });
  assert.deepEqual(prompts, ['echo test', 'example\n+line']);
  assert.deepEqual(p.history.map((e) => e.kind), ['tool_use', 'tool_result', 'tool_use']);
  p.event('item/permissions/requestApproval', { turnId }, 5);
  assert.deepEqual(await p.next(), { id: 5, result: { permissions: {} } });
  p.event('unknown/request', { turnId }, 6);
  assert.ok((await p.next()).error);
  p.s.close(1000);
  await p.s.done;
});

test('стоп до инициализации отменяет очередь и не запускает ход', timeout, async (t) => {
  const p = session(t);
  p.s.send('не запускать', []);
  await p.s.interrupt();
  await p.open();
  p.s.send('новый ход', []);
  const params = await p.start('next');
  assert.equal(p.ends[0].subtype, 'interrupted');
  assert.deepEqual(params.input, [{ type: 'text', text: 'новый ход' }]);
  p.s.close(1000);
  await p.s.done;
});

test('остановка во время согласования снимает запрос и не запускает очередь', timeout, async (t) => {
  let signal: AbortSignal | undefined;
  const p = session(t, false, (_, s) => new Promise<PermissionReply>((resolve) => {
    signal = s;
    s?.addEventListener('abort', () => resolve({ decision: 'deny', always: false }));
  }));
  p.s.send('тест', []);
  p.s.send('очередь', []);
  await p.open();
  await p.start('a');
  p.event('item/commandExecution/requestApproval', { turnId: 'a', command: 'echo test' }, 100);
  await until(() => !!signal);
  await p.s.interrupt();
  const stop = await p.next('turn/interrupt');
  assert.deepEqual(stop.params, { threadId: 'new', turnId: 'a' });
  p.send({ id: stop.id, result: {} });
  p.event('turn/completed', { turn: { id: 'a', status: 'interrupted' } });
  await until(() => p.ends.length === 1);
  assert.ok(signal?.aborted);
  assert.equal(p.ends[0].queued, false);
  assert.deepEqual(p.messages, []);
  p.s.close(1000);
  await p.s.done;
});

test('стоп до turn/started ждёт, пока ход станет активным', timeout, async (t) => {
  const p = session(t);
  p.s.send('тест', []);
  await p.open();
  await p.start('a');
  // Ответ на turn/start уже обработан, но Codex ещё не начал ход.
  await new Promise((resolve) => setTimeout(resolve, 50));
  await p.s.interrupt();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(p.messages, [], 'turn/interrupt до turn/started Codex отклоняет');
  p.event('turn/started', { turn: { id: 'a', status: 'inProgress' } });
  const stop = await p.next('turn/interrupt');
  assert.deepEqual(stop.params, { threadId: 'new', turnId: 'a' });
  p.send({ id: stop.id, result: {} });
  // Повторный «Стоп» и следующие события не шлют второй turn/interrupt.
  await p.s.interrupt();
  p.event('item/agentMessage/delta', { turnId: 'a', delta: 'x' });
  p.event('turn/completed', { turn: { id: 'a', status: 'interrupted' } });
  await until(() => p.ends.length === 1);
  assert.equal(p.ends[0].subtype, 'interrupted');
  assert.deepEqual(p.messages, []);
  p.s.close(1000);
  await p.s.done;
});

test('ход, завершённый до «Стоп», не получает turn/interrupt', timeout, async (t) => {
  const p = session(t);
  p.s.send('тест', []);
  await p.open();
  await p.start('a');
  await new Promise((resolve) => setTimeout(resolve, 50));
  await p.s.interrupt();
  p.event('turn/completed', { turn: { id: 'a', status: 'completed' } });
  await until(() => p.ends.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(p.messages, []);
  p.s.close(1000);
  await p.s.done;
});

test('отсутствие CLI завершает сессию с ошибкой', timeout, async () => {
  const run: Launch = (cwd) => spawn('missing-remotellm-codex-binary', [], { cwd, stdio: 'pipe' });
  const engine = new CodexEngine({ anyProjectDir: () => undefined, saveImage: () => undefined }, run);
  await assert.rejects(engine.models(), /Codex CLI/);
});

test('steer targets one active turn and never enters the queue', timeout, async (t) => {
  const p = session(t);
  p.s.send('first', []);
  const key = p.s.steerTarget!;
  await p.open();
  await p.start('a');
  assert.ok(key);
  assert.deepEqual(p.targetsAtStart, [key]);
  // Дождаться обработки ответа turn/start через следующее уведомление.
  p.event('item/agentMessage/delta', { turnId: 'a', delta: 'ready' });
  for (let i = 0; i < 100 && !p.deltas.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(p.deltas, ['ready']);
  p.s.send('second', []);
  const ack = p.s.steer(key, 'change', []);
  const m = await p.next('turn/steer');
  const { clientUserMessageId, ...params } = m.params;
  assert.ok(clientUserMessageId);
  assert.deepEqual(params, {
    threadId: 'new', expectedTurnId: 'a', input: [{ type: 'text', text: 'change' }],
  });
  p.send({ id: m.id, result: { turnId: 'a' } });
  assert.equal(await ack, true);
  p.event('turn/completed', { turn: { id: 'a', status: 'completed' } });
  const second = await p.start('b');
  assert.deepEqual(second.input, [{ type: 'text', text: 'second' }]);
  assert.notEqual(p.s.steerTarget, key);
  assert.equal(await p.s.steer(key, 'late', []), false);
  assert.equal(p.messages.length, 0);
});

/** Сообщение в ходе, как его присылает Codex: clientId — метка отправителя. */
const userMessage = (turnId: string, text: string, clientId: unknown) =>
  ({ turnId, item: { id: 'u-' + text, type: 'userMessage', clientId, content: [{ type: 'text', text, text_elements: [] }] } });

test('ход, начатый другой программой, виден целиком, спрашивает разрешение и держит очередь', timeout, async t => {
  const asked: string[] = [];
  const p = session(t, false, async (ask) => {
    asked.push(typeof ask.detail === 'string' ? ask.detail : ask.detail.en);
    return { decision: 'allow', always: false };
  });
  p.s.send('first', []);
  await p.open();
  const first = await p.start('a');
  for (const m of ['item/started', 'item/completed']) p.event(m, userMessage('a', 'first', first.clientUserMessageId));
  p.event('turn/completed', { turn: { id: 'a', status: 'completed' } });
  await until(() => p.ends.length === 1);
  assert.equal(p.s.steerTarget, undefined);
  assert.equal(p.history.length, 0, 'своё сообщение уже в ленте, Codex повторяет его');

  p.event('turn/started', { turn: { id: 'x', status: 'inProgress' } });
  for (const m of ['item/started', 'item/completed']) p.event(m, userMessage('x', 'outside', 'another-program'));
  const item = { type: 'commandExecution', id: 'tool', command: 'echo test' };
  p.event('item/started', { turnId: 'x', item });
  p.event('item/commandExecution/requestApproval', { turnId: 'x', itemId: item.id }, 7);
  assert.deepEqual(await p.next(), { id: 7, result: { decision: 'accept' } });
  assert.deepEqual(asked, ['echo test']);
  assert.equal(p.counts.turnStart, 1, 'обёртка узнала о ходе: статус, простой, кнопка «Стоп»');
  assert.ok(p.s.steerTarget);

  // Пока идёт чужой ход, сообщение человека ждёт.
  p.s.send('second', []);
  p.event('item/completed', { turnId: 'x', item: { id: 'm', type: 'agentMessage', text: 'answer' } });
  await until(() => p.history.some(e => e.kind === 'assistant'));
  assert.deepEqual(p.messages, []);
  p.event('turn/completed', { turn: { id: 'x', status: 'completed' } });
  const second = await p.start('b');
  assert.deepEqual(second.input, [{ type: 'text', text: 'second' }]);
  assert.equal(p.ends[1].queued, true);
  assert.deepEqual(p.history.map(e => e.kind), ['system', 'user', 'tool_use', 'assistant']);
  assert.equal((p.history[1] as { text: string }).text, 'outside');
});

test('«Стоп» останавливает ход, начатый другой программой', timeout, async t => {
  const p = session(t);
  p.s.send('first', []);
  await p.open();
  await p.start('a');
  p.event('turn/completed', { turn: { id: 'a', status: 'completed' } });
  p.event('turn/started', { turn: { id: 'x', status: 'inProgress' } });
  await until(() => p.counts.turnStart === 1);
  await p.s.interrupt();
  const stop = await p.next('turn/interrupt');
  assert.deepEqual(stop.params, { threadId: 'new', turnId: 'x' });
  p.send({ id: stop.id, result: {} });
  p.event('turn/completed', { turn: { id: 'x', status: 'interrupted' } });
  await until(() => p.ends.length === 2);
  assert.equal(p.ends[1].subtype, 'interrupted');
});

test('Codex добавил сообщение человека в чужой ход: оба видны по разу, итог один', timeout, async t => {
  const p = session(t);
  p.s.send('mine', []);
  await p.open();
  const m = await p.next('turn/start');
  p.event('turn/started', { turn: { id: 'x', status: 'inProgress' } });
  p.send({ id: m.id, result: { turn: { id: 'x' } } });
  p.event('item/completed', userMessage('x', 'outside', 'another-program'));
  p.event('item/completed', { turnId: 'x', item: { id: 'm1', type: 'agentMessage', text: 'to outside' } });
  p.event('item/completed', userMessage('x', 'mine', m.params.clientUserMessageId));
  p.event('item/completed', { turnId: 'x', item: { id: 'm2', type: 'agentMessage', text: 'to mine' } });
  p.event('turn/completed', { turn: { id: 'x', status: 'completed' } });
  await until(() => p.ends.length === 1);
  assert.deepEqual(p.history.map(e => e.kind), ['system', 'user', 'assistant', 'assistant']);
  assert.equal(p.ends[0].queued, false);
  assert.deepEqual(p.messages, [], 'сообщение не отправлено второй раз');
});

test('чужой ход закончился до ответа на turn/start: наш ход не потерян', timeout, async t => {
  const p = session(t);
  p.s.send('mine', []);
  await p.open();
  const m = await p.next('turn/start');
  p.event('turn/started', { turn: { id: 'x', status: 'inProgress' } });
  p.event('item/completed', userMessage('x', 'outside', 'another-program'));
  p.event('turn/completed', { turn: { id: 'x', status: 'completed' } });
  p.send({ id: m.id, result: { turn: { id: 'b' } } });
  await until(() => p.ends.length === 1);
  assert.equal(p.ends[0].queued, true, 'чат остаётся в работе');
  p.event('turn/started', { turn: { id: 'b', status: 'inProgress' } });
  p.event('item/completed', userMessage('b', 'mine', m.params.clientUserMessageId));
  p.event('item/completed', { turnId: 'b', item: { id: 'm', type: 'agentMessage', text: 'to mine' } });
  p.event('turn/completed', { turn: { id: 'b', status: 'completed' } });
  await until(() => p.ends.length === 2);
  assert.deepEqual(p.history.map(e => e.kind), ['system', 'user', 'assistant']);
  assert.equal(p.counts.turnStart, 0);
});

test('права, выбранные во время хода, Codex получает до чужого хода, который ждёт', timeout, async t => {
  const p = session(t, false, undefined, true, true);
  const plan = { permissionMode: 'plan' as const, fullAuto: false, fullAccess: false };
  assert.equal(p.s.opening, true);
  p.s.send('mine', []);
  p.s.configureNextTurn(plan);
  await p.init();
  p.send({ id: (await p.next('config/read')).id, result: { config: {} } });
  const opened = await p.next('thread/start');
  assert.deepEqual([opened.params.sandbox, opened.params.approvalPolicy], ['read-only', 'never'], 'чужое сообщение начнётся вместе с открытием');
  p.send({ id: opened.id, result: { thread: { id: 'new' }, model: 'test-model', reasoningEffort: 'low' } });
  const m = await p.start('a');
  assert.equal(p.s.opening, false);
  assert.equal((m.sandboxPolicy as { type: string }).type, 'readOnly', 'ход ещё не начат, поэтому новый режим получает и он');
  const passed = async (type: string, approvalPolicy: string) => {
    const { id, params } = await p.next('thread/settings/update');
    assert.equal(params.threadId, 'new');
    assert.equal((params.sandboxPolicy as { type: string }).type, type);
    assert.equal(params.approvalPolicy, approvalPolicy);
    p.send({ id, error: { code: -32601, message: 'unknown method' } }); // старый Codex: чат работает дальше
  };
  // turn/start ушёл, но первым может начаться чужой ход: права передаём сразу.
  p.s.nextRights(plan);
  await passed('readOnly', 'never');
  // turn/start мог записать прежние права поверх: повторяем.
  p.event('turn/started', { turn: { id: 'a', status: 'inProgress' } });
  await passed('readOnly', 'never');
  p.s.nextRights({ permissionMode: 'default', fullAuto: true, fullAccess: true });
  await passed('dangerFullAccess', 'never');
  p.s.nextRights(plan);
  await passed('readOnly', 'never');
  p.event('turn/completed', { turn: { id: 'a', status: 'completed' } });
  await until(() => p.ends.length === 1);
  assert.equal(p.ends[0].ok, true);
});

/** Наш turn/start уже отправлен, а Codex в это время ведёт чужой ход x. */
async function behindOutside(t: TestContext, ask?: SessionEvents['ask'], messageId?: string) {
  const p = session(t, false, ask);
  p.s.send('mine', [], messageId);
  await p.open();
  const m = await p.next('turn/start');
  p.event('turn/started', { turn: { id: 'x', status: 'inProgress' } });
  p.event('item/completed', userMessage('x', 'outside', 'another-program'));
  await until(() => p.history.length === 2);
  const reply = () => p.send({ id: m.id, result: { turn: { id: 'b' } } });
  const started = () => p.event('turn/started', { turn: { id: 'b', status: 'inProgress' } });
  const say = (turnId: string) => p.event('item/completed', { turnId, item: { id: 'm-' + turnId, type: 'agentMessage', text: 'answer ' + turnId } });
  const end = (id: string, status = 'completed') => p.event('turn/completed', { turn: { id, status } });
  return { ...p, m, reply, started, say, end };
}
const kinds = (p: { history: Entry[] }) => p.history.map((e) => (e.kind === 'assistant' ? e.text : e.kind));

test('ответ на turn/start обогнал конец чужого хода: у обоих ходов свой ответ и итог', timeout, async t => {
  const p = await behindOutside(t);
  p.reply();
  p.say('x');
  p.end('x');
  await until(() => p.ends.length === 1);
  assert.equal(p.ends[0].queued, true);
  p.started();
  p.say('b');
  p.end('b');
  await until(() => p.ends.length === 2);
  assert.deepEqual(kinds(p), ['system', 'user', 'answer x', 'answer b']);
});

test('оба хода закончились раньше ответа на turn/start: чат не остаётся в работе', timeout, async t => {
  const p = await behindOutside(t);
  p.end('x');
  p.started();
  p.say('b');
  p.end('b');
  p.reply();
  await until(() => p.ends.length === 2);
  assert.deepEqual(p.ends.map((e) => e.queued), [true, false]);
  assert.equal(p.s.steerTarget, undefined);
});

test('Codex отказался начать наш ход: чужой ведём до конца вместе с запросом разрешения', timeout, async t => {
  const p = await behindOutside(t, async () => ({ decision: 'allow', always: false }));
  p.send({ id: p.m.id, error: { code: -1, message: 'refused' } });
  await until(() => p.history.some((e) => e.kind === 'error'));
  assert.equal(p.ends.length, 0);
  p.event('item/commandExecution/requestApproval', { turnId: 'x', command: 'echo test' }, 9);
  assert.deepEqual(await p.next(), { id: 9, result: { decision: 'accept' } });
  p.say('x');
  p.end('x');
  await until(() => p.ends.length === 1);
  assert.deepEqual(kinds(p), ['system', 'user', 'error', 'answer x']);
});

test('письмо агента и чужой ход: ответ чужого хода отправителю не уходит', timeout, async t => {
  const ok = await behindOutside(t, undefined, 'm1');
  ok.reply();
  ok.end('x');
  ok.started();
  ok.end('b');
  await until(() => ok.ends.length === 2);
  assert.deepEqual(ok.ends.map((e) => e.messageId), [undefined, 'm1']);
  const refused = await behindOutside(t, undefined, 'm2');
  refused.send({ id: refused.m.id, error: { code: -1, message: 'refused' } });
  await until(() => refused.ends.length === 1);
  assert.deepEqual([refused.ends[0].messageId, refused.ends[0].ok, refused.ends[0].queued], ['m2', false, true]);
  refused.end('x');
  await until(() => refused.ends.length === 2);
  assert.equal(refused.ends[1].messageId, undefined);
});

test('«Стоп» и отказ начать ход по письму: итог один, остановка', timeout, async t => {
  const p = await behindOutside(t, undefined, 'm1');
  await p.s.interrupt();
  const stop = await p.next('turn/interrupt');
  p.send({ id: p.m.id, error: { code: -1, message: 'refused' } });
  p.send({ id: stop.id, result: {} });
  p.end('x', 'interrupted');
  await until(() => p.ends.length === 1);
  assert.equal(p.ends[0].subtype, 'interrupted');
  assert.deepEqual(kinds(p), ['system', 'user']);
});

test('Codex сообщает, когда берётся за наше сообщение и когда читает уточнение', timeout, async t => {
  const p = await behindOutside(t);
  p.send({ id: p.m.id, result: { turn: { id: 'x' } } });
  p.say('x');
  await until(() => p.history.length === 3);
  const accepted = p.s.steer(p.s.steerTarget!, 'clarify', []);
  const steer = await p.next('turn/steer');
  p.send({ id: steer.id, result: { turnId: 'x' } });
  assert.equal(await accepted, true);
  assert.equal(p.counts.messageRead, 0);
  p.event('item/completed', userMessage('x', 'mine', p.m.params.clientUserMessageId));
  await until(() => p.counts.messageRead === 1);
  assert.equal(p.counts.steerRead, 0, 'взято, но не прочитано');
  p.event('item/completed', userMessage('x', 'clarify', steer.params.clientUserMessageId));
  p.end('x');
  await until(() => p.ends.length === 1);
  assert.deepEqual([p.counts.messageRead, p.counts.steerRead], [1, 1]);
  assert.equal(p.history.length, 3, 'своих сообщений в ленте второй раз нет');
});

test('«Стоп» между чужим ходом и своим останавливает оба, итог один', timeout, async t => {
  const p = await behindOutside(t);
  await p.s.interrupt();
  const first = await p.next('turn/interrupt');
  assert.equal(first.params.turnId, 'x');
  p.end('x', 'interrupted');
  // Ход уже закончен: отказ в остановке не должен ронять сессию.
  p.send({ id: first.id, error: { code: -1, message: 'no active turn to interrupt' } });
  p.reply();
  p.started();
  const second = await p.next('turn/interrupt');
  assert.equal(second.params.turnId, 'b');
  p.send({ id: second.id, result: {} });
  p.end('b', 'interrupted');
  await until(() => p.ends.length === 1);
  assert.equal(p.ends[0].subtype, 'interrupted');
  assert.deepEqual(p.messages, []);
});

test('«Стоп» в последний момент хода не обрывает сессию', timeout, async t => {
  const p = session(t);
  p.s.send('first', []);
  await p.open();
  await p.start('a');
  p.event('item/agentMessage/delta', { turnId: 'a', delta: 'done' });
  await until(() => p.deltas.length === 1);
  await p.s.interrupt();
  const stop = await p.next('turn/interrupt');
  p.send({ id: stop.id, error: { code: -1, message: 'no active turn to interrupt' } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  p.event('turn/completed', { turn: { id: 'a', status: 'completed' } });
  await until(() => p.ends.length === 1);
  p.s.send('second', []);
  assert.deepEqual((await p.start('b')).input, [{ type: 'text', text: 'second' }]);
});

test('сообщение без метки отправителя не показываем: старый CLI её не присылает', timeout, async t => {
  const p = session(t);
  p.s.send('mine', []);
  await p.open();
  await p.start('a');
  p.event('item/completed', userMessage('a', 'mine', null));
  p.event('item/completed', userMessage('a', 'mine', undefined));
  p.event('turn/completed', { turn: { id: 'a', status: 'completed' } });
  await until(() => p.ends.length === 1);
  assert.deepEqual(p.history, []);
});

test('режим «Авто» ограничен проектом, не выдаёт дополнительные права и допускает остановку', timeout, async t => {
  const p = session(t, true, async () => assert.fail('unexpected prompt'), true);
  p.s.send('test', []);
  await p.open();
  const turn = await p.start('a');
  assert.equal(turn.approvalPolicy, 'never');
  assert.deepEqual(turn.sandboxPolicy, {
    type: 'workspaceWrite', networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true,
  });
  p.event('item/commandExecution/requestApproval', { turnId: 'a', command: 'test' }, 100);
  assert.deepEqual(await p.next(), { id: 100, result: { decision: 'decline' } });
  p.event('item/permissions/requestApproval', { turnId: 'a' }, 101);
  assert.deepEqual(await p.next(), { id: 101, result: { permissions: {} } });
  assert.equal(p.history.filter(e => e.kind === 'system').length, 2);
  await p.s.interrupt();
  const stop = await p.next('turn/interrupt');
  assert.equal(stop.params.turnId, 'a');
  p.send({ id: stop.id, result: {} });
  p.s.close(0);
});

test('full access is explicit for new and resumed sessions', timeout, async t => {
  for (const resume of [false, true]) {
    const p = session(t, resume, undefined, true, true);
    p.s.send('fixture', []);
    await p.open();
    const turn = await p.start('a');
    assert.deepEqual(turn.sandboxPolicy, { type: 'dangerFullAccess' });
    assert.equal(turn.approvalPolicy, 'never');
    p.s.close(0);
  }
});

test('события хуков сессии и хода не содержат вывод и не переходят между чатами', timeout, async t => {
  const p = session(t);
  const run = { id: 'a', status: 'running', statusMessage: 'Demo', eventName: 'userPromptSubmit',
    entries: [{ kind: 'context', text: 'private-output' }, { kind: 'error', text: 'private-error' },
      { kind: 'context', text: 'private-context' }, { kind: 'private-kind' }, { kind: '__proto__' }],
    sourcePath: 'private-path', handlerType: 'command', command: 'private-command', scope: 'turn',
    executionMode: 'sync', source: 'project', startedAt: 1800000000000 };
  p.event('hook/started', { turnId: null, run });
  p.s.send('test', []);
  await p.open();
  await p.start('a');
  p.event('hook/completed', { threadId: 'other', run: { ...run, status: 'failed' } });
  p.event('hook/completed', { turnId: null, run: { ...run, status: 'completed', durationMs: 42, completedAt: 1800000000042 } });
  p.event('hook/started', { turnId: 'a', run });
  p.event('hook/completed', { turnId: 'a', run: { ...run, status: 'blocked' } });
  p.event('unknown/request', { turnId: 'a' }, 99);
  await p.next();
  const hooks = p.history.filter(e => e.kind === 'hook');
  assert.deepEqual(hooks.map(h => h.status), ['running', 'completed', 'running', 'blocked']);
  assert.equal(hooks[1].durationMs, 42);
  assert.equal(hooks[0].details?.counts, undefined);
  assert.deepEqual(hooks[1].details, {
    handler: 'command', mode: 'sync', scope: 'turn', source: 'project',
    startedAt: 1800000000000, completedAt: 1800000000042, counts: { context: 2, error: 1, other: 2 },
  });
  assert.notEqual(hooks[0].runId, run.id);
  assert.equal(hooks[0].runId, hooks[1].runId);
  assert.notEqual(hooks[0].runId, hooks[2].runId);
  assert.equal(hooks[2].runId, hooks[3].runId);
  assert.ok(!JSON.stringify(hooks).includes('private-'));
  p.s.close(0);
});

test('Windows: codex.exe из npm-пакета, если в PATH только codex.cmd', async (t) => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { codexCommand } = await import('../src/engines/codex/rpc.js');
  const root = mkdtempSync(join(tmpdir(), 'rl-codex-path-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const empty = join(root, 'empty');
  const npm = join(root, 'npm');
  const standalone = join(root, 'standalone');
  const vendored = join(npm, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64',
    'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
  for (const dir of [empty, standalone, join(vendored, '..')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(npm, 'codex.cmd'), '');
  writeFileSync(vendored, '');
  writeFileSync(join(standalone, 'codex.exe'), '');

  assert.equal(codexCommand({ PATH: [empty, npm].join(';') }, 'win32', 'x64'), vendored);
  // Порядок PATH решает, как в командной строке.
  assert.equal(codexCommand({ Path: [standalone, npm].join(';') }, 'win32', 'x64'), join(standalone, 'codex.exe'));
  assert.equal(codexCommand({ PATH: [npm, standalone].join(';') }, 'win32', 'x64'), vendored);
  // Нет пакета для этой архитектуры: не останавливаемся, ищем дальше.
  assert.equal(codexCommand({ PATH: [npm, standalone].join(';') }, 'win32', 'arm64'), join(standalone, 'codex.exe'));
  assert.equal(codexCommand({ PATH: empty }, 'win32', 'x64'), 'codex.exe');
  assert.equal(codexCommand({ PATH: npm }, 'linux', 'x64'), 'codex');
});

test('codexPath из config.json: свой путь к CLI и подсказка без полного пути в ошибке', timeout, async (t) => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { loadConfig } = await import('../src/config.js');
  const { ENGINES } = await import('../src/engines/index.js');
  const dir = mkdtempSync(join(tmpdir(), 'rl-codex-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'config.json');
  writeFileSync(file, JSON.stringify({ codexPath: '   ', projects: [] }));
  assert.equal(loadConfig(file).codexPath, undefined);
  const missing = join(dir, 'нет-такого', 'codex.exe');
  writeFileSync(file, JSON.stringify({ codexPath: ` ${missing} `, projects: [] }));
  const config = loadConfig(file);
  assert.equal(config.codexPath, missing);
  const engine = ENGINES.codex({ anyProjectDir: () => dir, saveImage: () => undefined }, config);
  const err: Error = await engine.models().then(() => assert.fail('CLI не должен был запуститься'), (e) => e);
  assert.match(err.message, /codexPath/);
  assert.ok(!err.message.includes(missing), 'путь с именем пользователя не уходит в чат');
});
test('steer preserves unfinished messages across item changes and turn end', timeout, async t => {
  const p = session(t);
  p.s.send('first', []);
  await p.open();
  await p.start('a');
  const delta = (itemId: string, delta: string) => p.event('item/agentMessage/delta', {turnId: 'a', itemId, delta});
  const complete = (id: string, text: string) => p.event('item/completed', {turnId: 'a', item: {type: 'agentMessage', id, text}});
  delta('one', 'часть ');
  delta('one', '1');
  await until(() => p.deltas.length === 2);
  const ack = p.s.steer(p.s.steerTarget!, 'change', []);
  const request = await p.next('turn/steer');
  p.send({id: request.id, result: {turnId: 'a'}});
  assert.equal(await ack, true);
  p.event('item/started', {turnId: 'a', item: {type: 'agentMessage', id: 'two'}});
  delta('two', 'часть 2');
  delta('three', 'ответ');
  complete('three', 'ответ целиком');
  complete('three', 'ответ целиком');
  delta('four', 'хвост');
  p.event('turn/completed', {turn: {id: 'a', status: 'completed'}});
  await until(() => p.ends.length === 1);
  // Пометка о прерванном ответе — по-английски в text и по-русски в l10n.
  assert.deepEqual(p.history, ['часть 1', 'часть 2', 'ответ целиком', 'хвост'].map((text, i) => i === 2
    ? {kind: 'assistant', text}
    : {kind: 'assistant', text: '**Response interrupted**\n\n' + text, l10n: {ru: {text: '**Ответ прерван**\n\n' + text}}}));
});

test('steer disables instant interruption only for the RemoteLLM CLI process',
  { skip: !process.env.TEST_CODEX_STEER, timeout: 15000 }, async t => {
    const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { launch, Rpc } = await import('../src/engines/codex/rpc.js');
    const dir = mkdtempSync(join(tmpdir(), 'remote-steer-'));
    const file = join(dir, 'config.toml');
    const original = '[features]\ninstant_interrupt = true\n';
    writeFileSync(file, original);
    const before = process.env.CODEX_HOME;
    process.env.CODEX_HOME = dir;
    try {
      const rpc = new Rpc(launch(dir), () => {});
      t.after(async () => {
        rpc.close(1000);
        await rpc.done;
        rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
      });
      await rpc.initialize();
      const { config } = await rpc.call<{ config: { features: Record<string, boolean> } }>('config/read', { cwd: dir });
      assert.equal(config.features.instant_interrupt, false);
      assert.equal(readFileSync(file, 'utf8'), original);
    } finally {
      if (before === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = before;
    }
  });

test('trust refresh happens between turns and never drops the queued prompt', timeout, async t => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'hook-refresh-'));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const p = session(t);
  p.s.send('first', []);
  await p.open();
  await p.start('a');
  writeFileSync(join(home, 'config.toml'), '[hooks.state.demo]\nenabled=false\n');
  p.s.send('queued', []);
  p.event('turn/completed', { turn: { id: 'a', status: 'completed' } });
  const refresh = await p.next('config/batchWrite');
  assert.deepEqual(refresh.params, { edits: [], reloadUserConfig: true });
  assert.equal(p.ends[0].queued, true);
  p.send({ id: refresh.id, result: { status: 'ok' } });
  assert.deepEqual((await p.start('b')).input, [{ type: 'text', text: 'queued' }]);
  p.event('turn/completed', { turn: { id: 'b', status: 'completed' } });
  p.s.send('unchanged', []);
  await p.start('c');
  writeFileSync(join(home, 'hooks.json'), '{}');
  p.s.send('stop', []);
  p.event('turn/completed', { turn: { id: 'c', status: 'completed' } });
  const last = await p.next('config/batchWrite');
  await p.s.interrupt();
  p.send({ id: last.id, result: { status: 'ok' } });
  for (let i = 0; i < 50 && p.ends.length < 4; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(p.ends[3]?.subtype, 'interrupted');
  assert.equal(p.messages.length, 0);
});

test('skills/list requests the chat cwd and exposes only enabled names and descriptions', timeout, async t => {
  const p = peer(t);
  const skills = p.engine.skills(process.cwd());
  await p.init();
  const req = await p.next('skills/list');
  assert.deepEqual(req.params.cwds, [process.cwd()]);
  p.send({ id: req.id, result: { data: [{ skills: [
    { name: 'resume', description: 'Continue', path: 'private', enabled: true },
    { name: 'off', description: 'Disabled', enabled: false },
  ] }] } });
  assert.deepEqual(await skills, [{ name: 'resume', description: 'Continue' }]);
});
