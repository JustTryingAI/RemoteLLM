import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { projectHooks } from '../src/engines/codex/hooks.js';
import type { Launch } from '../src/engines/codex/rpc.js';

test('хуки проекта: выбор версии, отключение, изоляция другого проекта', { skip: !process.env.TEST_CODEX_HOOKS }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'remote-hooks-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const home = path.join(root, 'profile');
  mkdirSync(home);
  const projects = ['one.demo', 'two'].map(name => path.join(root, name));
  const config = path.join(home, 'config.toml');
  writeFileSync(config, projects.map(p => "[projects.'" + p + "']\ntrust_level='trusted'\n").join('') +
    "[hooks.state.other]\nenabled=false\n");
  function commands(dir: string, command: string) {
    writeFileSync(path.join(dir, '.codex', 'hooks.json'), JSON.stringify({
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command }] }] },
    }));
  }
  for (const dir of projects) {
    mkdirSync(path.join(dir, '.git'), { recursive: true });
    mkdirSync(path.join(dir, '.codex'));
    commands(dir, 'echo demo');
  }
  const run: Launch = cwd => spawn(process.platform === 'win32' ? 'codex.exe' : 'codex',
    ['app-server', '--listen', 'stdio://'], { cwd, env: { ...process.env, CODEX_HOME: home }, windowsHide: true });
  const [a, b] = projects;
  const [first] = await projectHooks(run, a);
  assert.equal(first.trusted, false);
  assert.equal(first.source, '.codex/hooks.json');
  assert.equal(first.manifest.command, 'echo demo');
  assert.equal(first.manifest.type, 'command');
  const original = readFileSync(config, 'utf8');
  assert.equal((await projectHooks(run, a))[0].manifest.eventName, first.event);
  assert.equal(readFileSync(config, 'utf8'), original);
  const approve = { key: first.key, hash: first.hash, enabled: true };
  await assert.rejects(projectHooks(run, b, approve));
  assert.equal((await projectHooks(run, a, approve))[0].trusted, true);
  assert.equal((await projectHooks(run, b))[0].trusted, false);
  commands(a, 'echo changed');
  await assert.rejects(projectHooks(run, a, approve));
  const [changed] = await projectHooks(run, a);
  assert.equal(changed.trusted, false);
  const [off] = await projectHooks(run, a, { ...approve, hash: changed.hash, enabled: false });
  assert.equal(off.manifest.command, 'echo changed');
  assert.equal(off.enabled, false);
  assert.equal(off.trusted, false);
  assert.match(readFileSync(config, 'utf8'), /hooks.state.other/);
});
