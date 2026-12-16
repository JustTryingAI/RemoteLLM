import test from 'node:test';
import assert from 'node:assert/strict';
import { hookDetails } from '../src/engines/codex/hookDetails.js';

test('результат без сообщений отличается от отсутствующих сведений', () => {
  assert.deepEqual(hookDetails({ status: 'completed', entries: [] }), { counts: {} });
  assert.equal(hookDetails({ status: 'completed' }), undefined);
  assert.equal(hookDetails({ status: 'running', entries: [] }), undefined);
  assert.equal(hookDetails({ entries: null, startedAt: -1, completedAt: Infinity }), undefined);
});

test('пропускаем только известные поля и категории, не сохраняем произвольные строки', () => {
  const details = hookDetails({
    handlerType: 'private', executionMode: 'private', scope: 'private', source: 'private',
    startedAt: 1800000000, completedAt: 1799999999, sourcePath: 'private', status: 'blocked',
    entries: [null, 'private', { kind: 'constructor' }, { kind: 'feedback', text: 'private' },
      { kind: 'warning' }, { kind: 'stop' }, { kind: 'warning' }],
  });
  assert.deepEqual(details, { startedAt: 1800000000000, counts: { other: 3, feedback: 1, warning: 2, stop: 1 } });
});
