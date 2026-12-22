import assert from 'node:assert/strict';
import test from 'node:test';
import { agentStatus, isOlder, latestVersion } from '../src/agentStatus.js';
import type { AgentAbout, Engine } from '../src/engine.js';
import { sdkClaudeVersion } from '../src/engines/claude/index.js';

const engine = (about?: () => Promise<AgentAbout>) => ({ id: 'x', agentName: 'X', displayName: 'X CLI', about }) as unknown as Engine;
const about = (extra: Partial<AgentAbout> = {}) => async () => ({
  signedIn: true, account: 'Plan', version: '0.178.0', npmPackage: 'x', updateCommand: 'up', loginCommand: 'login', ...extra,
});

test('the Claude Code version is read from the installed SDK', () => {
  assert.match(sdkClaudeVersion() ?? '', /^\d+\.\d+\.\d+/);
});

test('versions are compared as numbers', () => {
  for (const [a, b, expected] of [
    ['0.178.0', '0.179.0', true], ['0.99.0', '0.179.0', true], ['0.179.0', '0.99.0', false],
    ['2.1.355', '2.1.355', false], ['2.2.0', '2.1.355', false], ['1.9.9', '2.0.0', true], ['0.179.0-alpha.1', '0.179.0', false],
  ] as const) assert.equal(isOlder(a, b), expected, `${a} -> ${b}`);
});

test('a signed-in agent shows the plan, both versions and the command', async () => {
  const s = await agentStatus(engine(about()), true, async () => '0.179.0');
  assert.deepEqual(s, { id: 'x', name: 'X', product: 'X CLI', isDefault: true, state: 'ready', account: 'Plan',
    version: '0.178.0', latest: '0.179.0', outdated: true, updateCommand: 'up', loginCommand: 'login' });
});

test('signed out, missing and silent agents are told apart; the registry may be offline', async () => {
  const out = await agentStatus(engine(about({ signedIn: false })), false, async () => undefined);
  assert.deepEqual([out.state, out.account, out.latest, out.outdated], ['signedOut', undefined, undefined, undefined]);
  assert.equal((await agentStatus(engine(async () => { throw new Error('ENOENT'); }), false)).state, 'unavailable');
  assert.equal((await agentStatus(engine(), false)).state, 'unavailable');
});

test('the registry answer is checked and cached, a failure is not', async () => {
  let calls = 0;
  const reply = (body: unknown, ok = true) => (async () => { calls++; return { ok, json: async () => body }; }) as unknown as typeof fetch;
  assert.equal(await latestVersion('a', reply({ version: '<script>' })), undefined);
  assert.equal(await latestVersion('a', reply({}, false)), undefined);
  assert.equal(await latestVersion('a', reply({ version: '1.2.3' })), '1.2.3');
  assert.equal(await latestVersion('a', reply({ version: '9.9.9' })), '1.2.3');
  assert.equal(calls, 3);
});
