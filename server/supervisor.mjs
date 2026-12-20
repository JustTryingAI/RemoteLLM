// RemoteLLM supervisor: keeps the server running and swaps in a new build safely.
//
//   node supervisor.mjs [serverDir]     (remotellm.cmd starts it; serverDir is for tests)
//
// Folders (all in the server folder):
//   dist/         what tsc writes (npm run build, npx tsc, tests). The supervisor copies it once at start.
//   dist-live/    the build the server runs from. Only the supervisor writes here.
//   dist-next/    a new build from `npm run restart`, with verified.json once build and tests passed.
//   dist-prev/    the build before the last update: the rollback target.
//   dist-failed/  the last build that did not start.
//
// `npm run restart` asks the server to restart; the server waits until no chat is mid-turn and
// passes the request here over IPC. The supervisor stops the server, moves dist-live/ to
// dist-prev/ and dist-next/ to dist-live/, starts it and waits for /api/health. If it does not
// start, or exits within the first minute, dist-live/ goes to dist-failed/, dist-prev/ comes back
// and the old version starts again. A server that crashes later is started again with a backoff.
// The outcome goes to the server (a note in the chats that asked) and to <dataDir>/restart.log.
//
// Plain JavaScript on purpose: it must run even when the TypeScript build is broken.
// Changes to this file take effect only after a full restart with remotellm.cmd.

import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(process.argv[2] ?? path.dirname(fileURLToPath(import.meta.url)));
const BUILD = path.join(ROOT, 'dist');
const LIVE = path.join(ROOT, 'dist-live');
const NEXT = path.join(ROOT, 'dist-next');
const PREV = path.join(ROOT, 'dist-prev');
const FAILED = path.join(ROOT, 'dist-failed');
const ENTRY = path.join('src', 'index.js');
/** restart.mjs writes it into dist-next once the build and the tests passed: {id, at, tests}. */
const VERIFIED = 'verified.json';

const READY_MS = Number(process.env.REMOTELLM_READY_MS) || 30_000;
const STOP_MS = 10_000;
/** A new version that exits on its own this soon after the update is rolled back too. */
const PROBATION_MS = 60_000;
const TAIL_LINES = 40;
const REPORT_MS = 5 * 60_000;

/** @type {Server | undefined} */
let current;
let stopping = false;
let restarting = false;
/** @type {{ until: number, chatIds: string[] } | undefined} after an update */
let probation;
let crashes = 0;
let dataDir = path.join(ROOT, 'data');
/** Where the rollback target is: dist-prev/, or a fallback name if that folder was busy. */
let prevDir = PREV;

const log = (msg) => console.log(`[supervisor] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hasBuild = (dir) => existsSync(path.join(dir, ENTRY));
const alive = (server) => server.proc.exitCode === null && server.proc.signalCode === null;

/**
 * @typedef {{ proc: import('node:child_process').ChildProcess, dir: string, lines: string[], exited: Promise<string>,
 *   ready: Promise<{ host: string, port: number, dataDir?: string }>, startedAt: number }} Server
 */

/** Starts <dir>/src/index.js and collects its last output lines for error reports. */
function launch(dir = LIVE) {
  const proc = fork(path.join(dir, ENTRY), [], {
    cwd: ROOT,
    silent: true,
    env: { ...process.env, REMOTELLM_SUPERVISOR: '1' },
  });
  const lines = [];
  const keep = (out) => (chunk) => {
    out.write(chunk);
    for (const line of chunk.toString().split(/\r?\n/)) {
      if (!line.trim()) continue;
      lines.push(line);
      if (lines.length > TAIL_LINES) lines.shift();
    }
  };
  proc.stdout.on('data', keep(process.stdout));
  proc.stderr.on('data', keep(process.stderr));
  const exited = new Promise((resolve) => {
    proc.on('error', (err) => resolve(`failed to start: ${err.message}`));
    proc.on('exit', (code, signal) => resolve(signal ? `exited (${signal})` : `exited with code ${code}`));
  });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer within ${READY_MS / 1000} s`)), READY_MS);
    proc.on('message', (msg) => {
      if (msg?.type !== 'ready') return;
      clearTimeout(timer);
      resolve(msg);
    });
    exited.then((why) => {
      clearTimeout(timer);
      reject(new Error(`the server ${why}`));
    });
  }).then(async (info) => {
    if (info.dataDir) dataDir = info.dataDir;
    await health(info);
    return info;
  });
  /** @type {Server} */
  const server = { proc, dir, lines, exited, ready, startedAt: Date.now() };
  // A server that hangs instead of starting is killed; its exit then goes the usual way.
  ready.catch(() => {
    if (alive(server)) kill(server.proc);
  });
  proc.on('message', (msg) => {
    if (msg?.type !== 'restart' || server !== current) return;
    const chatIds = Array.isArray(msg.chatIds) ? msg.chatIds.filter((id) => typeof id === 'string') : [];
    restart(chatIds, typeof msg.build === 'string' ? msg.build : undefined).catch((err) => panic('restart', err));
  });
  exited.then((why) => onExit(server, why)).catch((err) => panic('restarting a stopped server', err));
  return server;
}

