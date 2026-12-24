/** Хуки Claude: список, общий выключатель проекта и записи о запусках. События записаны с SDK 0.3.355. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { loadConfig } from '../src/config.js';
import type { ProjectHook, SessionOptions } from '../src/engine.js';
import { hookOutcome, HookRuns, listHooks } from '../src/engines/claude/hooks.js';
import { ClaudeSession } from '../src/engines/claude/index.js';
import { ENGINES } from '../src/engines/index.js';
import { createApi } from '../src/http.js';
import { Media } from '../src/media.js';
import { Runtime } from '../src/runtime.js';
import { Store } from '../src/store.js';

/** Настройки по источникам, как их отдаёт SDK. Наш выключатель — flagSettings. */
function settings(files: Record<string, boolean> = {}, flags: unknown[] = []) {
  return {
    getSettings: async () => ({
      sources: [...Object.entries(files), ['flagSettings', true] as const]
        .map(([source, disableAllHooks]) => ({ source, settings: { disableAllHooks } })),
    }),
    applyFlagSettings: async (value: { disableAllHooks: unknown }) => { flags.push(value.disableAllHooks); },
  };
}

test('hooks turned off in the settings files stay off in the list', async () => {
  const row = { event: 'Stop', matcher: '', source: 'projectSettings', sourceLabel: '', type: 'command', displayText: 'x', commandText: 'x' };
  const enabled = async (files: Record<string, boolean>) =>
    (await listHooks({ ...settings(files), getHooksListing: async () => ({ hooks: [row] }) } as unknown as Query))[0].enabled;
  assert.equal(await enabled({}), true, 'the list is read with our own switch off');
  assert.equal(await enabled({ projectSettings: true }), false);
  assert.equal(await enabled({ userSettings: true, localSettings: false }), true, 'the closest file wins');
});

test('a session started without hooks runs them again after the switch', async () => {
  const change = async (off: boolean, hooksOff?: boolean, files?: Record<string, boolean>) => {
    const flags: unknown[] = [];
    const session = Object.assign(Object.create(ClaudeSession.prototype), { opts: { hooksOff }, q: settings(files, flags) }) as ClaudeSession;
    await session.setHooksOff(off);
    return flags;
  };
  assert.deepEqual(await change(true), [true]);
  assert.deepEqual(await change(false), [null]);
  assert.deepEqual(await change(false, true), [false], 'null would keep them off');
  assert.deepEqual(await change(false, true, { userSettings: true }), [null], 'the settings file has the last word');
});

test('the hook list keeps Claude order and names files, events and commands for the app', async () => {
  const command = 'node ${CLAUDE_PROJECT_DIR}/.tools/check.mjs';
  const row = { matcher: '', source: 'projectSettings', sourceLabel: 'Project settings', type: 'command', timeout: 15 };
  const q = { ...settings(), getHooksListing: async () => ({ hooks: [
    { ...row, event: 'PreToolUse', matcher: 'Bash', displayText: command, commandText: command },
    { ...row, event: 'Stop', source: 'userSettings', displayText: 'Sound', commandText: 'play done', statusMessage: 'Sound', disabled: true },
    { ...row, event: 'Stop', source: 'pluginHook', sourceLabel: 'Plugin hooks', pluginName: 'review', displayText: 'x', commandText: 'x' },
  ] }) } as unknown as Query;
  const [a, b, c] = await listHooks(q);
  assert.equal(a.title, 'node .tools/check.mjs');
  assert.equal(a.command, command);
  assert.deepEqual([a.event, a.matcher, a.source, a.enabled], ['preToolUse', 'Bash', '.claude/settings.json', true]);
  assert.deepEqual([b.title, b.source, b.enabled, b.trusted], ['Sound', '~/.claude/settings.json', false, false]);
  assert.equal(c.source, 'review');
  assert.equal(new Set([a, b, c].map((h) => h.key)).size, 3);
  assert.equal((await listHooks(q))[0].hash, a.hash);
  await assert.rejects(listHooks({} as Query), { status: 409 });
});

test('a hook run becomes one feed action without its output', () => {
  const runs = new HookRuns();
  const base = { type: 'system' as const, hook_id: 'run-1', hook_name: 'PreToolUse:Bash', hook_event: 'PreToolUse', session_id: 's', uuid: '0-0-0-0-0' as const };
  const start = runs.entry({ ...base, subtype: 'hook_started' });
  const end = runs.entry({ ...base, subtype: 'hook_response', output: '', stdout: '', stderr: 'secret path\n', exit_code: 2, outcome: 'error' });
  assert.ok(start.kind === 'hook' && end.kind === 'hook');
  assert.deepEqual([start.runId, start.event, start.title, start.status], ['run-1', 'preToolUse', 'PreToolUse:Bash', 'running']);
  assert.deepEqual([end.runId, end.status, end.details?.counts], ['run-1', 'blocked', { feedback: 1 }]);
  assert.ok(end.durationMs! >= 0 && end.details!.completedAt! >= end.details!.startedAt!);
  assert.doesNotMatch(JSON.stringify([start, end]), /secret/);
});

