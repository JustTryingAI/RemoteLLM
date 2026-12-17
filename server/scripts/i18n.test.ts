import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadConfig } from '../src/config.js';
import type { SessionOptions } from '../src/engine.js';
import { permissionDetail } from '../src/engines/claude/convert.js';
import { ENGINES } from '../src/engines/index.js';
import { HttpError } from '../src/errors.js';
import { l10nOf, localized, requestLang, t, texts } from '../src/i18n/index.js';
import { Media } from '../src/media.js';
import { Runtime } from '../src/runtime.js';
import { notice, Store } from '../src/store.js';

const req = (headers: Record<string, string>) => ({ headers }) as unknown as IncomingMessage;

test('request language: X-Lang, then Accept-Language, then English', () => {
  assert.equal(requestLang(req({})), 'en');
  assert.equal(requestLang(req({ 'x-lang': 'ru' })), 'ru');
  assert.equal(requestLang(req({ 'x-lang': 'ru-RU' })), 'ru');
  assert.equal(requestLang(req({ 'x-lang': 'de', 'accept-language': 'de-DE, ru;q=0.5' })), 'ru');
  assert.equal(requestLang(req({ 'accept-language': 'ru;q=0.3, en;q=0.9' })), 'en');
  assert.equal(requestLang(req({ 'accept-language': 'de, fr' })), 'en');
});

test('texts: placeholders, nested translated params, l10n only where the text differs', () => {
  assert.equal(t('en', 'fieldRequired', { field: 'text' }), 'Field text is required');
  assert.equal(t('ru', 'fieldRequired', { field: 'text' }), 'Поле text обязательно');
  const settings = { en: 'model x', ru: 'модель x' };
  assert.deepEqual(texts('queuedSettings', { settings }), { en: 'Queued: model x', ru: 'В очереди: модель x' });
  assert.deepEqual(localized({ title: texts('chatNotFound'), detail: 'same everywhere' }), {
    title: 'Chat not found', detail: 'same everywhere', l10n: { ru: { title: 'Чат не найден' } },
  });
  assert.equal(l10nOf({ a: 'plain', b: { en: 'x', ru: 'x' } }), undefined);
  const err = new HttpError(404, 'projectNotFound', { id: 'p' });
  assert.equal(err.message, 'Project p not found');
  assert.equal(err.text('ru'), 'Проект p не найден');
});

test('Claude permission detail is translated only when it has server-made parts', () => {
  assert.equal(permissionDetail('Bash', { command: 'ls' }), 'ls');
  const empty = permissionDetail('Write', { file_path: 'a.txt', content: '' });
  assert.ok(typeof empty === 'object' && empty.en.endsWith('(empty file)') && empty.ru.endsWith('(пустой файл)'));
});

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'remote-i18n-'));
  const config = loadConfig(join(dir, 'config.json'));
  config.engine = 'i18n-fixture';
  config.defaultPermissionMode = 'default';
  const starts: SessionOptions[] = [];
  ENGINES[config.engine] = () => ({
    id: 'i18n-fixture', displayName: 'Fixture', agentName: 'Fixture',
    models: async () => [], permissionModes: ['default'],
    modeDescriptions: [{ id: 'default', title: texts('codexModeDefault'), hint: 'plain hint' }],
    start(opts) {
      starts.push(opts);
      let close!: () => void;
      return {
        done: new Promise<void>(resolve => { close = resolve; }),
        close() { close(); }, send() {},
        async interrupt() {}, async setPermissionMode() {}, async setModel() {}, async setEffort() {},
      };
    },
  });
  const store = new Store(dir, { onChat() {}, onEntry() {} });
  const runtime = new Runtime(config, store, new Media(dir), () => {});
  t.after(async () => {
    runtime.shutdown();
    await new Promise(resolve => setImmediate(resolve));
    delete ENGINES[config.engine];
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, runtime, store, starts, projectId: config.projects[0].id };
}

test('chat entries carry every language; interrupted turns are marked with a code', async t => {
  const { dir, runtime, store, starts, projectId } = setup(t);

  // Заголовок по умолчанию — на языке создавшего; первое сообщение заменяет его на любом языке.
  const ru = runtime.createChat(projectId, undefined, undefined, 'ru');
  assert.equal(ru.title, 'Новый чат');
  const en = runtime.createChat(projectId);
  assert.equal(en.title, 'New chat');
  await runtime.send(ru.id, 'hello there');
  assert.equal(runtime.chat(ru.id).title, 'hello there');
  assert.equal(runtime.chat(ru.id).lastPreview, 'You: hello there');
  assert.equal(runtime.chat(ru.id).l10n?.ru?.lastPreview, 'Ты: hello there');

  // Подписи режимов движка: английский в полях, русский в l10n.
  const mode = runtime.agentOf().modes?.[0];
  assert.deepEqual(mode, { id: 'default', title: 'Read with approval', hint: 'plain hint', l10n: { ru: { title: 'Чтение с запросами' } } });

  // Запрос разрешения: заголовок и «где действует» — на всех языках.
  void starts[0].events.ask({
    toolName: 'Bash', title: texts('claudeWantsTool', { tool: 'Bash' }), detail: 'ls',
    always: { rule: 'Bash(ls)', scope: texts('scopeProject') },
  });
  const perm = store.entries(ru.id).find((e) => e.kind === 'permission');
  assert.ok(perm && perm.kind === 'permission');
  assert.equal(perm.title, 'Claude wants to use Bash');
  assert.deepEqual(perm.always, { rule: 'Bash(ls)', scope: 'in this project' });
  assert.deepEqual(perm.l10n, { ru: { title: 'Claude хочет использовать Bash', 'always.scope': 'в этом проекте' } });

  store.append(en.id, notice('autoOff'));
  const last = store.entries(en.id).at(-1);
  assert.deepEqual(last && { kind: last.kind, text: 'text' in last ? last.text : '', l10n: last.l10n },
    { kind: 'system', text: 'Auto mode is off.', l10n: { ru: { text: 'Режим «Авто» выключен.' } } });

  // После перезапуска сервера прерванный ход помечен кодом, а не только текстом.
  const restarted = new Store(dir, { onChat() {}, onEntry() {} });
  restarted.recoverAfterRestart();
  const interrupted = restarted.entries(ru.id).at(-1);
  assert.ok(interrupted?.kind === 'system');
  assert.equal(interrupted.code, 'interrupted');
  assert.equal(interrupted.text, 'The server restarted and the turn was interrupted. You can write again.');
  assert.equal(interrupted.l10n?.ru?.text, 'Сервер перезапустился, ход прерван. Можно написать снова.');
});
