import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import { deviceName, Devices, type DevicesChange, type DevicesInfo } from '../src/devices.js';
import { createApi } from '../src/http.js';
import { Media } from '../src/media.js';
import { Runtime } from '../src/runtime.js';
import { Store } from '../src/store.js';

const ANDROID = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

async function setup(t: test.TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'devices-'));
  const docs = path.join(root, 'docs');
  mkdirSync(docs);
  writeFileSync(path.join(docs, 'note.txt'), 'hello');
  const config = loadConfig(path.join(root, 'config.json'));
  config.dataDir = path.join(root, 'data');
  config.autoProjectRoots = [];
  config.configuredProjects = config.projects = [{ id: 'notes', name: 'Notes', path: docs }];
  const store = new Store(config.dataDir, { onChat() {}, onEntry() {} });
  const media = new Media(path.join(config.dataDir, 'media'));
  const runtime = new Runtime(config, store, media, () => {});
  const changes: DevicesChange[] = [];
  const devices = new Devices(config.dataDir, () => config.token, (c) => changes.push(c));
  const server = createServer(createApi(config, store, runtime, media, devices));
  t.after(() => {
    server.close();
    runtime.shutdown();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;
  const call = (method: string, url: string, token?: string, body?: unknown, ua = ANDROID, extra: Record<string, string> = {}) =>
    fetch(base + url, {
      method,
      headers: { 'content-type': 'application/json', 'user-agent': ua, ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const invite = async (token = config.token) => {
    const res = await call('POST', '/api/devices/invites', token);
    assert.equal(res.status, 201);
    return (await res.json()) as { id: string; code: string; expiresIn: number };
  };
  const pair = (code: string) => call('POST', '/api/devices/pair', undefined, { code });
  const list = async (token: string) => (await (await call('GET', '/api/devices', token)).json()) as DevicesInfo;
  return { config, devices, changes, call, invite, pair, list, base };
}

test('QR code is single-use and becomes a per-device key that survives restart', async (t) => {
  const { config, devices, changes, call, invite, pair, list } = await setup(t);

  // Без токена ни приглашение, ни список не выдаются.
  assert.equal((await call('POST', '/api/devices/invites')).status, 401);
  assert.equal((await call('GET', '/api/devices')).status, 401);

  const inv = await invite();
  assert.equal(inv.expiresIn, 60);
  assert.notEqual(inv.code, config.token);

  // Два телефона открыли одну ссылку одновременно: ключ получит только один.
  const [a, b] = await Promise.all([pair(inv.code), pair(inv.code)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 410]);
  const ok = (a.status === 200 ? a : b);
  const { key, name } = (await ok.json()) as { key: string; name: string };
  assert.equal(name, 'Android · Chrome');
  assert.notEqual(key, config.token);
  assert.deepEqual(changes, [{ paired: { invite: inv.id, name } }]);
  assert.equal((await pair(inv.code)).status, 410, 'код одноразовый');

  // Ключ работает как токен.
  assert.equal((await call('GET', '/api/projects', key)).status, 200);

  // Список видят все: у телефона отмечено «это устройство», у компьютера — основной токен.
  const fromPhone = await list(key);
  assert.equal(fromPhone.owner.current, false);
  assert.equal(fromPhone.devices.length, 1);
  assert.equal(fromPhone.devices[0].current, true);
  const fromPc = await list(config.token);
  assert.equal(fromPc.owner.current, true);
  assert.equal(fromPc.devices[0].current, false);

  // В файле только хэш ключа, самого ключа и кода нет.
  const saved = readFileSync(path.join(config.dataDir, 'devices.json'), 'utf8');
  assert.ok(!saved.includes(key) && !saved.includes(inv.code) && !saved.includes(config.token));

  // После перезапуска сервера ключ по-прежнему действует, приглашения — нет.
  const pending = await invite();
  const restarted = new Devices(config.dataDir, () => config.token);
  assert.deepEqual(restarted.authenticate(key), { kind: 'device', id: fromPhone.devices[0].id });
  assert.throws(() => restarted.redeem(pending.code), /expired/);
  assert.equal(devices.authenticate('wrong'), null);
});

test('expired and cancelled codes do not pair', async (t) => {
  const { devices, call, invite, pair } = await setup(t);
  const cancelled = await invite();
  assert.equal((await call('DELETE', `/api/devices/invites/${cancelled.id}`, (await invite()).code)).status, 401);
  assert.equal((await call('DELETE', `/api/devices/invites/${cancelled.id}`, devices['ownerToken']())).status, 200);
  assert.equal((await pair(cancelled.code)).status, 410);

  const expired = await invite();
  for (const entry of devices['invites'].values()) entry.expires = Date.now() - 1;
  assert.equal((await pair(expired.code)).status, 410);

  assert.equal((await pair('')).status, 410);
  assert.equal((await pair('x'.repeat(500))).status, 410);
  assert.equal((await call('POST', '/api/devices/pair', undefined, ['not', 'object'])).status, 400);
});

test('any device can disconnect another or itself; the main token stays', async (t) => {
  const { config, changes, call, invite, pair, list, base } = await setup(t);
  const join = async () => ((await (await pair((await invite()).code)).json()) as { key: string }).key;
  const phone = await join();
  const tablet = await join();
  const [phoneId, tabletId] = (await list(config.token)).devices.map((d) => d.id);

  // Билет на скачивание, выданный телефону, перестаёт действовать вместе с телефоном.
  const ticketRes = await call('POST', '/api/files', phone, { project: 'notes', file: 'note.txt', download: true });
  assert.equal(ticketRes.status, 200);
  const { ticket } = (await ticketRes.json()) as { ticket: string };

  // Планшет отключает потерянный телефон.
  assert.equal((await call('DELETE', `/api/devices/${phoneId}`, tablet)).status, 200);
  assert.deepEqual(changes.at(-1), { revoked: phoneId });
  assert.equal((await call('GET', '/api/projects', phone)).status, 401);
  assert.equal((await call('DELETE', `/api/devices/${phoneId}`, tablet)).status, 404);
  const download = await fetch(`${base}/api/files/download`, { method: 'POST', body: new URLSearchParams({ ticket }) });
  assert.equal(download.status, 204, 'билет отключённого устройства не скачивает');

  // Выход на самом планшете удаляет его ключ. Выход с основным токеном ничего не ломает.
  assert.equal((await call('POST', '/api/devices/logout', tablet)).status, 200);
  assert.equal((await call('GET', '/api/projects', tablet)).status, 401);
  assert.deepEqual(changes.at(-1), { revoked: tabletId });
  assert.equal((await call('POST', '/api/devices/logout', config.token)).status, 200);
  assert.equal((await call('GET', '/api/projects', config.token)).status, 200);
  assert.deepEqual((await list(config.token)).devices, []);

  // Отключение пережило перезапуск.
  const restarted = new Devices(config.dataDir, () => config.token);
  assert.equal(restarted.authenticate(phone), null);
  assert.equal(restarted.authenticate(tablet), null);
});

test('a broken devices file is kept aside instead of being overwritten', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'devices-broken-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'devices.json'), '{oops');
  const devices = new Devices(dir, () => 'owner-token-'.padEnd(40, 'x'));
  assert.equal(existsSync(path.join(dir, 'devices.json')), false);
  assert.ok(readdirSync(dir).some((f) => f.startsWith('devices.json.broken-')));
  assert.deepEqual(devices.list({ kind: 'owner' }).devices, []);
});

test('device names come from the browser', () => {
  assert.equal(deviceName(ANDROID), 'Android · Chrome');
  assert.equal(
    deviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'),
    'iPhone · Safari',
  );
  assert.equal(deviceName('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'), 'Windows · Edge');
  assert.equal(deviceName(''), 'Device');
  assert.equal(deviceName('', 'ru'), 'Устройство');
  const yandex = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 YaBrowser/24.12 Mobile Safari/537.36';
  assert.equal(deviceName(yandex), 'Android · Yandex Browser');
  assert.equal(deviceName(yandex, 'ru'), 'Android · Яндекс Браузер');
});

test('errors and the paired device name follow the request language', async (t) => {
  const { call, invite, config } = await setup(t);
  const error = async (res: Response) => ((await res.json()) as { error: string }).error;
  const pairBad = (headers: Record<string, string>) => call('POST', '/api/devices/pair', undefined, { code: 'x'.repeat(40) }, ANDROID, headers);

  // Без заголовков — английский, X-Lang: ru — русский, Accept-Language — первый поддерживаемый язык.
  assert.match(await error(await pairBad({})), /^The code has expired/);
  assert.match(await error(await pairBad({ 'x-lang': 'ru' })), /^Код устарел или уже использован/);
  assert.match(await error(await pairBad({ 'accept-language': 'de-DE,de;q=0.9,ru;q=0.8,en;q=0.7' })), /^Код устарел/);
  assert.match(await error(await pairBad({ 'x-lang': 'fr', 'accept-language': 'fr, en;q=0.5' })), /^The code has expired/);
  assert.equal(await error(await call('GET', '/api/devices', undefined, undefined, ANDROID, { 'x-lang': 'ru' })), 'Нужен токен');
  assert.equal(await error(await call('GET', '/api/devices')), 'Token required');
  assert.equal(await error(await call('GET', '/api/nope', config.token, undefined, ANDROID, { 'x-lang': 'ru' })), 'Не найдено');

  // Имя нового устройства — на языке того, кто входит.
  const inv = await invite();
  const res = await call('POST', '/api/devices/pair', undefined, { code: inv.code }, 'curl/8', { 'x-lang': 'ru' });
  assert.equal(((await res.json()) as { name: string }).name, 'Устройство');
});