test('the outcome of a hook follows the rules of Claude Code', () => {
  const run = (hook_event: string, exit_code: number, stdout = '', stderr = '') =>
    hookOutcome({ hook_event, exit_code, stdout, stderr, outcome: exit_code ? 'error' : 'success' });
  const json = (value: object) => JSON.stringify(value);
  assert.deepEqual(run('PreToolUse', 0), { status: 'completed', counts: {} });
  assert.deepEqual(run('PreToolUse', 1, '', 'boom'), { status: 'failed', counts: { error: 1 } });
  assert.equal(run('PreToolUse', 0, json({ hookSpecificOutput: { permissionDecision: 'deny' } })).status, 'blocked');
  assert.equal(run('Stop', 0, json({ decision: 'block', reason: 'tests' })).status, 'blocked');
  assert.deepEqual(run('PostToolUse', 2, '', 'look'), { status: 'completed', counts: { feedback: 1 } }, 'the tool has already run');
  assert.deepEqual(run('PostToolBatch', 2, '', 'enough'), { status: 'stopped', counts: { stop: 1, feedback: 1 } }, 'the agent stops here');
  assert.equal(run('Setup', 2, '', 'note').status, 'completed', 'only the user sees the note');
  assert.deepEqual(run('UserPromptSubmit', 0, 'plain text').counts, { context: 1 });
  assert.deepEqual(run('PostToolUse', 0, 'plain text').counts, {});
  assert.deepEqual(run('PostToolUse', 0, json({ hookSpecificOutput: { additionalContext: 'note' } })).counts, { context: 1 });
  assert.deepEqual(run('Stop', 0, json({ continue: false })), { status: 'stopped', counts: { stop: 1 } });
  assert.equal(hookOutcome({ hook_event: 'Stop', stdout: '', stderr: '', outcome: 'cancelled' }).status, 'stopped');
});

test('one switch turns the hooks of a project off: in open sessions, new sessions and new chats', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'remote-claude-hooks-'));
  const config = loadConfig(join(dir, 'config.json'));
  config.engine = 'hooks-together';
  config.defaultPermissionMode = 'default';
  const started: SessionOptions[] = [];
  const live: string[] = [];
  let inFile = true;
  const hook = (enabled: boolean): ProjectHook => ({ key: 'k', hash: 'h', title: 'Check', event: 'stop', command: 'check', enabled, trusted: enabled });
  const changes: unknown[] = [];
  const engine = (id: string, hooksTogether: boolean) => () => ({
    id, displayName: id, agentName: id, hooksTogether, models: async () => [], permissionModes: ['default' as const],
    projectHooks: async (_cwd: string, change?: unknown) => { changes.push(change); return [hook(inFile)]; },
    start(opts: SessionOptions) {
      started.push(opts);
      return {
        done: new Promise<void>(() => {}), close() {}, send() {}, async interrupt() {}, async setPermissionMode() {}, async setModel() {}, async setEffort() {},
        async setHooksOff(off: boolean) { live.push(`${opts.chatId === a.id ? 'a' : 'other'}:${off}`); },
      };
    },
  });
  ENGINES['hooks-together'] = engine('hooks-together', true);
  ENGINES['hooks-each'] = engine('hooks-each', false);
  const listeners = { onChat() {}, onEntry() {} };
  const store = new Store(dir, listeners);
  const media = new Media(dir);
  const runtime = new Runtime(config, store, media, () => {});
  const server = createServer(createApi(config, store, runtime, media));
  t.after(() => {
    server.close();
    delete ENGINES['hooks-together'];
    delete ENGINES['hooks-each'];
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  const call = async (id: string, body?: object) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/chats/${id}/hooks`, {
      method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + config.token, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, list: (await res.json()) as ProjectHook[] };
  };
  const projectId = config.projects[0].id;
  const a = runtime.createChat(projectId);
  const b = runtime.createChat(projectId);
  const each = store.create({ projectId, engine: 'hooks-each', title: 'each', permissionMode: 'default' });
  const other = store.create({ projectId: 'other', engine: 'hooks-together', title: 'other', permissionMode: 'default' });
  assert.equal(runtime.agentOf(a).hooks, 'all');
  assert.equal(runtime.agentOf(each).hooks, 'each');

  await runtime.send(a.id, 'start');
  assert.equal(started[0].hooksOff, undefined);
  assert.equal((await call(a.id)).list[0].enabled, true);
  const off = await call(a.id, { enabled: false });
  assert.deepEqual([off.status, off.list[0].enabled, off.list[0].trusted], [200, false, false]);
  assert.deepEqual(live, ['a:true'], 'the open session stops running hooks at once');
  assert.equal((await call(b.id)).list[0].enabled, false);
  assert.equal((await call(each.id)).list[0].enabled, true, 'an agent with its own switches is not affected');
  assert.equal(new Store(dir, listeners).get(b.id)?.hooksOff, true, 'survives a restart');
  assert.equal(store.get(other.id)?.hooksOff, undefined);
  await runtime.send(b.id, 'start');
  assert.equal(started[1].hooksOff, true);
  assert.equal(runtime.createChat(projectId).hooksOff, true);

  assert.equal((await call(a.id, { enabled: true })).status, 400, 'turning on needs a confirmation');
  assert.equal((await call(a.id, { key: 'k', hash: 'h', enabled: false })).status, 409, 'one hook cannot be turned off');
  const on = await call(a.id, { enabled: true, confirmed: true });
  assert.deepEqual([on.status, on.list[0].enabled], [200, true]);
  assert.deepEqual(live.slice(1).sort(), ['a:false', 'other:false']);
  inFile = false;
  assert.equal((await call(a.id, { enabled: true, confirmed: true })).status, 409, 'hooks are off in the settings file');
  assert.ok(changes.every((change) => change === undefined), 'the engine is never asked to change one hook');
  assert.equal((await call(each.id, { key: 'k', hash: 'h', enabled: false })).status, 200);
  assert.deepEqual(changes.at(-1), { key: 'k', hash: 'h', enabled: false });
});