/** Something unexpected went wrong: make sure some server is running anyway. */
function panic(what, err) {
  log(`error while ${what}: ${err?.stack ?? err}`);
  restarting = false;
  if (stopping || (current && alive(current))) return;
  const dir = [LIVE, prevDir, BUILD].find(hasBuild);
  if (!dir) return log('no build to start: run remotellm.cmd again');
  current = launch(dir);
}

/** The server said it listens; check that it really answers over HTTP. */
async function health({ host, port }) {
  const h = !host || host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
  const url = `http://${h.includes(':') ? `[${h}]` : h}:${port}/api/health`;
  let last;
  for (let i = 0; i < 10; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = err.message;
    }
    await sleep(500);
  }
  throw new Error(`/api/health does not answer: ${last}`);
}

/** Asks the server to stop (it closes the agents and saves its state), then kills it if needed. */
async function stop(server) {
  if (!server || !alive(server)) return;
  try {
    server.proc.send({ type: 'stop' });
  } catch {
    // no IPC channel any more: kill below
  }
  const done = await Promise.race([server.exited.then(() => true), sleep(STOP_MS).then(() => false)]);
  if (done) return;
  log(`the server did not stop in ${STOP_MS / 1000} s, killing it`);
  kill(server.proc);
  await server.exited;
}

function kill(proc) {
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
      return;
    } catch {
      // already gone, or taskkill is missing: fall back to kill()
    }
  }
  proc.kill('SIGKILL');
}

function record(result) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...result });
  try {
    appendFileSync(path.join(dataDir, 'restart.log'), line + '\n', 'utf8');
  } catch (err) {
    log(`could not write restart.log: ${err.message}`);
  }
}

/**
 * Writes the outcome down and gives it to the server once one is up (it puts a note into the
 * chats). Runs in the background: a server that fails to start is handled by onExit meanwhile.
 */
async function report(result) {
  record(result);
  const until = Date.now() + REPORT_MS;
  while (!stopping && Date.now() < until) {
    const server = current;
    try {
      if (!server) throw new Error('no server');
      await server.ready;
      if (server !== current || !alive(server)) throw new Error('replaced');
      server.proc.send({ type: 'restart-result', ...result });
      return;
    } catch {
      await sleep(1_000);
    }
  }
}

/** One rename with retries: on Windows an antivirus scan can hold a file for a moment. */
async function rename(from, to) {
  for (let i = 0; ; i++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      if (i >= 5) throw err;
      await sleep(500);
    }
  }
}

/**
 * Moves `from` to `to` and returns where it ended up. An old `to` is renamed aside and deleted when
 * possible. If `to` cannot be freed (a terminal has its working folder there), a new name is used.
 */
async function moveTo(from, to) {
  if (existsSync(to)) {
    const aside = `${to}-old-${Date.now()}`;
    try {
      await rename(to, aside);
      try {
        rmSync(aside, { recursive: true, force: true });
      } catch {
        // a file inside is still busy; the folder stays, it is ignored by git
      }
    } catch {
      const other = `${to}-${Date.now()}`;
      await rename(from, other);
      return other;
    }
  }
  await rename(from, to);
  return to;
}

function failure(server, err) {
  const tail = server.lines.slice(-15).join('\n');
  return tail ? `${err.message}\n${tail}` : err.message;
}

function verifiedId() {
  try {
    return JSON.parse(readFileSync(path.join(NEXT, VERIFIED), 'utf8')).id;
  } catch {
    return undefined;
  }
}

async function restart(chatIds, build) {
  if (stopping) return;
  const refuse = (error) => {
    log(`restart refused: ${error}`);
    void report({ ok: false, rolledBack: false, error, chatIds });
  };
  if (restarting) return refuse('Another restart is in progress.');
  if (!hasBuild(NEXT) || !build || verifiedId() !== build) {
    return refuse('No verified new build in dist-next for this request: run npm run restart.');
  }
  if (!current || current.dir !== LIVE) return refuse('The server runs from a fallback build: restart it with remotellm.cmd.');

  restarting = true;
  probation = undefined;
  let result;
  try {
    log('restarting with the new build…');
    await stop(current);
    if (stopping) return;
    try {
      prevDir = await moveTo(LIVE, PREV);
    } catch (err) {
      current = launch(LIVE);
      result = { ok: false, rolledBack: false, error: `Could not move the running build aside: ${err.message}`, chatIds };
      return;
    }
    try {
      await rename(NEXT, LIVE);
    } catch (err) {
      result = await putBack(prevDir, `Could not swap the builds: ${err.message}`, false, chatIds);
      return;
    }
    current = launch(LIVE);
    try {
      await current.ready;
    } catch (err) {
      if (stopping) return;
      result = await rollBack(failure(current, err), chatIds);
      return;
    }
    if (stopping) return;
    log('the new version is up');
    probation = { until: Date.now() + PROBATION_MS, chatIds };
    result = { ok: true, rolledBack: false, chatIds };
  } finally {
    restarting = false;
    if (result) void report(result);
  }
}

