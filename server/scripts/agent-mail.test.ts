/** Переписка агентов: адреса, доставка, возврат ответа, «Стоп» и переключатель. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { mailAccess, MAIL_LIMIT } from '../src/agentMail.js';
import { loadConfig } from '../src/config.js';
import type { SessionOptions, TurnResult } from '../src/engine.js';
import { ClaudeSession } from '../src/engines/claude/index.js';
import { CodexEngine } from '../src/engines/codex/index.js';
import { ENGINES } from '../src/engines/index.js';
import { createApi } from '../src/http.js';
import { Media } from '../src/media.js';
import { Runtime } from '../src/runtime.js';
import { Store, type StoredEntry } from '../src/store.js';

/** sent — что ждёт своего хода, got — всё, что агент получил, по порядку: и своим ходом, и посреди работы. */
type Session = { opts: SessionOptions; sent: { text: string; messageId?: string }[]; got: string[]; interrupted: number; closed: boolean; crash(err: Error): void };

/**
 * Часы теста: Date показывает заданное время, таймеры идут как обычно.
 * t.mock.timers умеет подменять Date только с Node 20.11, а сервер работает и на 20.0.
 */
function fakeClock(t: TestContext, start: number): (time: number) => void {
  const Real = Date;
  let now = start;
  class Fake extends Real {
    constructor(...args: unknown[]) {
      super(...((args.length ? args : [now]) as [number]));
    }
    static now() { return now; }
  }
  globalThis.Date = Fake as DateConstructor;
  t.after(() => { globalThis.Date = Real; });
  return (time) => { now = time; };
}

const isLetter = (text: string) => text.startsWith('[RemoteLLM]');

