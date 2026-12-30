// Run after building both packages. Requires Chrome, Playwright and Python 3 on PATH.
// hold: 0 = ordinary exit, 1 = descendant with inherited pipes, 2 = process still alive.
// lock: 1 = thread/resume rejected. --baseline checks the pre-fix behavior.
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os');
const { randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');
const wait = require('node:timers/promises').setTimeout;
const root = path.resolve(__dirname, '../..');
const baseline = process.argv.includes('--baseline');
async function until(test, ms = 6000) {
  const end = Date.now() + ms;
  do {
    const ok = await test();
    if (ok) return ok;
    await wait(30);
  } while (Date.now() < end);
  throw Error('Timed out: ' + test);
}
async function run(browser, hold, lock, round) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-send-'));
  const file = (n) => path.join(home, n);
  const token = randomUUID(),
    project = fs.mkdtempSync(file('project-'));
  const cfg = {
    engine: 'codex',
    port: 0,
    token,
    host: '127.0.0.1',
    codexPath: process.execPath,
    projects: [{ id: 'sample', name: 'Sample', path: project }],
    autoProjectRoots: [],
    publicDir: path.join(root, 'app/dist'),
    idleCloseMinutes: 0.009,
    dataDir: file('data'),
  };
  const srv = require('node:net').createServer();
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  cfg.port = srv.address().port;
  await new Promise((resolve) => srv.close(resolve));
  fs.writeFileSync(file('config.json'), JSON.stringify(cfg));
  const url = 'http://127.0.0.1:' + cfg.port;
  const env = {
    ...process.env,
    REMOTELLM_CONFIG: file('config.json'),
    IDLE_TEST_DIR: home,
    HOLD: String(hold),
    LOCK: String(lock),
    CODEX_HOME: file('codex'),
  };
  const child = spawn(
    process.execPath,
    ['--require', './scripts/fixtures/idle-child.cjs', './dist/src/index.js'],
    { cwd: path.join(root, 'server'), env, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] },
  );
  const page = await browser.newPage({ locale: 'ru-RU',  viewport: { width: 1150, height: 800 } });
  page.setDefaultTimeout(5000);
  const api = async (p, body) => {
    const res = await fetch(url + '/api/' + p, {
      method: body ? 'POST' : 'GET',
      body: body && JSON.stringify(body),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) throw Error('HTTP ' + res.status + ' ' + (await res.text()));
    return res.json();
  };
  const trace = () =>
    fs.existsSync(file('trace'))
      ? fs
          .readFileSync(file('trace'), 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((s) => JSON.parse(s))
      : [];
  let release;
  try {
    await until(() => api('health').catch(() => false));
    assert.deepEqual(await api('chats'), []);
    // С названием от человека: иначе Codex получил бы ещё один запрос, на название чата.
    const chat = await api('chats', { projectId: 'sample', title: 'Проверка' });
    const prefix = 'chats/' + chat.id;
    const entries = () => api(prefix + '/entries');
    await api(prefix + '/messages', { text: 'Проверь тестовую задачу' });
    await until(async () => (await entries()).some((e) => e.kind === 'result'));
    const pid = trace().find((e) => e[1] === 'thread/start')[2];
    const at = (name) => trace().find((e) => e[1] === name && e[2] === pid)?.[0];
    if (hold === 2) await until(async () => !(await api(prefix)).live);
    else await until(() => at('exit'));
    if (!hold) await until(() => at('close'));
    await page.addInitScript((t) => localStorage.setItem('remotellm.token', t), token);
    await page.goto(url + '/#/chat/' + chat.id);
    const question = 'Как идёт загрузка?';
    await page.locator('.composer textarea').fill(question);
    const response = page
      .waitForResponse((r) => r.url().endsWith('/messages'), { timeout: 15000 })
      .then((r) => [Date.now(), r.status()]);
    const t = Date.now();
    await page.locator('.composer__send').click();
    await wait(300);
    const spinner = await page.locator('.composer__send .spinner').count();
    const users = async () => (await entries()).filter((e) => e.kind === 'user');
    const before = (await users()).length;
    if (hold === 1 && baseline) {
      assert.equal(at('close'), undefined);
      assert.equal(spinner, 1);
      assert.equal(before, 1);
    }
    release = setTimeout(() => fs.writeFileSync(file('release'), ''), hold ? 2100 : 0);
    const [http, status] = await response;
    if (hold === 2) {
      // Отказ временный: сообщение ждёт в ленте, приложение повторит само.
      assert.equal(status, 503);
      assert.equal(await page.locator('.composer textarea').inputValue(), '');
      await page.getByText(/Предыдущая сессия ещё закрывается/).waitFor();
      assert.equal((await users()).length, 1);
      await until(() => at('close'));
      await wait(100);
      assert.equal((await users()).length, 1);
      assert.equal(trace().filter((e) => e[1] === 'turn/start').length, 1);
      if (round === 1 && process.env.IDLE_SHOTS) {
        const cdp = await page.context().newCDPSession(page);
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'webp', quality: 90 });
        fs.writeFileSync(path.join(process.env.IDLE_SHOTS, 'draft.webp'), Buffer.from(data, 'base64'));
      }
      await until(async () => (await entries()).filter((e) => e.kind === 'result').length === 2);
      assert.deepEqual((await users()).map(e => e.text), ['Проверь тестовую задачу', question]);
      assert.equal(trace().filter((e) => e[1] === 'turn/start').length, 2);
      console.log(
        JSON.stringify({ hold, lock, round, status, http: http - t, close: at('close') - t, draft: true }),
      );
      return;
    }
    assert.equal(status, 202);
    await until(
      async () => (await entries()).filter((e) => e.kind === 'result' || e.kind === 'error').length >= 2,
    );
    await until(async () => !(await page.locator('.composer__send .spinner').count()));
    const rows = await entries();
    assert.equal((await users()).length, 2);
    assert.equal(rows.at(-1).kind, lock ? 'error' : 'result');
    if (lock) assert.match(JSON.stringify(rows.at(-1)), /active writer/);
    assert.equal(trace().filter((e) => e[1] === 'turn/start').length, lock ? 1 : 2);
    if (hold && !baseline) {
      assert.ok(http - t < 2000, 'send blocked ' + (http - t));
      assert.ok(!fs.existsSync(file('release')));
      assert.equal(before, 2);
    }
    if (hold && baseline) assert.ok(Date.parse((await users())[1].at) >= at('close'));
    clearTimeout(release);
    fs.writeFileSync(file('release'), '');
    await until(() => at('close'));
    if (hold) await until(() => fs.existsSync(file('survived')));
    if (hold && !baseline) {
      assert.ok(http < at('close'));
      if (!lock) assert.equal((await api(prefix)).live, true);
    }
    assert.equal((await users()).length, 2);
    assert.equal((await api(prefix)).status, lock ? 'error' : 'idle');
    console.log(
      JSON.stringify({
        hold,
        lock,
        round,
        spinner,
        before,
        exit: at('exit') - t,
        close: at('close') - t,
        http: http - t,
        append: Date.parse((await users())[1].at) - t,
        resume: trace().find((e) => e[1] === 'thread/resume')[0] - t,
        end: rows.at(-1).kind,
      }),
    );
  } catch (e) {
    console.error(trace());
    throw e;
  } finally {
    clearTimeout(release);
    fs.writeFileSync(file('release'), '');
    await page.close();
    if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit');
      child.kill();
      await done;
    }
    assert.equal(
      await api('health').then(
        () => true,
        () => false,
      ),
      false,
    );
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  }
}
(async () => {
  const b = await chromium.launch({ channel: 'chrome' });
  try {
    for (let i = 1; i <= Number(process.env.ROUNDS || 3); i++) {
      for (const hold of [0, 1]) for (const lock of [0, 1]) await run(b, hold, lock, i);
      if (!baseline) await run(b, 2, 0, i);
    }
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
