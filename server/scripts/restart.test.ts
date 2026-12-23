import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { SERVER_ROOT } from '../src/config.js';
import { HttpError } from '../src/errors.js';
import { Restarter } from '../src/restart.js';
import { Store } from '../src/store.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function tempStore(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'remote-restart-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return new Store(dir, { onChat() {}, onEntry() {} });
}

test('restart waits until no chat is busy, asks the supervisor once and notes the outcome', async (t) => {
  const store = tempStore(t);
  const a = store.create({ projectId: 'p', engine: 'claude', title: 'A', permissionMode: 'default' });
  const b = store.create({ projectId: 'p', engine: 'claude', title: 'B', permissionMode: 'default' });
  store.update(a.id, { status: 'working' });
  store.update(b.id, { status: 'waiting' });
  const sent: unknown[] = [];
  const restarter = new Restarter(store, (m) => sent.push(m), 10);

  const state = restarter.request('build-1', a.id);
  assert.equal(state.pending, true);
  assert.deepEqual(state.waitingFor.map((c) => c.title).sort(), ['A', 'B']);
  store.update(a.id, { status: 'idle' });
  await sleep(60);
  assert.deepEqual(sent, [], 'a chat still waits for a permission answer');
  store.update(b.id, { status: 'idle' });
  await sleep(60);
  assert.deepEqual(sent, [{ type: 'restart', chatIds: [a.id], build: 'build-1' }]);
  assert.equal(restarter.state().pending, false);

  restarter.report({ ok: false, rolledBack: true, error: 'boom', chatIds: [a.id, 'gone'] });
  const note = store.entries(a.id).at(-1)!;
  assert.equal(note.kind, 'system');
  assert.match(note.kind === 'system' ? note.text : '', /previous one is back\. Error: boom/);
  assert.match(note.l10n?.ru?.text ?? '', /работает прошлая/);
  assert.equal(store.entries(b.id).length, 0, 'only the chat that asked gets the note');
  assert.equal(restarter.state().last?.rolledBack, true);
});

test('restart is refused without the supervisor; now does not wait for busy chats', async (t) => {
  const store = tempStore(t);
  assert.throws(() => new Restarter(store, undefined).request('x'), (err: unknown) => err instanceof HttpError && err.status === 409);
  // Under some other IPC parent (pm2, nodemon) nobody handles the request.
  assert.equal(new Restarter(store).supervised, false);

  const a = store.create({ projectId: 'p', engine: 'claude', title: 'A', permissionMode: 'default' });
  store.update(a.id, { status: 'working' });
  const sent: unknown[] = [];
  new Restarter(store, (m) => sent.push(m), 10_000).request('build-2', undefined, true);
  await sleep(250);
  assert.deepEqual(sent, [{ type: 'restart', chatIds: [], build: 'build-2' }]);
});

test('restart also waits for background tasks of an idle chat', async (t) => {
  const store = tempStore(t);
  const a = store.create({ projectId: 'p', engine: 'claude', title: 'A', permissionMode: 'default' });
  let tasks = 1;
  const sent: unknown[] = [];
  const restarter = new Restarter(store, (m) => sent.push(m), 10, (id) => (id === a.id ? tasks : 0));
  assert.deepEqual(restarter.request('build-3').waitingFor, [{ id: a.id, title: 'A', status: 'background' }]);
  await sleep(60);
  assert.deepEqual(sent, []);
  tasks = 0;
  await sleep(60);
  assert.equal(sent.length, 1);
});

// --- supervisor.mjs on fake servers ------------------------------------------------------------

const SUPERVISOR = join(SERVER_ROOT, 'supervisor.mjs');
type Mode = 'ok' | 'crash' | 'late';

/**
 * A fake server: tells the supervisor it is ready and logs what it receives to events.jsonl.
 * Flag files in the server folder: crash-once / hang-once make the next start fail.
 */