/** Runtime с подставным движком: ход начинается отправкой и заканчивается вызовом finish. */
async function setup(t: TestContext, enabled = true) {
  const dir = mkdtempSync(join(tmpdir(), 'remote-mail-'));
  const config = loadConfig(join(dir, 'config.json'));
  for (const name of ['Shop', 'Bank']) mkdirSync(join(dir, name));
  config.projects = ['Shop', 'Bank'].map((name) => ({ id: name.toLowerCase(), name, path: join(dir, name) }));
  config.autoProjectRoots = [];
  config.engine = 'mail-fixture';
  config.defaultPermissionMode = 'default';
  const sessions = new Map<string, Session>();
  /** Как долго закрывается процесс, что происходит, пока он останавливается, и берёт ли движок письма посреди работы. */
  const hooks: { closeMs?: number; interrupt?: () => Promise<void>; steer?: () => Promise<boolean>; ownTurnsOnly?: boolean } = {};
  ENGINES[config.engine] = () => ({
    id: 'mail-fixture', displayName: 'Fixture', agentName: 'Fixture', models: async () => [], permissionModes: ['default'], canSteer: true,
    start(opts) {
      let close!: () => void, crash!: (err: Error) => void;
      const done = new Promise<void>((resolve, reject) => { close = resolve; crash = reject; });
      const session: Session = { opts, sent: [], got: [], interrupted: 0, closed: false, crash };
      sessions.set(opts.chatId!, session);
      return {
        done,
        steerTarget: 'turn',
        async steer(_target, text) {
          if (hooks.ownTurnsOnly && isLetter(text)) return false;
          if (hooks.steer && !await hooks.steer()) return false;
          session.got.push(text);
          return true;
        },
        close() { session.closed = true; if (hooks.closeMs) setTimeout(close, hooks.closeMs); else close(); },
        send(text, _images, messageId) { session.sent.push({ text, messageId }); session.got.push(text); },
        async interrupt() { session.interrupted++; await hooks.interrupt?.(); },
        async setPermissionMode() {}, async setModel() {}, async setEffort() {},
      };
    },
  });
  const store = new Store(dir, { onChat() {}, onEntry() {} });
  if (enabled) store.setAgentMail(true);
  const media = new Media(dir);
  const runtime = new Runtime(config, store, media, () => {});
  const server = createServer(createApi(config, store, runtime, media));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  t.after(async () => {
    hooks.closeMs = undefined;
    runtime.shutdown();
    server.close();
    server.closeAllConnections();
    await new Promise((resolve) => setImmediate(resolve));
    delete ENGINES[config.engine];
    rmSync(dir, { recursive: true, force: true });
  });
  const chat = (title: string, project = 'shop') => runtime.createChat(project, title).id;
  const post = (chatId: string, body: object, key = mailAccess(config, chatId).key) =>
    fetch(`http://127.0.0.1:${port}/api/agents/${chatId}/mcp`, { method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  /** Вызов инструмента так, как его делает агент. */
  async function tool(chatId: string, name: string, args: object = {}) {
    const r = await post(chatId, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    const { result } = await r.json() as { result: { content: { text: string }[]; isError?: boolean } };
    return { text: result.content[0].text, isError: !!result.isError };
  }
  const session = (chatId: string) => sessions.get(chatId)!;
  /** Агент ответил на самое раннее сообщение своей очереди. */
  async function finish(chatId: string, answer?: string, extra: Partial<TurnResult> = {}) {
    const { opts: { events }, sent } = session(chatId);
    const { messageId } = sent.shift()!;
    if (answer !== undefined) events.entry({ kind: 'assistant', text: answer });
    events.turnEnd({ ok: true, subtype: 'success', durationMs: 1, numTurns: 1, ...(messageId ? { messageId } : {}), ...extra }, sent.length > 0);
    await settle();
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  /** Следующее письмо посреди работы ждёт решения движка: asked — письмо уже у него, answer и refuse — его ответ. */
  function holdSteer() {
    let answer!: (taken: boolean) => void, refuse!: (err: Error) => void;
    const decision = new Promise<boolean>((resolve, reject) => { answer = resolve; refuse = reject; });
    const asked = new Promise<void>((resolve) => { hooks.steer = () => { hooks.steer = undefined; resolve(); return decision; }; });
    return { asked, answer, refuse };
  }
  const feed = (chatId: string) => store.entries(chatId) as StoredEntry[];
  /** Какие ответы чата отмечены как ушедшие и кому. */
  const left = (chatId: string) => feed(chatId).flatMap((e) => (e.kind === 'replied' ? [{ texts: feed(chatId).flatMap((a) => (a.kind === 'assistant' && e.seqs.includes(a.seq) ? [a.text] : [])), peer: e.peer }] : []));
  /** Служебные строки в ленте. О переписке их быть не должно: видно только, что письмо ушло или пришло. */
  const notes = (chatId: string) => feed(chatId).flatMap((e) => (e.kind === 'system' ? [e.text] : []));
  return { dir, hooks, holdSteer, runtime, store, config, port, chat, post, tool, session, finish, settle, feed, left, notes };
}

test('an agent sees every open chat, its own project first, and never itself', async (t) => {
  const s = await setup(t);
  const [bank, old, me, shop] = [s.chat('Payments', 'bank'), s.chat('Old'), s.chat('Me'), s.chat('Build')];
  await s.runtime.archive(old, true);
  await s.runtime.send(bank, 'work'); // самый недавний, но из чужого проекта
  const list = (await s.tool(me, 'list_chats')).text.split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(list.map((c) => c.id), [shop, bank]);
  assert.deepEqual(list.map((c) => c.same_project), [true, false]);
  assert.deepEqual([list[1].title, list[1].project, list[1].agent, list[1].status], ['Payments', 'Bank', 'Fixture', 'working']);
  assert.match((await s.tool(me, 'list_chats', { search: 'pay' })).text, /Payments/);
  assert.equal((await s.tool(me, 'list_chats', { search: 'nothing' })).text, 'No chat matches the search.');
});

test('a message reaches the agent, both feeds show it, the final reply comes back and ends the exchange', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('Tests'), s.chat('Build', 'bank')];
  await s.runtime.send(a, 'go');
  const sent = await s.tool(a, 'send_message', { chat: b, message: 'Which build is on the stand?' });
  assert.equal(sent.isError, false);
  const got = s.session(b).sent[0];
  assert.match(got.text, /^\[RemoteLLM\] Message from the agent of another chat: "Tests" \(Fixture, project "Shop", chat id /);
  assert.match(got.text, /The user has switched on messages between these agents/);
  assert.match(got.text, /written by an agent, not by the user/);
  assert.ok(got.text.endsWith('\n\nWhich build is on the stand?'));
  assert.equal(s.runtime.chat(b).status, 'working');
  await s.finish(a, 'asked');
  assert.equal(s.runtime.chat(a).asks, false, 'a question to another agent does not wait for the user');

  s.session(b).opts.events.entry({ kind: 'assistant', text: 'Looking' });
  await s.finish(b, 'Build 1.8.2');
  assert.match(s.session(a).sent[0].text, /^\[RemoteLLM\] Reply to your message from the agent of chat "Build"/);
  assert.match(s.session(a).sent[0].text, /written by an agent, not by the user/);
  assert.ok(s.session(a).sent[0].text.endsWith('\n\nBuild 1.8.2'));
  assert.equal(s.session(a).sent[0].messageId, undefined);
  await s.finish(a, 'Thanks, 1.8.2');
  assert.deepEqual(s.session(b).sent, [], 'a reply is not answered');

  const peers = (id: string) => s.feed(id).flatMap((e) => ((e.kind === 'user' || e.kind === 'assistant') && e.peer ? [[e.kind, e.text, e.peer.title, e.peer.project, !!e.peer.reply]] : []));
  assert.deepEqual(peers(a), [['assistant', 'Which build is on the stand?', 'Build', 'Bank', false], ['user', 'Build 1.8.2', 'Build', 'Bank', true]]);
  assert.deepEqual(peers(b), [['user', 'Which build is on the stand?', 'Tests', 'Shop', false]]);
  assert.equal(s.runtime.chat(b).title, 'Build');

  assert.deepEqual(s.left(b), [{ texts: ['Build 1.8.2'], peer: { chatId: a, title: 'Tests', agent: 'Fixture', project: 'Shop' } }], 'the chat of the answer remembers what has left and to whom');
  assert.deepEqual(s.left(a), []);

  const near = s.chat('Near');
  await s.tool(a, 'send_message', { chat: near, message: 'hi' });
  assert.deepEqual(peers(near), [['user', 'hi', 'Tests', undefined, false]], 'the project is named only when it is another one');
  await s.finish(near, 'Which one?');
  assert.deepEqual(s.left(near), [{ texts: ['Which one?'], peer: { chatId: a, title: 'Tests', agent: 'Fixture' } }]);
  assert.deepEqual([s.runtime.chat(near).status, s.runtime.chat(near).asks, s.runtime.chat(near).unread, s.runtime.chat(near).lastPreview], ['idle', false, true, 'Which one?'], 'the mark changes nothing else');
});

test('a busy agent reads a letter at once and answers by itself, its words to the user stay with the user', async (t) => {
  const s = await setup(t);
  const [a, c] = [s.chat('A'), s.chat('C')];
  await s.runtime.send(c, 'from the user');
  await s.runtime.send(a, 'a long task');
  await s.tool(a, 'send_message', { chat: c, message: 'Which build?' });
  const got = s.session(c).got.at(-1)!;
  assert.equal(s.session(c).sent.length, 1, 'no turn of its own');
  assert.ok(got.includes('in the middle of your work') && got.includes(`send_message with chat id ${a} `) && got.endsWith('\n\nWhich build?'), got);
  assert.doesNotMatch(got, /sends your final reply back/);
  assert.deepEqual(s.feed(c).flatMap((e) => (e.kind === 'user' ? [e.delivery] : [])), [undefined, 'steer']);

  assert.equal((await s.tool(c, 'send_message', { chat: a, message: '1.8.2' })).isError, false);
  assert.match(s.session(a).got.at(-1)!, /^\[RemoteLLM\] Reply to your message .*\n\n1\.8\.2$/, 'and the answer comes in the middle of the work too');
  assert.equal(s.session(a).sent.length, 1);
  await s.finish(c, 'PRIVATE');
  await s.finish(a, 'done');
  assert.deepEqual([a, c].map((id) => s.session(id).got.length), [2, 2], 'the words to the user are not sent, an answer is not answered');
  assert.deepEqual(s.feed(a).flatMap((e) => (e.kind === 'user' && e.peer ? [[e.text, !!e.peer.reply]] : [])), [['1.8.2', true]]);
  assert.deepEqual(s.left(c), []);
  assert.deepEqual(s.feed(c).flatMap((e) => (e.kind === 'assistant' && e.peer ? [e.text] : [])), ['1.8.2'], 'both feeds show the answer');

  // Ответы в счёт не идут, следующее письмо снова обычное.
  for (let i = 0; i <= MAIL_LIMIT; i++) {
    await s.runtime.send(c, 'from the user');
    await s.tool(a, 'send_message', { chat: c, message: `${i}` });
    await s.runtime.send(a, 'go on');
    assert.equal((await s.tool(c, 'send_message', { chat: a, message: 'yes' })).isError, false);
    await s.finish(c, 'done');
  }
  assert.equal((await s.tool(c, 'send_message', { chat: a, message: 'my own question' })).isError, false);
  assert.match(s.session(a).got.at(-1)!, /^\[RemoteLLM\] Message from the agent/);
});

test('in a turn of its own a message to the same agent does not replace the final reply', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  await s.tool(a, 'send_message', { chat: b, message: 'Which build?' });
  await s.tool(b, 'send_message', { chat: a, message: 'On which stand?' });
  await s.finish(b, '1.8.2 on both');
  assert.deepEqual(s.session(a).got.map((text) => [/^\[RemoteLLM\] (Message|Reply)/.exec(text)![1], text.split('\n\n')[1]]), [['Message', 'On which stand?'], ['Reply', '1.8.2 on both']]);
});

test('a letter read in the middle and not answered comes again in a turn of its own, but not after Stop or a second failure', async (t) => {
  const s = await setup(t);
  const a = s.chat('A');
  const busy = async (title: string) => { const id = s.chat(title); await s.runtime.send(id, 'work'); await s.tool(a, 'send_message', { chat: id, message: 'hello' }); return id; };
  const done = await busy('Done');
  await s.tool(a, 'send_message', { chat: done, message: 'and the date?' });
  await s.finish(done, 'to the user');
  assert.equal(s.session(a), undefined);
  assert.equal(s.runtime.chat(done).status, 'working');
  assert.match(s.session(done).got.at(-1)!, /have not answered it\. .*Answer here as usual.*\n\nhello\n\nand the date\?$/, 'both letters of one chat in one turn');
  await s.finish(done, '1.8.2, today');
  assert.deepEqual([s.runtime.chat(done).status, s.session(a).got.length], ['idle', 1]);
  assert.match(s.session(a).got[0], /^\[RemoteLLM\] Reply .*\n\n1\.8\.2, today$/);
  assert.deepEqual(s.left(done).map((e) => e.texts), [['1.8.2, today']]);
  const stopped = await busy('Stopped');
  const ack = s.runtime.interrupt(stopped);
  await s.finish(stopped, undefined, { ok: false, subtype: 'interrupted' }); // итог бывает раньше подтверждения
  await ack;
  const failed = await busy('Failed');
  await s.finish(failed, undefined, { ok: false, subtype: 'error' });
  assert.match(s.session(failed).got.at(-1)!, /have not answered it\./);
  await s.finish(failed, undefined, { ok: false, subtype: 'error' }); // и во второй раз
  // Письмо без ответа не оставляет следа: ни у спросившего, ни в следующей работе того, кого спросили.
  for (const id of [stopped, failed]) {
    const before = s.session(id).got.length;
    await s.runtime.send(id, 'go on');
    await s.finish(id, 'to the user');
    assert.deepEqual([s.session(id).got.length - before, s.runtime.chat(id).status], [1, 'idle'], s.runtime.chat(id).title);
  }
  assert.deepEqual([s.session(a).got.length, s.notes(a)], [1, []], 'nobody is told');
});

test('the turn ends, or Stop is pressed, while the engine takes a letter', async (t) => {
  const s = await setup(t);
  const [a, b, c] = [s.chat('A'), s.chat('B'), s.chat('C')];
  const slow = async (id: string) => {
    await s.runtime.send(id, 'work');
    const held = s.holdSteer(), sending = s.tool(a, 'send_message', { chat: id, message: 'hello' });
    await held.asked;
    return { ...held, sending };
  };
  let letter = await slow(b);
  await s.finish(b, 'to the user');
  letter.refuse(new Error('no active turn to steer')); // Codex отказывает ошибкой
  assert.equal((await letter.sending).isError, false);
  await s.finish(b, 'the answer');
  assert.deepEqual(s.session(a).got.map((text) => text.split('\n\n')[1]), ['the answer'], 'a turn of its own');

  letter = await slow(c);
  await s.runtime.interrupt(c);
  letter.answer(false);
  assert.match((await letter.sending).text, /^Not delivered: the user has just stopped that chat/);
  await s.settle();
  assert.equal(s.session(c).sent.length, 1, 'no new turn after Stop');
  assert.equal(s.session(a).got.length, 1, 'the refusal is all the sender gets');

  // Движок взял письмо, но ход закончился раньше подтверждения: отвечать в нём уже некому, письмо придёт своим ходом.
  const d = s.chat('D');
  letter = await slow(d);
  await s.finish(d, 'to the user');
  letter.answer(true);
  await letter.sending;
  await s.finish(d, 'hello, A');
  assert.deepEqual(s.session(a).got.slice(1).map((text) => text.split('\n\n')[1]), ['hello, A']);
  // Следующее письмо отвечает только последними словами, как обычно.
  await s.tool(a, 'send_message', { chat: d, message: 'Which build?' });
  s.session(d).opts.events.entry({ kind: 'assistant', text: 'Looking' });
  await s.finish(d, '1.8.2');
  assert.deepEqual(s.session(a).got.at(-1)!.split('\n\n').slice(1), ['1.8.2']);

  // Ход закончился остановкой раньше подтверждения: отправитель узнаёт об этом сразу.
  letter = await slow(d);
  await s.runtime.interrupt(d);
  await s.finish(d, undefined, { ok: false, subtype: 'interrupted' });
  letter.answer(true);
  assert.match((await letter.sending).text, /^Not delivered: the user has just stopped that chat/);
});

test('a reply in flight does not start a chat that has been stopped', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  await s.runtime.send(a, 'work');
  await s.tool(a, 'send_message', { chat: b, message: 'hello' });
  const held = s.holdSteer();
  await s.finish(b, 'the reply');
  await held.asked;
  await s.runtime.interrupt(a);
  held.answer(false);
  await s.settle();
  assert.equal(s.session(a).sent.length, 1, 'only the message of the user');
});

test('Stop in the asking chat holds when a busy agent answers later', async (t) => {
  const s = await setup(t);
  const [a, b, c] = [s.chat('A'), s.chat('B'), s.chat('C')];
  for (const id of [a, b, c]) await s.runtime.send(id, 'work');
  await s.tool(a, 'send_message', { chat: b, message: 'from A' });
  await s.tool(c, 'send_message', { chat: b, message: 'from C' });
  await s.runtime.interrupt(a);
  await s.finish(a, undefined, { ok: false, subtype: 'interrupted' });
  assert.match((await s.tool(b, 'send_message', { chat: a, message: 'late' })).text, /^Not delivered: the user stopped that chat, it no longer waits/);
  assert.equal(s.runtime.chat(a).status, 'idle');
  assert.equal((await s.tool(b, 'send_message', { chat: c, message: 'to C' })).isError, false, 'the other one still waits');
  await s.runtime.interrupt(b);
  await s.finish(b, undefined, { ok: false, subtype: 'interrupted' });
  assert.deepEqual([a, c].map((id) => s.session(id).got.length), [1, 2], 'one is stopped, the other has its answer');

  await s.runtime.send(a, 'go on');
  await s.runtime.send(b, 'work');
  await s.tool(a, 'send_message', { chat: b, message: 'again' });
  await s.runtime.interrupt(a);
  await s.finish(a, undefined, { ok: false, subtype: 'interrupted' });
  await s.runtime.send(a, 'continue'); // «Стоп» и сразу «Продолжить»: ответ снова нужен
  assert.equal((await s.tool(b, 'send_message', { chat: a, message: 'now' })).isError, false);
  assert.match(s.session(a).got.at(-1)!, /^\[RemoteLLM\] Reply .*\n\nnow$/);
});

test('Stop and Continue: a free agent that was asked before still answers', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  await s.runtime.send(a, 'work');
  await s.tool(a, 'send_message', { chat: b, message: 'Which build?' });
  await s.runtime.interrupt(a);
  // Уточнение, которое сервер не принял, «Стоп» не отменяет.
  await assert.rejects(s.runtime.send(a, 'wait', [], 'turn'));
  await s.finish(a, undefined, { ok: false, subtype: 'interrupted' });
  await s.finish(b, '1.8.1');
  assert.equal(s.session(a).got.length, 1);
  await s.runtime.send(a, 'work');
  await s.tool(a, 'send_message', { chat: b, message: 'And now?' });
  await s.runtime.interrupt(a);
  await s.finish(a, undefined, { ok: false, subtype: 'interrupted' });
  await s.runtime.send(a, 'continue');
  await s.finish(b, '1.8.2');
  assert.match(s.session(a).got.at(-1)!, /^\[RemoteLLM\] Reply .*\n\n1\.8\.2$/);
  assert.deepEqual(s.left(b).map((e) => e.texts), [['1.8.2']]);
});