/** The new build failed: put it into dist-failed/ and start the previous one. */
async function rollBack(error, chatIds) {
  log(`the new version failed, rolling back:\n${error}`);
  probation = undefined;
  await stop(current);
  if (stopping) return undefined;
  if (!hasBuild(prevDir)) {
    log('there is no previous build to roll back to');
    current = launch(LIVE);
    return { ok: false, rolledBack: false, error: `${error}\nThere is no previous build to roll back to.`, chatIds };
  }
  try {
    await moveTo(LIVE, FAILED);
  } catch (err) {
    // The broken build stays in dist-live/; run the previous one from where it is.
    log(`could not move the failed build away: ${err.message}`);
    current = launch(prevDir);
    return { ok: false, rolledBack: true, error, chatIds };
  }
  return putBack(prevDir, error, true, chatIds);
}

/** dist-live/ is free: move the previous build back and start it (from where it is, if it cannot move). */
async function putBack(from, error, rolledBack, chatIds) {
  try {
    await rename(from, LIVE);
    current = launch(LIVE);
  } catch (err) {
    log(`could not move ${path.basename(from)} back: ${err.message}`);
    current = launch(from);
  }
  return { ok: false, rolledBack, error, chatIds };
}

/** The server exited on its own: roll back a fresh update, otherwise start it again. */
async function onExit(server, why) {
  await sleep(500); // Ctrl+C reaches both processes; let ours arrive first
  // A restart in progress decides by itself; afterwards see whether this one is still current.
  while (restarting && !stopping) await sleep(200);
  if (stopping || server !== current) return;
  if (probation && Date.now() < probation.until) {
    const { chatIds } = probation;
    restarting = true;
    let result;
    try {
      result = await rollBack(failure(server, new Error(`the new version ${why} soon after the update`)), chatIds);
    } finally {
      restarting = false;
      if (result) void report(result);
    }
    return;
  }
  probation = undefined;
  crashes = Date.now() - server.startedAt > PROBATION_MS ? 1 : crashes + 1;
  const delay = Math.min(60_000, 1_000 * 2 ** (crashes - 1));
  log(`the server ${why}; starting it again in ${delay / 1000} s`);
  await sleep(delay);
  while (restarting && !stopping) await sleep(200);
  if (stopping || server !== current) return;
  current = launch(hasBuild(server.dir) ? server.dir : LIVE);
}

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log(`${signal}: stopping…`);
  if (current) await stop(current);
  process.exit(0);
}

// --- start -----------------------------------------------------------------------------------

/**
 * One supervisor per server folder: a second one would fight over the port. The lock is a named
 * pipe (a socket file elsewhere): the system frees it when the process dies, so a crash, a hard
 * kill or a reboot leaves nothing stale behind.
 */
async function takeLock() {
  const id = createHash('sha1').update(ROOT.toLowerCase()).digest('hex').slice(0, 16);
  const address = process.platform === 'win32'
    ? `\\\\.\\pipe\\remotellm-supervisor-${id}`
    : path.join(os.tmpdir(), `remotellm-supervisor-${id}.sock`);
  const listen = () => new Promise((resolve, reject) => {
    const lock = net.createServer((socket) => socket.end());
    lock.once('error', reject);
    lock.listen(address, () => resolve(lock));
  });
  try {
    await listen();
  } catch (err) {
    if (err.code !== 'EADDRINUSE') throw err;
    // A socket file left by a dead process (not on Windows) refuses connections: take it over.
    const taken = await new Promise((resolve) => {
      const probe = net.connect(address, () => (probe.destroy(), resolve(true)));
      probe.once('error', () => resolve(false));
    });
    if (taken) {
      console.error('[supervisor] another supervisor already runs this server; it may be starting the server again.');
      process.exit(1);
    }
    rmSync(address, { force: true });
    await listen();
  }
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => void shutdown(signal));

if (!hasBuild(BUILD)) {
  console.error(`[supervisor] ${path.join(BUILD, ENTRY)} not found: build the server first (npm run build).`);
  process.exit(1);
}
await takeLock();
// The server runs from its own copy, so later builds into dist/ do not change what runs or what
// a rollback returns to.
try {
  rmSync(LIVE, { recursive: true, force: true });
  cpSync(BUILD, LIVE, { recursive: true });
  current = launch(LIVE);
} catch (err) {
  log(`could not copy dist to dist-live (${err.message}); running from dist, updates are off until the next start`);
  current = launch(BUILD);
}