function fakeServer(version: string, mode: Mode): string {
  return `
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const VERSION = ${JSON.stringify(version)};
const note = (e) => fs.appendFileSync(path.join(process.cwd(), 'events.jsonl'), JSON.stringify({ version: VERSION, ...e }) + '\\n');
const flag = (name) => { try { fs.unlinkSync(path.join(process.cwd(), name)); return true; } catch { return false; } };
if (${JSON.stringify(mode)} === 'crash') { console.error('boom ' + VERSION); process.exit(3); }
if (flag('crash-once')) { note({ event: 'crash' }); process.exit(6); }
if (flag('hang-once')) { note({ event: 'hang' }); setInterval(() => {}, 1000); return; }
const srv = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/restart') process.send({ type: 'restart', chatIds: ['c1'], build: url.searchParams.get('build') });
  if (url.pathname === '/exit') setTimeout(() => process.exit(5), 10);
  res.end('{}');
});
srv.listen(0, '127.0.0.1', () => {
  note({ event: 'ready', port: srv.address().port });
  process.send({ type: 'ready', host: '127.0.0.1', port: srv.address().port, dataDir: process.cwd() });
  if (${JSON.stringify(mode)} === 'late') setTimeout(() => { console.error('late boom'); process.exit(4); }, 1000);
});
process.on('message', (m) => {
  note({ event: 'message', message: m });
  if (m.type === 'stop') process.exit(0);
});
`;
}

type Event = { version: string; event: 'ready' | 'message' | 'crash' | 'hang'; port?: number; message?: { type: string; ok?: boolean; rolledBack?: boolean; error?: string } };

/** Writes a fake build. In dist-next it gets verified.json with id b-<version>, as restart.mjs does. */
function build(root: string, dir: string, version: string, mode: Mode = 'ok', verified = true) {
  mkdirSync(join(root, dir, 'src'), { recursive: true });
  writeFileSync(join(root, dir, 'src', 'index.js'), fakeServer(version, mode));
  if (dir === 'dist-next' && verified) writeFileSync(join(root, dir, 'verified.json'), JSON.stringify({ id: `b-${version}` }));
}

const versionOf = (root: string, dir: string) =>
  existsSync(join(root, dir, 'src', 'index.js')) ? /const VERSION = "(\w+)"/.exec(readFileSync(join(root, dir, 'src', 'index.js'), 'utf8'))?.[1] : undefined;