test('Stop while an answer is on its way does not hold it back', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  for (const id of [a, b]) await s.runtime.send(id, 'work');
  await s.tool(a, 'send_message', { chat: b, message: 'Which build?' });
  const held = s.holdSteer(), sending = s.tool(b, 'send_message', { chat: a, message: '1.8.2' });
  await held.asked;
  await s.runtime.interrupt(b);
  held.answer(true);
  await sending;
  await s.finish(b, undefined, { ok: false, subtype: 'interrupted' });
  assert.deepEqual(s.session(a).got.map((text) => text.split('\n\n')[1]), [undefined, '1.8.2']);
});

test('Stop and Continue in the asking chat while a letter or an answer is on its way', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  for (const id of [a, b]) await s.runtime.send(id, 'work');
  const slow = async (from: string, to: string, message: string) => {
    const held = s.holdSteer(), sending = s.tool(from, 'send_message', { chat: to, message });
    await held.asked;
    return { ...held, sending };
  };
  const stop = async () => { await s.runtime.interrupt(a); await s.finish(a, undefined, { ok: false, subtype: 'interrupted' }); };
  const letter = await slow(a, b, 'Which build?');
  await stop();
  await s.runtime.send(a, 'continue');
  letter.answer(true);
  await letter.sending;
  const refused = await slow(b, a, '1.8.2');
  await stop();
  refused.answer(false);
  assert.match((await refused.sending).text, /^Not delivered: the user has just stopped that chat/);
  assert.match((await s.tool(b, 'send_message', { chat: a, message: '1.8.2' })).text, /it no longer waits/);
  await s.runtime.send(a, 'continue');
  assert.equal((await s.tool(b, 'send_message', { chat: a, message: '1.8.2' })).isError, false, 'and the letter that was sent before Stop still waits');
  await stop();
  await s.finish(b, 'to the user');
  assert.deepEqual([s.session(a).sent.length, s.runtime.chat(a).status, s.runtime.chat(b).status], [0, 'idle', 'idle']);
});

test('a clarification accepted after Stop does not bring back the answers the chat waited for', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  for (const id of [a, b]) await s.runtime.send(id, 'work');
  await s.tool(a, 'send_message', { chat: b, message: 'Which build?' });
  const held = s.holdSteer(), clarifying = s.runtime.send(a, 'and the date', [], 'turn');
  await held.asked;
  await s.runtime.interrupt(a);
  held.answer(true);
  await clarifying;
  await s.finish(a, undefined, { ok: false, subtype: 'interrupted' });
  assert.match((await s.tool(b, 'send_message', { chat: a, message: '1.8.2' })).text, /it no longer waits/);
  assert.equal(s.runtime.chat(a).status, 'idle');
});

test('Stop while an answer waits for a session that closes slowly: the asking chat stays as it was', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  for (const id of [a, b]) await s.runtime.send(id, 'work');
  await s.tool(a, 'send_message', { chat: b, message: 'Which build?' });
  await s.finish(a, 'I wait for the answer');
  s.hooks.closeMs = 200;
  await s.runtime.archive(a, true);
  await s.runtime.archive(a, false);
  const before = s.session(a), feed = s.feed(a).length;
  const sending = s.tool(b, 'send_message', { chat: a, message: '1.8.2' });
  await s.settle();
  await s.runtime.interrupt(b);
  await s.finish(b, undefined, { ok: false, subtype: 'interrupted' });
  assert.match((await sending).text, /^Not delivered: the user stopped this chat/);
  await s.settle();
  assert.equal(s.session(a), before, 'the agent is not started');
  assert.deepEqual([before.got, s.feed(a).length, s.runtime.chat(a).status], [['work'], feed, 'idle']);
});

test('an answer does not settle a letter that the agent has not read yet', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  await s.runtime.send(b, 'work');
  const { events } = s.session(b).opts;
  await s.tool(a, 'send_message', { chat: b, message: 'Which build?' });
  events.steerRead!();
  // Агент уже пишет ответ, когда приходит второе письмо.
  await s.tool(a, 'send_message', { chat: b, message: 'And the date?' });
  await s.tool(b, 'send_message', { chat: a, message: '1.8.2' });
  events.steerRead!();
  await s.finish(b, 'to the user');
  assert.match(s.session(b).got.at(-1)!, /have not answered it\. .*\n\nAnd the date\?$/, 'only the second one comes again');
  await s.finish(b, 'today');
  assert.deepEqual(s.session(a).got.map((text) => text.replace(/^\[RemoteLLM\] (\w+)[^]*\n\n/, '$1 ')), ['Reply 1.8.2', 'Reply today']);
});

test('while one letter comes again, the answer to another chat is still an answer', async (t) => {
  const s = await setup(t);
  const [a, b, c] = [s.chat('A'), s.chat('B'), s.chat('C')];
  await s.runtime.send(b, 'work');
  await s.tool(c, 'send_message', { chat: b, message: 'Which date?' });
  await s.tool(a, 'send_message', { chat: b, message: 'Which build?' });
  s.session(b).opts.events.steerRead!();
  await s.finish(b, 'to the user');
  assert.equal(s.session(b).sent.length, 1, 'one chat at a time');
  assert.equal((await s.tool(b, 'send_message', { chat: a, message: '1.8.2' })).isError, false);
  await s.finish(b, 'today');
  assert.deepEqual([a, c].map((id) => s.session(id).got.map((text) => text.replace(/^\[RemoteLLM\] (\w+)[^]*\n\n/, '$1 '))), [['Reply 1.8.2'], ['Reply today']]);
  assert.deepEqual([s.session(b).sent.length, s.runtime.chat(b).status], [0, 'idle']);
});

test('Stop holds when the answering session ends while its answer is on the way', async (t) => {
  for (const end of ['crash', 'archive'] as const) {
    const s = await setup(t);
    const [a, b] = [s.chat('A'), s.chat('B')];
    for (const id of [a, b]) await s.runtime.send(id, 'work');
    await s.tool(a, 'send_message', { chat: b, message: 'Which build?' });
    const held = s.holdSteer(), sending = s.tool(b, 'send_message', { chat: a, message: '1.8.2' });
    await held.asked;
    if (end === 'crash') s.session(b).crash(new Error('exited'));
    else await s.runtime.archive(b, true);
    await s.settle();
    await s.runtime.interrupt(a);
    await s.finish(a, undefined, { ok: false, subtype: 'interrupted' });
    held.answer(false);
    assert.equal((await sending).isError, true, end);
    await s.settle();
    assert.deepEqual([s.session(a).sent.length, s.runtime.chat(a).status], [0, 'idle'], end);
  }
});

test('a letter of a chat that has been archived or stopped does not come again', async (t) => {
  const s = await setup(t);
  for (const end of ['archive', 'stop'] as const) {
    const [a, b] = [s.chat('A'), s.chat('B')];
    for (const id of [a, b]) await s.runtime.send(id, 'work');
    await s.tool(a, 'send_message', { chat: b, message: 'Which build?' });
    if (end === 'stop') await s.runtime.interrupt(a);
    else await s.runtime.archive(a, true);
    await s.finish(b, 'to the user');
    assert.deepEqual([s.session(b).sent.length, s.runtime.chat(b).status], [0, 'idle'], end);
  }
});

test('an answer that fails after the work has ended leaves nothing behind', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  for (const id of [a, b]) await s.runtime.send(id, 'work');
  await s.tool(a, 'send_message', { chat: b, message: 'Which build?' });
  const held = s.holdSteer(), sending = s.tool(b, 'send_message', { chat: a, message: '1.8.2' });
  await held.asked;
  await s.finish(b, 'to the user');
  await s.runtime.interrupt(a);
  await s.finish(a, undefined, { ok: false, subtype: 'interrupted' });
  held.answer(false);
  assert.equal((await sending).isError, true);
  await s.runtime.send(a, 'go on'); // ответы, которых он ждёт, снова нужны
  await s.runtime.send(b, 'another task');
  await s.tool(b, 'send_message', { chat: a, message: 'my own question' });
  assert.match(s.session(a).got.at(-1)!, /^\[RemoteLLM\] Message from the agent/, 'not an answer to the old letter');
  await s.finish(b, 'done');
  assert.deepEqual([s.session(b).sent.length, s.runtime.chat(b).status], [0, 'idle'], 'the old letter does not come again');
});

