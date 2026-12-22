/**
 * Реплики Claude по ходу работы приходят блоками thinking с пометкой narration_block_indexes.
 * Последовательность событий записана с настоящего SDK 0.3.355 и claude-opus-5-6.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { historyEntries } from '../src/engines/claude/convert.js';
import { ClaudeSession } from '../src/engines/claude/index.js';
import type { Entry } from '../src/store.js';

const thinking = (text: string) => ({ type: 'thinking', thinking: text, signature: 'x' });
const tool = { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } };
const seen = (entries: Entry[]) => entries.map((e) => (e.kind === 'assistant' ? e.text : e.kind));

/** Настоящий разбор событий без процесса Claude Code: что попало в ленту. */
function feed(messages: { content: object[]; [field: string]: unknown }[]) {
  const entries: Entry[] = [];
  const events = { entry: (e: Entry) => entries.push(e), model() {}, delta() {} };
  const session = Object.assign(Object.create(ClaudeSession.prototype), { opts: { events } });
  for (const { content, ...rest } of messages) {
    session.handle({ type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-opus-5-6', content }, ...rest });
  }
  return seen(entries);
}

test('a remark between commands is shown, the thinking before it is not', () => {
  assert.deepEqual(feed([
    { content: [thinking('')], thinking_display: 'updates' },
    { content: [thinking('The level sets the sliders.\n\n')], narration_block_indexes: [0], thinking_display: 'updates' },
    { content: [tool] },
    { content: [{ type: 'text', text: 'Done.' }] },
  ]), ['The level sets the sliders.', 'tool_use', 'Done.']);
});

test('thinking with text but without the mark stays hidden', () => {
  assert.deepEqual(feed([
    { content: [thinking('Summary of my thoughts')], thinking_display: 'summarized' },
    { content: [tool] },
  ]), ['tool_use']);
});

test('the mark points at one block of several', () => {
  assert.deepEqual(feed([{ content: [thinking('hidden'), thinking('shown'), tool], narration_block_indexes: [1] }]), ['shown', 'tool_use']);
});

test('an empty remark adds nothing, a remark of a subagent stays out of the chat', () => {
  assert.deepEqual(feed([
    { content: [thinking('\n')], narration_block_indexes: [0] },
    { content: [thinking('from a subagent')], narration_block_indexes: [0], parent_tool_use_id: 'toolu_9' },
  ]), []);
});

test('an imported session keeps the remarks', () => {
  const message = { content: [thinking(''), thinking('The level sets the sliders.\n\n'), tool] };
  assert.deepEqual(seen(historyEntries('assistant', message)), ['The level sets the sliders.', 'tool_use']);
});
