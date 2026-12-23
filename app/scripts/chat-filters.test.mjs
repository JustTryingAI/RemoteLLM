// Run with Node 22.18+ from app/ using node --test scripts/chat-filters.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { chatFilters } from '../src/chatFilters.ts';

function chat(projectId, status, extra = {}) {
  return { projectId, status, title: 'Chat', updatedAt: '2026-12-15', ...extra };
}

test('a different project cannot inflate the selected project’s counters', () => {
  const chats = { a: chat('a', 'idle'), b: chat('b', 'working'), c: chat('b', 'waiting') };
  const selected = chatFilters(chats, 'a', '', 'all');
  assert.deepEqual(selected.counts, { working: 0, attention: 0 });
  assert.deepEqual(selected.list, [chats.a]);
  assert.deepEqual(selected.indicators.get('b'), new Set(['working', 'attention']));
  assert.deepEqual(chatFilters(chats, null, '', 'all').counts, { working: 1, attention: 1 });
});

test('each count predicts the matching rows after search by title or preview', () => {
  const chats = {
    error: chat('a', 'error', { lastPreview: 'Сборка не прошла', unread: true }),
    asking: chat('a', 'waiting', { title: 'Сборка', unread: true }),
    busy: chat('a', 'working', { title: 'сборка', unread: true }),
    other: chat('a', 'working'),
    outside: chat('b', 'working', { title: 'Сборка' }),
  };
  for (const project of ['a', 'b', null]) {
    for (const query of ['', ' СБОРКА ', 'absent']) {
      const all = chatFilters(chats, project, query, 'all');
      for (const filter of ['working', 'attention']) {
        const picked = chatFilters(chats, project, query, filter);
        assert.equal(all.counts[filter], picked.list.length);
        assert.deepEqual(picked.counts, all.counts);
        assert.deepEqual(picked.indicators, all.indicators);
      }
    }
  }
  const visible = chatFilters(chats, 'a', ' СБОРКА ', 'all');
  assert.deepEqual(visible.list, [chats.asking, chats.error, chats.busy]);
  assert.deepEqual(visible.counts, { working: 1, attention: 2 });
  assert.ok(!visible.indicators.get('a').has('done'));
});

test('the last unread idle chat controls the green indicator across engines', () => {
  const chats = {
    one: chat('a', 'idle', { unread: true, agent: { id: 'claude' } }),
    two: chat('a', 'idle', { unread: true, agent: { id: 'codex' } }),
    busy: chat('a', 'working'),
    blocked: chat('a', 'waiting'),
    archived: chat('a', 'idle', { unread: true, archived: true }),
  };
  function states() { return chatFilters(chats, 'b', 'other', 'attention').indicators.get('a'); }
  assert.deepEqual(states(), new Set(['done', 'working', 'attention']));
  chats.one.unread = false;
  assert.ok(states().has('done'));
  chats.two.unread = false;
  assert.ok(!states().has('done'));
  chats.busy.status = 'idle';
  chats.busy.unread = true;
  assert.deepEqual(states(), new Set(['done', 'attention']));
});

test('a reply that ends with a question asks for attention until it is read', () => {
  const chats = {
    question: chat('a', 'idle', { unread: true, asks: true }),
    background: chat('b', 'idle', { unread: true, asks: true, background: 1 }),
    busy: chat('c', 'working', { unread: true, asks: true }),
  };
  const view = (filter = 'all') => chatFilters(chats, null, '', filter);
  assert.deepEqual(view().indicators.get('a'), new Set(['attention']));
  assert.deepEqual(view().indicators.get('b'), new Set(['attention']));
  assert.deepEqual(view().indicators.get('c'), new Set(['working']));
  assert.deepEqual(view().counts, { working: 1, attention: 2 });
  assert.deepEqual(view('attention').list, [chats.question, chats.background]);
  chats.question.unread = false;
  chats.background.unread = false;
  assert.equal(view().indicators.get('a'), undefined);
  assert.deepEqual(view().indicators.get('b'), new Set(['working']));
});

test('an archive alone leaves an empty home screen', () => {
  const chats = { a: chat('a', 'error', { archived: true }), b: chat('b', 'working', { archived: true }) };
  const home = chatFilters(chats, null, '', 'all');
  assert.equal(home.hasChats, false);
  assert.equal(home.indicators.size, 0);
  assert.deepEqual(home.list, []);
  assert.deepEqual(home.counts, { working: 0, attention: 0 });
});