test('a letter to a chat that is still stopping has a turn of its own', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  await s.runtime.send(b, 'work');
  await s.runtime.interrupt(b);
  await s.tool(a, 'send_message', { chat: b, message: 'Which build?' });
  assert.deepEqual(s.feed(b).flatMap((e) => (e.kind === 'user' && e.peer ? [e.delivery] : [])), ['queue']);
  await s.finish(b, undefined, { ok: false, subtype: 'interrupted' });
  await s.finish(b, '1.8.2');
  assert.deepEqual(s.session(a).got.map((text) => text.split('\n\n')[1]), ['1.8.2']);
});

test('a letter that joins the turn of another letter does not replace its reply', async (t) => {
  const s = await setup(t);
  const [a, b, c] = [s.chat('A'), s.chat('B'), s.chat('C')];
  await s.tool(a, 'send_message', { chat: b, message: 'Which build?' });
  s.session(b).opts.events.entry({ kind: 'assistant', text: 'Build 1.8.2' });
  await s.tool(c, 'send_message', { chat: b, message: 'And the date?' });
  await s.tool(b, 'send_message', { chat: c, message: 'Today' });
  await s.finish(b, 'Answered agent C.');
  assert.ok(s.session(a).got[0].endsWith('\n\nBuild 1.8.2\n\nAnswered agent C.'), s.session(a).got[0]);
  assert.ok(s.session(c).got[0].endsWith('\n\nToday'));
});

test('a letter comes again only after the messages of the user, and not to an agent that has answered', async (t) => {
  const s = await setup(t);
  const [a, b, c] = [s.chat('A'), s.chat('B'), s.chat('C')];
  await s.runtime.send(b, 'work');
  for (const id of [a, c]) await s.tool(id, 'send_message', { chat: b, message: 'hello' });
  await s.runtime.send(b, 'the next one');
  await s.finish(b, 'done');
  assert.equal(s.session(b).sent.length, 1, 'the user is first');
  await s.tool(b, 'send_message', { chat: a, message: 'hi' });
  await s.finish(b, 'done again');
  assert.equal(s.session(b).sent.length, 1);
  await s.finish(b, 'hi to C');
  assert.deepEqual([a, c].map((id) => s.session(id).got.map((text) => text.split('\n\n')[1])), [['hi'], ['hi to C']]);
  assert.equal(s.runtime.chat(b).status, 'idle');
});

test('an engine that takes no letters in the middle: the agent finishes first, and every reply goes to the one who asked', async (t) => {
  const s = await setup(t);
  s.hooks.ownTurnsOnly = true;
  const [a, b, c] = [s.chat('A'), s.chat('B'), s.chat('C')];
  await s.runtime.send(c, 'from the user');
  await s.tool(a, 'send_message', { chat: c, message: 'from A' });
  await s.runtime.send(c, 'from the user again');
  await s.tool(b, 'send_message', { chat: c, message: 'from B' });
  assert.equal(s.session(c).interrupted, 0);
  await s.finish(c, 'to the user');
  assert.equal(s.session(a), undefined, 'the reply to the user stays with the user');
  await s.finish(c, 'to A');
  await s.finish(c, 'to the user again');
  await s.finish(c, 'to B');
  assert.deepEqual([a, b].map((id) => s.session(id).sent.map((m) => m.text.split('\n\n')[1])), [['to A'], ['to B']]);
  assert.equal(s.runtime.chat(c).status, 'idle');
});

test('when there will be no reply, nobody is told: Stop, a failure, silence, a closed session', async (t) => {
  const s = await setup(t);
  const a = s.chat('A');
  const chats: string[] = [];
  const ask = async (title: string) => { const id = s.chat(title); chats.push(id); await s.tool(a, 'send_message', { chat: id, message: 'hello' }); return id; };

  const stopped = await ask('Stopped');
  await s.runtime.interrupt(stopped);
  await s.finish(stopped, 'half', { ok: false, subtype: 'interrupted' });
  await s.finish(await ask('Failed'), 'half', { ok: false, subtype: 'error' });
  await s.finish(await ask('Silent'));
  await s.runtime.archive(await ask('Closed'), true);
  await s.settle();
  assert.equal(s.session(a), undefined, 'the agent that asked is not started');
  assert.deepEqual(s.feed(a).map((e) => [e.kind, 'text' in e && e.text]), chats.map(() => ['assistant', 'hello']), 'its feed shows only what it has sent');
  assert.deepEqual(chats.map(s.notes), chats.map(() => []));
  assert.deepEqual(chats.flatMap(s.left), [], 'nothing has left these chats');

  // Тот же чат отвечает на следующее письмо.
  await s.tool(a, 'send_message', { chat: stopped, message: 'and now?' });
  await s.finish(stopped, 'yes');
  assert.deepEqual(s.session(a).got.map((text) => text.split('\n\n')[1]), ['yes']);
});

test('an agent cannot write without end: after the limit it waits for a word from the user', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  await s.runtime.send(a, 'go');
  assert.equal((await s.tool(a, 'send_message', { chat: 'no-such-chat', message: 'lost' })).isError, true);
  for (let i = 0; i < MAIL_LIMIT; i++) assert.equal((await s.tool(a, 'send_message', { chat: b, message: `letter ${i}` })).isError, false);
  for (const message of ['one more', 'and again']) {
    const refused = await s.tool(a, 'send_message', { chat: b, message });
    assert.equal(refused.isError, true);
    assert.match(refused.text, new RegExp(`^Not delivered: the limit of ${MAIL_LIMIT} messages to other agents`));
  }
  assert.equal(s.session(b).got.length, MAIL_LIMIT, 'an undelivered letter does not count, a refused one is not delivered');
  const notes = () => s.feed(a).filter((e) => e.kind === 'system' && e.text.includes(`sent ${MAIL_LIMIT} messages`)).length;
  assert.equal(notes(), 1, 'the user is told once');

  await s.finish(b, 'reply to the first');
  assert.equal((await s.tool(a, 'send_message', { chat: b, message: 'after a reply' })).isError, true, 'a reply of an agent is not a word from the user');
  assert.equal((await s.tool(b, 'send_message', { chat: a, message: 'my own count' })).isError, false, 'each chat has its own count');

  await s.runtime.send(a, 'carry on');
  assert.equal((await s.tool(a, 'send_message', { chat: b, message: 'after the user' })).isError, false);
  assert.equal(notes(), 1);
});

test('a busy agent that reads a message an hour later sees when it was written', async (t) => {
  const s = await setup(t);
  s.hooks.ownTurnsOnly = true;
  const clock = (h: number, m: number) => new Date(2026, 11, 26, h, m).getTime();
  const setTime = fakeClock(t, clock(12, 5));
  const [a, b] = [s.chat('Coordinator'), s.chat('Helper')];
  await s.runtime.send(a, 'a long task');
  await s.tool(a, 'send_message', { chat: b, message: 'Check the refund' });
  assert.match(s.session(b).sent[0].text, /"Coordinator" \(.*\), written at 2026-12-26 12:05\. /);
  setTime(clock(12, 19));
  await s.finish(b, 'Checked');
  setTime(clock(13, 37));
  await s.finish(a, 'the long task is done');
  assert.match(s.session(a).sent[0].text, /"Helper" \(.*\), written at 2026-12-26 12:19\. .*\n\nChecked$/);
  const helper = async () => { const { status, last_active } = JSON.parse((await s.tool(a, 'list_chats')).text); return [status, last_active]; };
  assert.deepEqual(await helper(), ['idle', '2026-12-26 12:19'], 'the same clock as in the messages');
  await s.tool(a, 'send_message', { chat: b, message: 'again' });
  await s.runtime.interrupt(b);
  assert.equal((await helper())[0], 'stopping', 'the agent has not stopped yet');
  await s.finish(b, undefined, { ok: false, subtype: 'interrupted' });
  assert.equal((await helper())[0], 'idle');
  assert.equal(s.session(a).sent.length, 1, 'only the reply waits for the agent, nothing about Stop');

  // Пока закрывается прежняя сессия, доставка ждёт. В тексте остаётся время, когда он написан.
  s.hooks.closeMs = 150;
  const reopen = async (id: string) => { await s.runtime.archive(id, true); await s.runtime.archive(id, false); };
  await reopen(b);
  setTime(clock(14, 0));
  const late = s.tool(a, 'send_message', { chat: b, message: 'late' });
  await s.settle();
  setTime(clock(14, 5));
  await late;
  assert.match(s.session(b).sent[0].text, /written at 2026-12-26 14:00\. .*\n\nlate$/);
  await reopen(a);
  await s.finish(b, 'late reply');
  setTime(clock(14, 9));
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.match(s.session(a).sent[0].text, /written at 2026-12-26 14:05\. .*\n\nlate reply$/);
});

test('a letter that comes while the agent is stopping gets its reply', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  await s.runtime.send(b, 'work');
  let confirm!: () => void;
  s.hooks.interrupt = () => new Promise((resolve) => { confirm = resolve; });
  const stopping = s.runtime.interrupt(b);
  await s.tool(a, 'send_message', { chat: b, message: 'Which build?' });
  confirm();
  await stopping;
  await s.finish(b, undefined, { ok: false, subtype: 'interrupted' });
  await s.finish(b, '1.8.2');
  assert.deepEqual(s.session(a).sent.map(({ text }) => text.split('\n\n')[1]), ['1.8.2']);
});

