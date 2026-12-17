import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../src/store.js';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'remote-page-'));
  const store = new Store(dir, { onChat() {}, onEntry() {} });
  const chat = store.create({ projectId: 'p', engine: 'claude', title: 't', permissionMode: 'default' });
  return { dir, store, id: chat.id };
}

const seqs = (list: { seq: number }[]) => list.map((e) => e.seq);

test('лента порциями: последние записи, ранние до before, новые после after', (t) => {
  const { dir, store, id } = setup();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (let i = 1; i <= 10; i++) store.append(id, { kind: 'user', text: `m${i}` });

  assert.deepEqual(seqs(store.page(id, { limit: 3 })), [8, 9, 10]);
  assert.deepEqual(seqs(store.page(id, { before: 8, limit: 3 })), [5, 6, 7]);
  assert.deepEqual(seqs(store.page(id, { before: 3, limit: 3 })), [1, 2]);
  assert.deepEqual(seqs(store.page(id, { before: 1, limit: 3 })), []);
  // Догоняем после переподключения: всё новое, если влезает в порцию, иначе только последние.
  assert.deepEqual(seqs(store.page(id, { after: 8, limit: 3 })), [9, 10]);
  assert.deepEqual(seqs(store.page(id, { after: 2, limit: 3 })), [8, 9, 10]);
  assert.deepEqual(seqs(store.page('missing', { limit: 3 })), []);
});

test('последняя порция дотягивается до ожидающего запроса разрешения', (t) => {
  const { dir, store, id } = setup();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  store.append(id, { kind: 'user', text: 'go' });
  store.append(id, { kind: 'permission', requestId: 'r1', toolName: 'Bash', title: 'Run', detail: 'ls', canAlways: false });
  for (let i = 0; i < 6; i++) store.append(id, { kind: 'system', text: `n${i}` });

  assert.deepEqual(seqs(store.page(id, { limit: 3 })), [6, 7, 8]);
  assert.deepEqual(seqs(store.page(id, { limit: 3, keep: ['r1'] })), [2, 3, 4, 5, 6, 7, 8]);
  // Запрос уже в окне — лишнего не берём.
  assert.deepEqual(seqs(store.page(id, { limit: 7, keep: ['r1'] })), [2, 3, 4, 5, 6, 7, 8]);
});
