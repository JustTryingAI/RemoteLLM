// Safe server update: npm run restart [-- --no-tests] [-- --now]
//
// 1. Builds the server into a folder of its own (dist-build-<id>/) and runs the tests from there,
//    then moves it to dist-next/. The running server is not touched, so a broken build or a
//    failing test changes nothing.
// 2. Marks the build with an id (dist-next/verified.json) and asks the running server to restart
//    with it. The server waits until no chat is mid-turn (this one included) or has background tasks, then supervisor.mjs
//    swaps in the new build and rolls back if it does not start. --now restarts at once; turns
//    in progress are cut off.
//
// Run from a chat of the server (REMOTELLM_CHAT_ID is set), it returns right away: the restart
// happens after this turn ends and the outcome appears as a note in that chat.
// Run from a terminal, it waits for the restart and prints the outcome.

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const NEXT = path.join(ROOT, 'dist-next');
const build = randomUUID();
/** Each run builds in its own folder, so two runs at once do not wipe each other's build. */
const WORK = path.join(ROOT, `dist-build-${build.slice(0, 8)}`);
const args = new Set(process.argv.slice(2));
const chatId = process.env.REMOTELLM_CHAT_ID || undefined;
/** The supervisor rolls back a new version that exits this soon after the update. */
const PROBATION_MS = 60_000;

const dropBuild = () => rmSync(WORK, { recursive: true, force: true });
const fail = (msg, code = 1) => {
  console.error(msg);
  process.exit(code);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(what, cmd, cmdArgs) {
  console.log(`\n> ${what}`);
  const r = spawnSync(cmd, cmdArgs, { cwd: ROOT, stdio: 'inherit' });
  if (r.error || r.status !== 0) {
    // tsc writes files even on type errors: never leave such a build behind.
    dropBuild();
    fail(`\n${what} ${r.error ? `could not start: ${r.error.message}` : 'failed'}. Nothing was restarted, the server keeps running the old version.`);
  }
}

// 1. Build and test the new version next to the running one.
run('Build (tsc)', process.execPath, [path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '--outDir', WORK]);
if (!args.has('--no-tests')) {
  const dir = path.join(WORK, 'scripts');
  const tests = readdirSync(dir).filter((f) => f.endsWith('.test.js')).map((f) => path.join(dir, f));
  run(`Tests (${tests.length} files)`, process.execPath, ['--test', ...tests]);
}
// The supervisor takes dist-next only for a request with this id. A newer verified build replaces an older one.
writeFileSync(path.join(WORK, 'verified.json'), JSON.stringify({ id: build, at: new Date().toISOString(), tests: !args.has('--no-tests') }) + '\n');
try {
  rmSync(NEXT, { recursive: true, force: true });
  renameSync(WORK, NEXT);
} catch (err) {
  dropBuild();
  fail(`\nThe build passed, but it could not be moved to dist-next (${err.message}): maybe the server is swapping builds right now. Run npm run restart again.`);
}
const dropNext = () => rmSync(NEXT, { recursive: true, force: true });
// 2. Hand the new build to the running server.
const configFile = process.env.REMOTELLM_CONFIG ? path.resolve(process.env.REMOTELLM_CONFIG) : path.join(ROOT, 'config.json');
if (!existsSync(configFile)) fail(`${configFile} not found: start the server once with remotellm.cmd.`);
const cfg = JSON.parse(readFileSync(configFile, 'utf8'));
const host = !cfg.host || cfg.host === '0.0.0.0' ? '127.0.0.1' : cfg.host === '::' ? '::1' : cfg.host;
const base = `http://${host.includes(':') ? `[${host}]` : host}:${cfg.port ?? 8787}`;

async function api(method, pathname, body) {
  const res = await fetch(base + pathname, {
    method,
    headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const health = () => api('GET', '/api/health').catch(() => undefined);
const lastResult = () => api('GET', '/api/server/restart').then((s) => s.last, () => undefined);

let before;
try {
  before = await api('GET', '/api/health');
} catch (err) {
  dropNext();
  if (err.cause?.code === 'ECONNREFUSED') {
    fail(
      `\nThe build and the tests passed, but nothing answers at ${base}: the server is not running, or its\n` +
        'supervisor is starting it again after a crash. Nothing was swapped in. If no RemoteLLM window is\n' +
        'open, start remotellm.cmd: it builds the current code itself.',
      2,
    );
  }
  fail(`\nThe build and the tests passed, but the server did not answer at ${base}: ${err.message}. Nothing was swapped in.`);
}
if (!before.supervised) {
  dropNext();
  fail(
    '\nThe build and the tests passed, but the server runs without the supervisor (started with npm start,\n' +
      'a preview or an old remotellm.cmd). Restart it once by hand with remotellm.cmd: it builds the current\n' +
      'code itself, and after that npm run restart updates the server on its own.',
    2,
  );
}

const requestedAt = new Date().toISOString();
const reply = await api('POST', '/api/server/restart', { build, chatId, now: args.has('--now') });
const waiting = reply.waitingFor ?? [];
console.log('\nThe new build passed. Restart scheduled.');
if (args.has('--now')) console.log('Restarting now: turns in progress will be cut off.');
else if (waiting.length) {
  console.log(`It starts once no chat is mid-turn or has background tasks. Busy now: ${waiting.map((c) => `«${c.title}» (${c.status})`).join(', ')}.`);
}

if (chatId) {
  console.log(
    'Asked from a chat: the restart happens after this turn ends, so end the turn now. If the new\n' +
      'version does not start, the previous one comes back. The outcome appears as a note in this chat\n' +
      'and in data/restart.log.',
  );
  process.exit(0);
}

// From a terminal: wait for a report newer than the request (a refusal comes without a restart).
const deadline = Date.now() + 15 * 60_000;
let last;
while (!last && Date.now() < deadline) {
  await sleep(1_000);
  const r = await lastResult();
  if (r && r.at >= requestedAt) last = r;
}
if (!last) fail('\nNo outcome in 15 minutes: some chat is still busy. The restart stays scheduled and happens once chats are free.');
if (!last.ok) {
  if (last.rolledBack) fail(`\nThe new version did not start, the previous one is back.\n${last.error}`);
  fail(`\nThe server was not updated: ${last.error}`);
}

// The supervisor still rolls back if the new version exits within a minute: watch that minute.
console.log('\nThe new version is running. Watching it for a minute…');
const watchUntil = Date.now() + PROBATION_MS + 5_000;
while (Date.now() < watchUntil) {
  await sleep(2_000);
  const r = await lastResult();
  if (r && r.at > last.at) fail(`\nThe new version exited soon after the update, the previous one is back.\n${r.error}`);
}
const now = await health();
if (!now) fail('\nThe server does not answer now: see the RemoteLLM window and data/restart.log.');
console.log('Done: the new version is running.');