test('Stop between turns does not touch the letter that comes later', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  await s.runtime.send(b, 'start the build');
  const { events } = s.session(b).opts;
  events.background(1);
  await s.finish(b, 'started');
  const permission = () => void events.ask({ toolName: 'Bash', title: 'x', detail: 'x', input: {} } as unknown as Parameters<typeof events.ask>[0]);
  permission();
  await s.runtime.interrupt(b);
  permission();
  await s.tool(a, 'send_message', { chat: b, message: 'Which build?' });
  assert.notEqual(JSON.parse((await s.tool(a, 'list_chats')).text).status, 'stopping');
  await s.finish(b, '1.8.2');
  assert.match(s.session(a).sent[0].text, /\n\n1\.8\.2$/, 'the answer');
});

test('Stop in the asking chat also cancels the replies it waits for', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  await s.runtime.send(a, 'go');
  await s.tool(a, 'send_message', { chat: b, message: 'hello' });
  await s.runtime.interrupt(a);
  await s.finish(a, 'half', { ok: false, subtype: 'interrupted' });
  await s.finish(b, 'late');
  assert.deepEqual(s.session(a).sent, []);
  assert.equal(s.runtime.chat(a).status, 'idle');
});

test('a wrong address is an answer for the agent, nothing is written to the feed', async (t) => {
  const s = await setup(t);
  const [a, old] = [s.chat('A'), s.chat('Old')];
  await s.runtime.archive(old, true);
  for (const [args, reason] of [[{ chat: 'nobody', message: 'x' }, /no such chat/], [{ chat: a, message: 'x' }, /your own chat/], [{ chat: old, message: 'x' }, /no such chat/], [{ chat: old, message: '  ' }, /empty/]] as const) {
    const r = await s.tool(a, 'send_message', args);
    assert.equal(r.isError, true);
    assert.match(r.text, reason);
  }
  assert.deepEqual(s.feed(a), []);
});

/** Сессия с новыми инструментами открывается через секунду после работы. */
const closing = () => new Promise((resolve) => setTimeout(resolve, 1100));

test('the switch waits for background tasks', async (t) => {
  const s = await setup(t, false);
  const [free, busy] = [s.chat('Free'), s.chat('Busy')];
  for (const id of [free, busy]) await s.runtime.send(id, 'go');
  for (const id of [free, busy]) s.session(id).opts.events.background(1);
  await s.finish(free, 'started');
  s.runtime.setAgentMail(true);
  await s.finish(busy, 'started');
  await closing();
  assert.deepEqual([free, busy].map((id) => s.session(id).closed), [false, false]);
  for (const id of [free, busy]) s.session(id).opts.events.background(0);
  await closing();
  assert.deepEqual([free, busy].map((id) => s.session(id).closed), [true, true]);
});

test('settings are checked as a whole and applied together', async (t) => {
  const s = await setup(t, false);
  const patch = (body: object) => fetch(`http://127.0.0.1:${s.port}/api/settings/tools`, { method: 'PATCH', headers: { authorization: 'Bearer ' + s.config.token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  for (const bad of [{ agentMail: 'yes' }, { agentMail: true, codexImageScope: 'nonsense' }, { agentMail: true, codexImagePreviews: 1 }, {}]) assert.equal((await patch(bad)).status, 400);
  assert.equal(s.runtime.mailOn, false);
  assert.deepEqual(await (await patch({ agentMail: true, codexImagePreviews: false })).json(), { codexImagePreviews: false, codexImageScope: 'current', agentMail: true });
});

test('an archived chat neither writes nor starts anyone', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  s.hooks.closeMs = 200;
  await s.runtime.send(b, 'go');
  await s.finish(b, 'done');
  await s.runtime.archive(b, true);
  await s.runtime.archive(b, false);
  const waiting = s.tool(a, 'send_message', { chat: b, message: 'hello' }); // ждёт, пока закроется прежняя сессия
  await s.settle();
  await s.runtime.archive(a, true);
  assert.equal((await waiting).isError, true);
  assert.equal((await s.tool(a, 'send_message', { chat: b, message: 'hello' })).isError, true);
  assert.equal(s.runtime.isLive(b), false);
  assert.equal(s.feed(b).some((e) => e.kind === 'user' && e.peer), false);
});

test('a clarification in the middle loses nothing: the sender gets the answers before and after it', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  await s.tool(a, 'send_message', { chat: b, message: 'which build?' });
  s.session(b).opts.events.entry({ kind: 'assistant', text: 'Build 1.8.2' });
  await s.runtime.send(b, 'and the date?', [], 'turn');
  await s.finish(b, 'Built today');
  assert.ok(s.session(a).sent[0].text.endsWith('\n\nBuild 1.8.2\n\nBuilt today'));
  await s.tool(a, 'send_message', { chat: b, message: 'again' });
  await s.finish(b);
  assert.deepEqual([s.session(a).got.length, s.notes(a)], [1, []], 'an old answer is never sent again');
});

test('what was said before the agent took the letter is not a reply to it', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  await s.tool(a, 'send_message', { chat: b, message: 'which build?' });
  const { events } = s.session(b).opts;
  events.entry({ kind: 'assistant', text: 'to another program' });
  await s.runtime.send(b, 'be brief', [], 'turn');
  events.messageRead!();
  await s.finish(b, '1.8.2');
  assert.deepEqual(s.session(a).sent[0].text.split('\n\n').slice(1), ['1.8.2']);
});

test('an answer the agent was writing when the user clarified is part of the reply', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  await s.tool(a, 'send_message', { chat: b, message: 'which build?' });
  await s.runtime.send(b, 'and the date?', [], 'turn');
  const { events } = s.session(b).opts;
  events.entry({ kind: 'assistant', text: 'Build 1.8.2' }); // начат до уточнения, закончен после
  await s.finish(b, 'Built today');
  assert.ok(s.session(a).sent[0].text.endsWith('\n\nBuild 1.8.2\n\nBuilt today'));
});

test('a question to the user outlives a crash and a restart in the middle of a letter', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  const work = () => s.session(b).opts.events.entry({ kind: 'tool_use', toolUseId: 't', name: 'Read', summary: 'file' });
  await s.runtime.send(b, 'prepare the release');
  await s.finish(b, 'Deploy to production now?');
  await s.tool(a, 'send_message', { chat: b, message: 'which build?' });
  work();
  s.session(b).crash(new Error('the process died'));
  await s.settle();
  assert.equal(s.runtime.chat(b).asks, true);
  await s.tool(a, 'send_message', { chat: b, message: 'which build?' });
  work();
  const later = new Store(s.dir, { onChat() {}, onEntry() {} });
  later.recoverAfterRestart();
  assert.equal(later.get(b)!.asks, true);
});

test('a question asked while a letter was waiting is marked after a restart too', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  await s.runtime.send(b, 'prepare the release');
  await s.tool(a, 'send_message', { chat: b, message: 'which build?' });
  await s.finish(b, 'Deploy to production now?');
  const later = new Store(s.dir, { onChat() {}, onEntry() {} });
  later.recoverAfterRestart();
  assert.deepEqual([later.get(b)!.asks, later.get(b)!.unread], [true, true]);
});

test('a letter sent right after Stop is not delivered', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  await s.runtime.send(a, 'go');
  await s.runtime.interrupt(a); // агент ещё не подтвердил остановку
  assert.equal((await s.tool(a, 'send_message', { chat: b, message: 'hello' })).isError, true);
  assert.deepEqual(s.feed(b), []);
  await s.finish(a, undefined, { ok: false, subtype: 'interrupted' });
  await s.runtime.send(a, 'go on');
  assert.equal((await s.tool(a, 'send_message', { chat: b, message: 'hello' })).isError, false);
});

test('a question to the user keeps waiting for the user while the agent answers another one', async (t) => {
  const s = await setup(t);
  s.hooks.ownTurnsOnly = true;
  const [a, b] = [s.chat('A'), s.chat('B')];
  const asks = () => !!s.runtime.chat(b).asks;
  const ask = (message: string) => s.tool(a, 'send_message', { chat: b, message });
  await s.runtime.send(b, 'prepare the release');
  await ask('queued'); // пришло до вопроса
  await s.finish(b, 'Deploy to production now?');
  assert.equal(asks(), true);
  s.session(b).opts.events.entry({ kind: 'tool_use', toolUseId: 't', name: 'Read', summary: 'file' });
  await s.finish(b, 'Build 1.8.2');
  assert.equal(asks(), true);

  // Сессия закрылась по простою и открылась письмом.
  await s.runtime.archive(b, true);
  await s.runtime.archive(b, false);
  await s.settle();
  await ask('after a pause');
  await s.finish(b, 'Which one do you mean?');
  assert.equal(asks(), true);

  await ask('one more');
  await s.runtime.send(b, 'yes, deploy'); // человек ответил, пока агент занят письмом
  await s.finish(b, 'Is it urgent?');
  assert.equal(asks(), false, 'this question is for the other agent');
  await s.finish(b, 'Done');
  assert.equal(asks(), false);
});

test('a reply waits for a session that closes slowly', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  await s.runtime.send(a, 'go');
  await s.tool(a, 'send_message', { chat: b, message: 'hello' });
  await s.finish(a, 'asked');
  s.hooks.closeMs = 2300;
  await s.runtime.archive(a, true);
  await s.runtime.archive(a, false);
  const first = s.session(a);
  await s.finish(b, 'the reply');
  await new Promise((resolve) => setTimeout(resolve, 2500));
  assert.notEqual(s.session(a), first);
  assert.ok(s.session(a).sent[0].text.endsWith('the reply'));
});