function events(root: string): Event[] {
  const file = join(root, 'events.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

async function waitFor<T>(what: string, get: () => T | undefined | false, ms = 20_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = get();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

function startSupervisor(root: string, env: Record<string, string> = {}) {
  const proc = spawn(process.execPath, [SUPERVISOR, root], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  let output = '';
  proc.stdout!.on('data', (d) => (output += d));
  proc.stderr!.on('data', (d) => (output += d));
  return { proc, output: () => output };
}

async function supervise(t: TestContext, env: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'remote-supervisor-'));
  build(root, 'dist', 'v1');
  const extra: ChildProcess[] = [];
  const { proc, output } = startSupervisor(root, env);
  t.after(async () => {
    // The fake server lives in the supervisor's job (Windows) and dies with it.
    await Promise.all([proc, ...extra].map((p) => {
      const gone = p.exitCode !== null || p.signalCode !== null ? undefined : once(p, 'exit');
      p.kill();
      return gone;
    }));
    // On a busy computer Windows holds the folder a little longer; rmSync does not retry EBUSY on every Node 20.
    await waitFor('the temp folder to be released', () => {
      try {
        rmSync(root, { recursive: true, force: true });
        return true;
      } catch {
        return false;
      }
    });
  });
  const ready = (version?: string) => events(root).filter((e) => e.event === 'ready' && (!version || e.version === version));
  await waitFor('v1 to start', () => ready().length > 0);
  const result = (version: string, n = 1) =>
    waitFor(`restart result #${n} for ${version}\n${output()}`, () =>
      events(root).filter((e) => e.version === version && e.message?.type === 'restart-result')[n - 1]?.message);
  /** The fake server that is up now asks for a restart, as the real one does once chats are idle. */
  const trigger = async (buildId = 'b-v2') => {
    const { port } = ready().at(-1)!;
    await fetch(`http://127.0.0.1:${port}/restart?build=${buildId}`);
  };
  return { root, proc, ready, result, trigger, output, extra };
}

test('supervisor runs its own copy and swaps in a new build that starts', async (t) => {
  const s = await supervise(t);
  assert.equal(versionOf(s.root, 'dist-live'), 'v1');
  build(s.root, 'dist-next', 'v2');
  await s.trigger();
  const result = await s.result('v2');
  assert.equal(result.ok, true);
  assert.equal(versionOf(s.root, 'dist-live'), 'v2');
  assert.equal(versionOf(s.root, 'dist-prev'), 'v1');
  assert.equal(versionOf(s.root, 'dist'), 'v1', 'dist/ is left to tsc');
  assert.equal(existsSync(join(s.root, 'dist-next')), false);
  const logged = readFileSync(join(s.root, 'restart.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(logged.at(-1).ok, true);
});

test('supervisor rolls back a build that does not start', async (t) => {
  const s = await supervise(t);
  build(s.root, 'dist-next', 'v2', 'crash');
  await s.trigger();
  const result = await s.result('v1');
  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.match(result.error ?? '', /exited with code 3/);
  assert.match(result.error ?? '', /boom v2/, 'the error carries the last output lines');
  assert.equal(versionOf(s.root, 'dist-live'), 'v1');
  assert.equal(versionOf(s.root, 'dist-failed'), 'v2');
});

test('supervisor rolls back a build that exits soon after the update', async (t) => {
  const s = await supervise(t);
  build(s.root, 'dist-next', 'v2', 'late');
  await s.trigger();
  assert.equal((await s.result('v2')).ok, true);
  const result = await s.result('v1');
  assert.equal(result.rolledBack, true);
  assert.match(result.error ?? '', /late boom/);
  assert.equal(versionOf(s.root, 'dist-live'), 'v1');
});

test('supervisor refuses an unverified or another request\'s build and restarts a crashed server', async (t) => {
  const s = await supervise(t);
  build(s.root, 'dist-next', 'v2', 'ok', false); // e.g. tsc output after a type error
  await s.trigger();
  assert.match((await s.result('v1', 1)).error ?? '', /No verified new build/);
  build(s.root, 'dist-next', 'v2');
  await s.trigger('b-someone-else');
  assert.match((await s.result('v1', 2)).error ?? '', /No verified new build/);
  assert.equal(versionOf(s.root, 'dist-live'), 'v1');

  // tsc rewrites dist/ while the server runs: a crash restart still runs the live copy.
  build(s.root, 'dist', 'v9', 'crash');
  const { port } = s.ready().at(-1)!;
  await fetch(`http://127.0.0.1:${port}/exit`).catch(() => {});
  await waitFor('v1 to start again', () => s.ready('v1').length >= 2);
  assert.equal(events(s.root).some((e) => e.version === 'v9'), false);
});

test('supervisor keeps going when the rolled-back version fails to start once', async (t) => {
  const s = await supervise(t);
  build(s.root, 'dist-next', 'v2', 'crash');
  writeFileSync(join(s.root, 'crash-once'), '');
  await s.trigger();
  const result = await s.result('v1');
  assert.equal(result.rolledBack, true);
  assert.ok(events(s.root).some((e) => e.version === 'v1' && e.event === 'crash'), 'v1 crashed once after the rollback');
  assert.equal(s.proc.exitCode, null, 'the supervisor is still running');
});

test('supervisor kills a server that hangs instead of starting and starts it again', async (t) => {
  const s = await supervise(t, { REMOTELLM_READY_MS: '1500' });
  build(s.root, 'dist-next', 'v2', 'crash');
  writeFileSync(join(s.root, 'hang-once'), '');
  await s.trigger();
  const result = await s.result('v1');
  assert.equal(result.rolledBack, true);
  assert.ok(events(s.root).some((e) => e.version === 'v1' && e.event === 'hang'));
});

test('supervisor rolls back even when dist-failed is busy', async (t) => {
  const s = await supervise(t);
  mkdirSync(join(s.root, 'dist-failed'));
  // A terminal with its working folder in dist-failed: on Windows that folder cannot be renamed or deleted.
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: join(s.root, 'dist-failed'), stdio: 'ignore' });
  s.extra.push(holder);
  build(s.root, 'dist-next', 'v2', 'crash');
  await s.trigger();
  const result = await s.result('v1');
  assert.equal(result.rolledBack, true);
  assert.equal(versionOf(s.root, 'dist-live'), 'v1');
  const failed = readdirSync(s.root).filter((d) => d.startsWith('dist-failed'));
  assert.ok(failed.some((d) => versionOf(s.root, d) === 'v2'), `the failed build is kept: ${failed}`);
});

test('a second supervisor for the same folder refuses to start', async (t) => {
  const s = await supervise(t);
  const second = startSupervisor(s.root);
  const [code] = await once(second.proc, 'exit');
  assert.equal(code, 1);
  assert.match(second.output(), /another supervisor/);
  assert.equal(s.proc.exitCode, null);
});