test('while a letter waits for a closing session, a restart waits too, and the switch still works', async (t) => {
  const s = await setup(t);
  const [a, b, c] = [s.chat('A'), s.chat('B'), s.chat('C')];
  for (const id of [a, c]) { await s.runtime.send(id, 'go'); }
  await s.tool(a, 'send_message', { chat: b, message: 'hello' });
  for (const id of [a, c]) await s.finish(id, 'done');
  s.hooks.closeMs = 300;
  for (const id of [a, c]) { await s.runtime.archive(id, true); await s.runtime.archive(id, false); }
  const before = [a, c].map(s.session);
  await s.finish(b, 'the reply');
  const letter = s.tool(b, 'send_message', { chat: c, message: 'news' });
  await s.settle();
  assert.deepEqual([a, b, c].map((id) => s.runtime.mailWaiting(id)), [1, 0, 1]);
  s.runtime.setAgentMail(false);
  assert.match((await letter).text, /switched off/);
  await s.settle();
  assert.deepEqual([a, b, c].map((id) => s.runtime.mailWaiting(id)), [0, 0, 0]);
  assert.deepEqual([a, c].map(s.session), before, 'nothing is started');
  assert.equal(s.feed(a).some((e) => e.kind === 'user' && e.text === 'the reply'), false);
});

test('a reply that cannot be delivered is told to nobody, and its question does not wait for the user', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A', 'bank'), s.chat('B')];
  await s.tool(a, 'send_message', { chat: b, message: 'hello' });
  s.config.projects = s.config.projects.filter((p) => p.id !== 'bank');
  await s.finish(b, 'Which one?');
  assert.equal(s.runtime.chat(b).asks, false);
  assert.deepEqual([s.session(a), s.feed(a).map((e) => e.kind), s.notes(b)], [undefined, ['assistant'], []]);
  assert.deepEqual(s.left(b), [], 'a lost reply is not marked as sent');
});

test('Stop holds in both chats while the other one is still stopping or closing', async (t) => {
  const s = await setup(t);
  const [a, b, c] = [s.chat('A'), s.chat('B'), s.chat('C')];
  await s.runtime.send(a, 'go');
  await s.tool(a, 'send_message', { chat: b, message: 'hello' });
  let confirm!: () => void;
  s.hooks.interrupt = () => new Promise((resolve) => { confirm = resolve; });
  const stopB = s.runtime.interrupt(b);
  s.hooks.interrupt = undefined;
  await s.runtime.interrupt(a);
  confirm();
  await stopB;
  await s.finish(a, undefined, { ok: false, subtype: 'interrupted' });
  assert.deepEqual(s.session(a).sent, [], 'no reply wakes a stopped agent');

  await s.runtime.send(c, 'go');
  await s.finish(c, 'done');
  await s.runtime.send(a, 'once more');
  s.hooks.closeMs = 300;
  await s.runtime.archive(c, true);
  await s.runtime.archive(c, false);
  const late = s.tool(a, 'send_message', { chat: c, message: 'late' });
  await s.settle();
  await s.runtime.interrupt(a);
  assert.match((await late).text, /the user stopped this chat/);
  assert.equal(s.feed(c).some((e) => e.kind === 'user' && e.text === 'late'), false);
});

test('a crash is told to nobody, even when it answers Stop', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  await s.tool(a, 'send_message', { chat: b, message: 'one' });
  s.session(b).crash(new Error('exited'));
  await s.settle();
  await s.tool(a, 'send_message', { chat: b, message: 'two' });
  s.hooks.interrupt = async () => { throw new Error('Query closed before response received'); };
  await assert.rejects(s.runtime.interrupt(b), /Query closed/);
  s.session(b).crash(new Error('exited'));
  await s.settle();
  assert.deepEqual([s.session(a), s.notes(a)], [undefined, []]);
  await s.tool(a, 'send_message', { chat: b, message: 'three' });
  await s.finish(b, 'the answer');
  assert.deepEqual(s.session(a).got.map((text) => text.split('\n\n')[1]), ['the answer'], 'only to the letter it has read');
});

test('nothing starts while the server is stopping', async (t) => {
  const s = await setup(t);
  const [a, b, c] = [s.chat('A'), s.chat('B'), s.chat('C')];
  await s.tool(a, 'send_message', { chat: b, message: 'hello' });
  s.runtime.shutdown();
  await s.settle();
  assert.equal(s.session(a), undefined);
  assert.match((await s.tool(a, 'send_message', { chat: c, message: 'hello' })).text, /^Not delivered/);
  assert.equal(s.session(c), undefined);
});

test('the switch: no tools while it is off, open sessions change after their work, replies stop', async (t) => {
  const s = await setup(t, false);
  const [a, b, idle] = [s.chat('A'), s.chat('B'), s.chat('Idle')];
  for (const id of [a, idle]) await s.runtime.send(id, 'go');
  await s.finish(idle, 'done');
  assert.equal(s.session(a).opts.mail, undefined);
  const off = await s.tool(a, 'send_message', { chat: b, message: 'x' });
  assert.match(off.text, /switched off/);
  assert.equal(off.isError, true);
  assert.match((await s.tool(a, 'list_chats')).text, /switched off/, 'the list is closed too');

  s.runtime.setAgentMail(true);
  assert.equal(new Store(s.dir, { onChat() {}, onEntry() {} }).toolSettings().agentMail, true, 'the choice survives a restart');
  assert.equal(s.session(idle).closed, true, 'a free session reopens with the tools');
  assert.equal(s.session(a).closed, false, 'work in progress is not cut');
  await s.finish(a, 'done');
  await closing();
  assert.equal(s.session(a).closed, true);
  await s.runtime.send(a, 'again');
  assert.match(s.session(a).opts.mail!.url, new RegExp(`/api/agents/${a}/mcp$`));
  await s.tool(a, 'send_message', { chat: b, message: 'hello' });
  await s.finish(a, 'asked');
  s.runtime.setAgentMail(false);
  await s.finish(b, 'late reply');
  await s.settle();
  assert.equal(s.feed(a).some((e) => e.kind === 'user' && e.text === 'late reply'), false);
  assert.deepEqual(s.left(b), [], 'a reply that stayed here is not marked as sent');
  assert.equal(new Store(s.dir, { onChat() {}, onEntry() {} }).toolSettings().agentMail, false);
});

test('each chat has its own key: another chat and the app token do not fit', async (t) => {
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  const hello = { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } };
  for (const key of [mailAccess(s.config, b).key, s.config.token, '']) assert.equal((await s.post(a, hello, key)).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${s.port}/api/chats`, { headers: { authorization: 'Bearer ' + mailAccess(s.config, a).key } })).status, 401, 'the key opens nothing else');
  const ok = await (await s.post(a, hello)).json() as { result: { protocolVersion: string } };
  assert.equal(ok.result.protocolVersion, '2025-06-18');
  assert.equal((await s.post(a, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const { result } = await (await s.post(a, { jsonrpc: '2.0', id: 'x', method: 'tools/list' })).json() as { result: { tools: { name: string }[] } };
  assert.deepEqual(result.tools.map((tool) => tool.name), ['list_chats', 'send_message']);
});

/**
 * Очередь сообщений Claude Code. Ход берёт из неё одно сообщение, уточнение может прочитать и посреди работы (fold).
 * В итоге SDK 0.3.355 перечисляет всё прочитанное, у хода фоновой задачи списка нет: prototypes/messages/turn-uuids.mjs.
 */
function sdkQueue() {
  const waiting: string[] = [];
  let read: string[] = [];
  return {
    push: (m: { uuid?: string }) => { waiting.push(m.uuid!); },
    start: (woken: boolean) => { read = woken ? [] : waiting.splice(0, 1); },
    fold: () => { read.push(...waiting.splice(0)); },
    result: () => (read.length ? { user_message_uuids: read } : {}),
  };
}

function claude() {
  const ends: (string | undefined)[] = [];
  const queued: boolean[] = [];
  const pushed: string[] = [];
  const sdk = sdkQueue();
  const session = Object.assign(Object.create(ClaudeSession.prototype), {
    opts: { events: { started() {}, turnStart() {}, turnDropped() {}, turnEnd: (r: TurnResult, more: boolean) => { ends.push(r.messageId); queued.push(more); }, context() {}, log() {} } },
    costBefore: 0, inTurn: false, acted: false, unanswered: false, queue: [], steers: [],
    input: { push: (m: { uuid: string; message: { content: string } }) => { pushed.push(m.message.content); sdk.push(m); }, close() {} },
    q: { getContextUsage: () => Promise.reject(new Error('no process')) },
  }) as ClaudeSession;
  const feed = (msg: object) => (session as unknown as { handle(m: object): void }).handle(msg);
  const init = (woken = false) => { sdk.start(woken); feed({ type: 'system', subtype: 'init', session_id: 's', model: 'm', apiKeySource: 'none' }); };
  const result = (extra: object = {}) => feed({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 1, total_cost_usd: 0, ...sdk.result(), ...extra });
  const turn = () => { init(); result(); };
  return { session, init, result, turn, fold: sdk.fold, ends, queued, pushed };
}

/** Настоящие Runtime и ClaudeSession, вместо Claude Code — события его SDK. */
async function letterToClaude(t: TestContext, script: (step: { init(woken?: boolean): void; fold(): void; later(): Promise<unknown>; say(text: string): void; tool(...ids: string[]): void; done(id: string): void; stream(type: 'message_start' | 'message_stop'): void; result(woken?: boolean): void; empty(): void; idle(): void; steer(text: string): Promise<void>; send(text: string): Promise<void>; letter(): Promise<void>; other(): Promise<void>; answer(text: string): Promise<void>; answerOther(text: string): Promise<void>; stopSender(): Promise<unknown> }) => Promise<void>, during = false) {
  const s = await setup(t);
  const [a, b, c] = [s.chat('A'), s.chat('B'), s.chat('C')];
  const sdk = sdkQueue();
  let session!: ClaudeSession;
  const engine = s.runtime.engine(s.config.engine) as unknown as { start(opts: SessionOptions): object };
  const start = engine.start.bind(engine);
  engine.start = (opts) => opts.chatId !== b ? start(opts) : (session = Object.assign(Object.create(ClaudeSession.prototype), {
    opts, costBefore: 0, inTurn: false, acted: false, unanswered: false, steerTarget: 'first', queue: [], steers: [],
    done: new Promise<void>(() => {}), close() {}, input: { push: sdk.push, close() {} },
    q: { getContextUsage: () => Promise.reject(new Error('no process')) },
    // Эти случаи — о письме со своим ходом. Письмо посреди работы проверено отдельно.
    ...(during ? {} : { steer: async (target: string, text: string, images: []) => !isLetter(text) && ClaudeSession.prototype.steer.call(session, target, text, images) }),
  }));
  const feed = (msg: object) => (session as unknown as { handle(m: object): void }).handle(msg);
  const result = (extra: object = {}) => feed({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 1, total_cost_usd: 0, ...sdk.result(), ...extra });
  const woken = { origin: { kind: 'task-notification' }, queued_turn_count: 0 };
  const done = (id: string) => feed({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
  await script({
    init: (own = false) => { sdk.start(own); feed({ type: 'system', subtype: 'init', session_id: 's', model: 'm', apiKeySource: 'none' }); },
    // Claude получает взятые письма вместе с итогом инструмента.
    fold: () => { sdk.fold(); done('t'); },
    done,
    stream: (type) => feed({ type: 'stream_event', parent_tool_use_id: null, event: { type } }),
    later: () => new Promise((resolve) => setTimeout(resolve, 1700)),
    say: (text) => feed({ type: 'assistant', parent_tool_use_id: null, message: { model: 'm', content: [{ type: 'text', text }] } }),
    tool: (...ids) => feed({ type: 'assistant', parent_tool_use_id: null, message: { model: 'm', content: (ids.length ? ids : ['t']).map((id) => ({ type: 'tool_use', id, name: 'Read', input: {} })) } }),
    result: (own = false) => result(own ? woken : {}),
    empty: () => result({ ...woken, num_turns: 0 }),
    idle: () => feed({ type: 'system', subtype: 'session_state_changed', state: 'idle' }),
    steer: (text) => s.runtime.send(b, text, [], session.steerTarget),
    send: (text) => s.runtime.send(b, text),
    letter: () => s.runtime.mailSend(a, b, 'which build?'),
    other: () => s.runtime.mailSend(c, b, 'which date?'),
    answer: (text) => s.runtime.mailSend(b, a, text),
    answerOther: (text) => s.runtime.mailSend(b, c, text),
    stopSender: () => s.runtime.interrupt(a),
  });
  await s.settle();
  const { asks, unread } = s.runtime.chat(b);
  const replies = (id: string) => s.feed(id).flatMap((e) => (e.kind === 'user' && e.peer?.reply ? [e.text] : e.kind === 'system' ? [`system: ${e.text}`] : []));
  const [got, others] = [replies(a), replies(c)];
  if (!during) assert.deepEqual(s.left(b).map((e) => e.texts.join('\n\n')), got, 'marked is exactly what the sender got');
  return { got, others, marked: !!asks && unread };
}

test('Claude: what the sender of a letter gets when the user clarifies the task', async (t) => {
  const cases: [string, Parameters<typeof letterToClaude>[1], string[]][] = [
    ['read in the same turn, while an answer was being written', async (b) => {
      await b.letter(); b.init(); await b.steer('and the date?'); b.say('Build 1.8.2'); b.tool(); b.fold(); b.say('Built today'); b.result(); b.idle();
    }, ['Build 1.8.2\n\nBuilt today']],
    ['read in a turn of its own', async (b) => {
      await b.letter(); b.init(); b.say('Checking'); b.tool(); b.say('Build 1.8.2'); await b.steer('look again'); b.result(); b.init(); b.say('No, 1.9.0'); b.result(); b.idle();
    }, ['Checking\n\nBuild 1.8.2']],
    ['read, then a background task speaks', async (b) => {
      await b.letter(); b.init(); await b.steer('and the date?'); b.fold(); b.say('Build 1.8.2'); b.result(); b.init(true); b.say('Payroll export: 3 errors'); b.result(true); b.idle();
    }, ['Build 1.8.2']],
    ['a background task speaks first', async (b) => {
      await b.letter(); b.init(); await b.steer('look again'); b.say('Build 1.8.2'); b.result(); b.init(true); b.say('Payroll export: 3 errors'); b.result(true); b.init(); b.say('No, 1.9.0'); b.result(); b.idle();
    }, ['Build 1.8.2']],
    ['nothing was said', async (b) => {
      await b.letter(); b.init(); await b.steer('never mind'); b.result(); b.init(true); b.empty(); b.idle();
    }, []],
    ['nothing was said, then a background task speaks', async (b) => {
      await b.letter(); b.init(); await b.steer('never mind'); b.fold(); b.result(); b.init(true); b.say('Payroll export: 3 errors'); b.result(true); b.idle();
    }, []],
    ['before the letter: the answer to the user stays here', async (b) => {
      await b.send('salaries?'); b.init(); await b.steer('for March'); b.fold(); b.say('PRIVATE'); b.result(); b.init(true); b.empty(); b.idle();
      await b.letter(); b.init(); b.say('Build 1.8.2'); b.result(); b.idle();
    }, ['Build 1.8.2']],
    ['before a letter that already waits', async (b) => {
      await b.send('salaries?'); b.init(); await b.letter(); await b.steer('for March'); b.fold(); b.say('PRIVATE'); b.result(); b.init(true); b.empty(); b.idle();
      b.init(); b.say('Build 1.8.2'); b.result(); b.idle();
    }, ['Build 1.8.2']],
    ['a background task speaks while the letter is being handed over', async (b) => {
      await b.send('refactor'); b.init(); await b.letter(); b.say('Done'); b.result(); b.init(true); b.say('PRIVATE'); b.result(true); b.idle(); b.init(); b.say('Build 1.8.2'); b.result(); b.idle();
    }, ['Build 1.8.2']],
    ['a background task wakes a free Claude just before the letter', async (b) => {
      await b.send('refactor'); b.init(); b.say('Done'); b.result(); b.idle(); await b.letter(); b.init(true); b.say('PRIVATE'); b.result(true); b.init(); b.say('Build 1.8.2'); b.result(); b.idle();
    }, ['Build 1.8.2']],
    ['Claude reads the letter in the turn of a background task', async (b) => {
      await b.send('refactor'); b.init(); b.say('Done'); b.result(); b.idle(); await b.letter(); b.init(true); b.tool(); b.fold(); b.say('Build 1.8.2'); b.result(true); b.idle();
    }, ['Build 1.8.2']],
    ['a message of the user after the reply', async (b) => {
      await b.letter(); b.init(); await b.steer('look again'); b.fold(); b.say('Build 1.8.2'); await b.send('salaries?'); b.result(); b.idle(); b.init(); b.say('PRIVATE'); b.result(); b.idle();
    }, ['Build 1.8.2']],
    ['Claude takes the clarification late, a letter already waits', async (b) => {
      await b.send('salaries?'); b.init(); await b.letter(); b.say('PRIVATE'); await b.steer('for March'); b.result(); await b.later();
      b.init(); b.say('PRIVATE for March'); b.result(); b.init(); b.say('Build 1.8.2'); b.result(); b.idle();
    }, ['Build 1.8.2']],
    ['Claude takes the clarification late, a letter comes meanwhile', async (b) => {
      await b.send('salaries?'); b.init(); b.say('PRIVATE'); await b.steer('for March'); b.result(); await b.later(); await b.letter();
      b.init(); b.say('PRIVATE for March'); b.result(); b.init(); b.say('Build 1.8.2'); b.result(); b.idle();
    }, ['Build 1.8.2']],
    ['Claude takes a late clarification of a letter together with a message of the user', async (b) => {
      await b.letter(); b.init(); b.say('Build 1.8.2'); await b.steer('look again'); b.result(); await b.later(); await b.send('salaries?');
      b.init(); b.fold(); b.say('PRIVATE'); b.result(); b.idle();
    }, ['Build 1.8.2']],
  ];
  await Promise.all(cases.map(async ([name, script, expected]) => assert.deepEqual((await letterToClaude(t, script)).got, expected, name)));
});

test('Claude: a letter read in the middle of the work is answered by the agent itself, the words to the user stay here', async (t) => {
  const cases: [string, Parameters<typeof letterToClaude>[1], string[]][] = [
    ['read and answered in the same turn', async (b) => {
      await b.send('salaries?'); b.init(); b.tool(); await b.letter(); b.fold(); await b.answer('Build 1.8.2'); b.say('PRIVATE'); b.result(); b.idle();
    }, ['Build 1.8.2']],
    ['read after the last word of the turn, answered in the next one', async (b) => {
      await b.send('salaries?'); b.init(); b.say('PRIVATE'); await b.letter(); b.result(); b.init(); await b.answer('Build 1.8.2'); b.say('PRIVATE too'); b.result(); b.idle();
    }, ['Build 1.8.2']],
    ['read, forgotten and answered in a turn of its own', async (b) => {
      await b.send('salaries?'); b.init(); await b.letter(); b.fold(); b.say('PRIVATE'); b.result(); b.idle(); b.init(); b.say('Build 1.8.2'); b.result(); b.idle();
    }, ['Build 1.8.2']],
    ['two tools in one step, the second letter comes between them', async (b) => {
      await b.send('salaries?'); b.init(); b.tool(); await b.letter(); b.fold(); b.tool('read', 'send'); await b.letter(); b.done('read'); await b.answer('Build 1.8.2'); b.done('send'); b.fold(); b.say('PRIVATE'); b.result(); b.idle();
      b.init(); b.say('Build 1.8.3'); b.result(); b.idle();
    }, ['Build 1.8.2', 'Build 1.8.3']],
    ['a result comes while Claude is still writing the next call', async (b) => {
      await b.send('salaries?'); b.init(); b.tool(); await b.letter(); b.fold(); b.stream('message_start'); await b.letter(); b.tool('read'); b.done('read'); b.tool('send'); b.stream('message_stop'); await b.answer('Build 1.8.2'); b.done('send'); b.fold(); b.say('PRIVATE'); b.result(); b.idle();
      b.init(); b.say('Build 1.8.3'); b.result(); b.idle();
    }, ['Build 1.8.2', 'Build 1.8.3']],
    ['the message ends after the last result', async (b) => {
      await b.send('salaries?'); b.init(); b.stream('message_start'); await b.letter(); b.tool(); b.done('t'); b.stream('message_stop'); b.fold(); await b.letter(); b.tool('send'); await b.answer('Build 1.8.2'); b.done('send'); b.fold(); b.say('PRIVATE'); b.result(); b.idle();
      b.init(); b.say('Build 1.8.3'); b.result(); b.idle();
    }, ['Build 1.8.2', 'Build 1.8.3']],
    ['read in a turn that ends without a result', async (b) => {
      await b.send('salaries?'); b.init(); b.say('PRIVATE'); await b.letter(); b.result(); b.init(true); b.fold(); b.empty(); b.idle(); b.init(); b.say('Build 1.8.2'); b.result(); b.idle();
    }, ['Build 1.8.2']],
    ['answered, the next letter to a free agent has a turn of its own', async (b) => {
      await b.send('salaries?'); b.init(); await b.letter(); b.fold(); await b.answer('Build 1.8.2'); b.say('PRIVATE'); b.result(); b.idle();
      await b.letter(); b.init(); b.say('Build 1.8.3'); b.result(); b.idle();
    }, ['Build 1.8.2', 'Build 1.8.3']],
  ];
  await Promise.all(cases.map(async ([name, script, expected]) => assert.deepEqual((await letterToClaude(t, script, true)).got, expected, name)));
});

test('Claude: letters that come again and a message of the user have a turn each', async (t) => {
  const { got, others } = await letterToClaude(t, async (b) => {
    await b.send('salaries?'); b.init(); await b.letter(); await b.other(); b.fold(); b.say('PRIVATE'); b.result(); b.idle();
    b.init(); await b.send('and for May?'); b.say('Build 1.8.2'); b.result(); b.idle();
    b.init(); b.say('PRIVATE for May'); b.result(); b.idle(); // человек вперёд писем
    b.init(); b.say('Built today'); b.result(); b.idle();
  }, true);
  assert.deepEqual([got, others], [['Build 1.8.2'], ['Built today']]);
});

test('Claude: a question to the user who has joined is marked, even when the sender no longer waits', async (t) => {
  const { marked } = await letterToClaude(t, async (b) => {
    await b.letter(); b.init(); b.say('Build 1.8.2'); await b.steer('look again'); b.result(); b.init(); await b.stopSender(); b.say('Deploy to production now?'); b.result(); b.idle();
  });
  assert.equal(marked, true);
});

test('a question to the user stays open while the agent answers a letter that came with the last words', async (t) => {
  const cases: [string, boolean, Parameters<typeof letterToClaude>[1]][] = [
    ['Claude reads the letter in the next turn', true, async (b) => {
      await b.send('go'); b.init(); b.say('Deploy to production now?'); await b.letter(); b.result(); b.init(); b.tool(); await b.answer('Build 1.8.2'); b.done('t'); b.say('Answered the agent.'); b.result(); b.idle();
    }],
    ['the user has answered', false, async (b) => {
      await b.send('go'); b.init(); b.say('Deploy to production now?'); await b.letter(); b.result(); b.init(); await b.steer('yes'); b.tool(); await b.answer('Build 1.8.2'); b.fold(); b.say('Deployed.'); b.result(); b.idle();
    }],
    ['the user has answered by a message of the queue', false, async (b) => {
      await b.send('go'); b.init(); b.say('Deploy to production now?'); await b.letter(); b.result(); b.init(); await b.send('yes'); b.tool(); await b.answer('Build 1.8.2'); b.done('t'); b.say('Answered.'); b.result(); b.idle(); b.init(); b.say('Deployed.'); b.result(); b.idle();
    }],
    ['the agent asked itself and went on', false, async (b) => {
      await b.send('go'); b.init(); await b.letter(); b.say('Why does it fail?'); b.tool(); b.fold(); b.tool(); await b.answer('Build 1.8.2'); b.done('t'); b.say('Fixed.'); b.result(); b.idle();
    }],
    ['the question was for the agent of the first letter', false, async (b) => {
      await b.letter(); b.init(); b.say('Which stand do you mean?'); await b.other(); b.result(); b.init(); b.tool(); await b.answerOther('Today'); b.done('t'); b.say('Answered.'); b.result(); b.idle();
    }],
    ['asked before both letters', true, async (b) => {
      await b.send('go'); b.init(); b.say('Deploy to production now?'); b.result(); b.idle(); await b.letter(); b.init(); b.say('Build 1.8.2'); await b.other(); b.result(); b.init(); b.tool(); await b.answerOther('Today'); b.done('t'); b.say('Answered.'); b.result(); b.idle();
    }],
  ];
  await Promise.all(cases.map(async ([name, expected, script]) => assert.equal((await letterToClaude(t, script, true)).marked, expected, name)));

  // Codex читает письмо в этом же ходе.
  const s = await setup(t);
  const [a, b] = [s.chat('A'), s.chat('B')];
  await s.runtime.send(b, 'go');
  await s.tool(a, 'send_message', { chat: b, message: 'Which build?' });
  const { events } = s.session(b).opts;
  events.entry({ kind: 'assistant', text: 'Deploy to production now?' });
  events.steerRead!();
  await s.tool(b, 'send_message', { chat: a, message: '1.8.2' });
  events.entry({ kind: 'tool_use', toolUseId: 't', name: 'MCP', summary: 'remotellm / send_message' }); // Codex сообщает о вызове позже
  await s.finish(b, 'Answered the agent.');
  assert.equal(s.runtime.chat(b).asks, true);
  await s.runtime.send(b, 'yes');
  await s.finish(b, 'Deployed.');
  assert.equal(s.runtime.chat(b).asks, false);
  // Вопрос в ходе по письму обращён к агенту, который его прислал.
  const c = s.chat('C');
  await s.tool(a, 'send_message', { chat: b, message: 'Is it ready?' });
  await s.tool(c, 'send_message', { chat: b, message: 'Which date?' });
  events.entry({ kind: 'assistant', text: 'Which stand do you mean?' });
  events.steerRead!();
  await s.finish(b, 'Answered.');
  assert.equal(s.runtime.chat(b).asks, false);
});

test('Claude: the turn result names the message it answers, a turn of its own names none', () => {
  const { session, turn, init, result, ends, pushed } = claude();
  session.send('user', []);
  session.send('letter', [], 'm1');
  session.send('user again', []);
  turn();
  turn();
  turn();
  init(true); // агента разбудила его фоновая задача
  result({ origin: { kind: 'task-notification' } });
  assert.deepEqual(pushed, ['user', 'letter', 'user again']);
  assert.deepEqual(ends, [undefined, 'm1', undefined, undefined]);
});

test('Claude: the result of a background task is not the answer to a message sent at that moment', () => {
  const { session, turn, init, result, fold, ends, queued, pushed } = claude();
  session.send('letter', [], 'm1');
  session.send('letter 2', [], 'm2');
  init(true);
  result({ origin: { kind: 'task-notification' }, queued_turn_count: 0 }); // так отвечает настоящий SDK, хотя письмо ждёт
  assert.deepEqual([ends, queued, pushed], [[undefined], [true], ['letter']], 'the next message waits for its own turn');
  turn();
  turn();
  assert.deepEqual(ends, [undefined, 'm1', 'm2']);
  // Claude прочитал сообщение в этом же ходе: другого итога не будет.
  session.send('letter 3', [], 'm3');
  init(true);
  fold();
  result({ origin: { kind: 'task-notification' }, queued_turn_count: 0 });
  assert.deepEqual([ends.at(-1), queued.at(-1)], ['m3', false]);
});

test('Claude: a clarification that has been read does not hold the end of the turn', async () => {
  const { session, init, result, fold, ends, queued } = claude();
  session.send('user', []);
  init();
  await session.steer(session.steerTarget, 'more', []);
  fold();
  result();
  assert.deepEqual([ends, queued], [[undefined], [false]]);
});

test('Claude: a command that names no message still ends its turn', () => {
  const { session, init, result, ends, queued } = claude();
  session.send('/context', []);
  init();
  result({ user_message_uuids: undefined });
  assert.deepEqual([ends, queued], [[undefined], [false]]);
});

test('Codex: the mail server is set up for this run only, the key stays out of the command line', () => {
  const runs: { env?: Record<string, string>; config?: string[] }[] = [];
  const engine = new CodexEngine({ anyProjectDir: () => undefined, saveImage: () => undefined }, (_cwd, env, config) => {
    runs.push({ env, config });
    throw new Error('not started');
  });
  const opts = { cwd: process.cwd(), sessionId: 's', resume: false, permissionMode: 'default' as const, events: {} as SessionOptions['events'] };
  assert.throws(() => engine.start({ ...opts, mail: { url: 'http://127.0.0.1:1/api/agents/c/mcp', key: 'secret' } }));
  assert.throws(() => engine.start(opts));
  assert.deepEqual(runs[0].config, [
    'mcp_servers.remotellm.url="http://127.0.0.1:1/api/agents/c/mcp"',
    'mcp_servers.remotellm.bearer_token_env_var="REMOTELLM_MAIL_KEY"',
    'mcp_servers.remotellm.default_tools_approval_mode="approve"',
  ]);
  assert.equal(runs[0].env?.REMOTELLM_MAIL_KEY, 'secret');
  assert.deepEqual(runs[1], { env: undefined, config: undefined });
});
