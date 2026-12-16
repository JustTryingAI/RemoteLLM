import { strict as assert } from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig, SERVER_ROOT } from '../src/config.js';
import { createApi } from '../src/http.js';
import { Media } from '../src/media.js';
import { Runtime } from '../src/runtime.js';
import { Store } from '../src/store.js';

test('project documents, isolated roots and single-use downloads', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'reader-'));
  const dir = path.join(root, 'docs');
  const other = path.join(root, 'outside');
  const data = path.join(dir, 'server-data');
  mkdirSync(dir);
  mkdirSync(other);
  const config = loadConfig(path.join(root, 'config.json'));
  config.dataDir = data;
  config.autoProjectRoots = [];
  config.configuredProjects = [{ id: 'notes', name: 'Example', path: dir }];
  config.projects = [...config.configuredProjects, { id: 'auto', name: 'Other', path: other }];
  const store = new Store(data, { onChat() {}, onEntry() {} });
  const media = new Media(data);
  const runtime = new Runtime(config, store, media, () => {});
  const server = createServer(createApi(config, store, runtime, media));
  t.after(() => {
    server.close();
    runtime.shutdown();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = 'http://127.0.0.1:' + addr.port + '/api/files';
  const inspect = (file: string, download = false, project = 'notes', token = config.token) => fetch(base, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ project, file, download }),
  });
  const redeem = (ticket: string) => fetch(base + '/download', { method: 'POST', body: new URLSearchParams({ ticket }) });
  const ticket = async (file: string) => {
    const res = await inspect(file, true);
    assert.equal(res.status, 200);
    return (await res.json() as { ticket: string }).ticket;
  };
  const title = 'Заметка 1.md';
  const md = '# Пример\r\n\r\n## **Текст**';
  writeFileSync(path.join(dir, title), md);
  writeFileSync(path.join(other, 'test.txt'), 'outside');
  linkSync(path.join(other, 'test.txt'), path.join(dir, 'hard.txt'));
  symlinkSync(other, path.join(dir, 'redirect'), 'junction');
  // Имена, похожие на секреты, — и в начале, и в середине имени.
  const secrets = ['.env', 'credentials.json', 'id_rsa', 'cert.pem', 'server-data/sample.txt', 'my-secrets.txt',
    'api_token.txt', 'prod-credentials.json', 'client_secret_x.json', 'apikey.txt', 'auth.json', 'gradle.properties',
    'main.tfvars', 'chats.db', 'key.ppk', 'prod.env'];
  for (const name of secrets) writeFileSync(path.join(dir, name), 'sensitive');
  // Похожие, но обычные имена открываются.
  for (const name of ['tokenizer.md', 'authors.json', 'keyboard.md']) {
    writeFileSync(path.join(dir, name), 'open');
    assert.equal((await inspect(name)).status, 200, name);
  }
  for (const download of [false, true]) {
    assert.equal((await inspect(title, download, 'notes', 'wrong')).status, 401);
    assert.equal((await inspect('test.txt', download, 'auto')).status, 404);
    for (const file of ['../outside/test.txt', 'redirect/test.txt', 'hard.txt', ...secrets,
      'C:/file', '//host/share/file', title + ':stream',
      '.git/config', 'missing', 'server-data', 'dir\\file', path.join(other, 'test.txt')]) {
      const res = await inspect(file, download);
      assert.equal(res.status, 404, file);
      assert.ok(!(await res.text()).includes(root));
    }
  }
  const doc = await inspect(title, false, 'Example');
  assert.equal(doc.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await doc.json(), { kind: 'markdown', name: title, file: title, project: 'notes', size: Buffer.byteLength(md), data: md });
  const large = randomBytes(2 * 1024 * 1024);
  for (const [file, contents, kind] of [
    ['zero.txt', Buffer.alloc(0), 'text'], ['large.txt', large, 'large'], ['file.zip', large, 'download'],
    ['bad.html', Buffer.from('<script>1</script>'), 'download'], ['bad.md', Buffer.from([255]), 'download'],
    ['bad.svg', Buffer.from('<svg/>'), 'download'], [title, Buffer.from(md), 'markdown'],
  ] as const) {
    writeFileSync(path.join(dir, file), contents);
    assert.equal((await (await inspect(file)).json() as { kind: string }).kind, kind);
    const id = await ticket(file);
    const [a, b] = await Promise.all([redeem(id), redeem(id)]);
    // Отказ — 204: форма не уводит приложение на страницу с ошибкой.
    assert.deepEqual([a.status, b.status].sort(), [200, 204]);
    const success = a.status === 200 ? a : b;
    assert.ok(success.headers.get('content-disposition')?.includes(encodeURIComponent(file)));
    assert.equal(success.headers.get('content-type'), 'application/octet-stream');
    const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    assert.equal(hash(Buffer.from(await success.arrayBuffer())), hash(contents));
  }
  const id = await ticket(title);
  config.configuredProjects.push({ id: 'another', name: 'Example', path: other });
  assert.equal((await inspect(title, false, 'Example')).status, 404);
  config.configuredProjects = [];
  assert.equal((await redeem(id)).status, 204);
  assert.equal((await redeem('')).status, 204);
});

test('server token and chats stay closed behind junctions and other configs', async t => {
  // dataDir задан через junction, а проект указывает на настоящую папку: сравнение по realpath.
  const root = mkdtempSync(path.join(tmpdir(), 'reader-own-'));
  const project = path.join(root, 'project');
  mkdirSync(path.join(project, 'chats'), { recursive: true });
  writeFileSync(path.join(project, 'chats', 'chat.jsonl'), '{}');
  writeFileSync(path.join(project, 'note.txt'), 'open');
  symlinkSync(path.join(project, 'chats'), path.join(root, 'data-link'), 'junction');
  const config = loadConfig(path.join(root, 'config.json'));
  config.dataDir = path.join(root, 'data-link');
  config.autoProjectRoots = [];
  // Пробный сервер со своим REMOTELLM_CONFIG: обычный config.json сервера тоже закрыт.
  config.configuredProjects = [{ id: 'notes', name: 'Notes', path: project }, { id: 'self', name: 'Self', path: path.resolve(SERVER_ROOT, '..') }];
  config.projects = [...config.configuredProjects];
  const store = new Store(path.join(root, 'store'), { onChat() {}, onEntry() {} });
  const media = new Media(path.join(root, 'store'));
  const runtime = new Runtime(config, store, media, () => {});
  const server = createServer(createApi(config, store, runtime, media));
  t.after(() => {
    server.close();
    runtime.shutdown();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const inspect = (project: string, file: string) => fetch('http://127.0.0.1:' + addr.port + '/api/files', {
    method: 'POST', headers: { authorization: 'Bearer ' + config.token, 'content-type': 'application/json' },
    body: JSON.stringify({ project, file }),
  });
  assert.equal((await inspect('notes', 'note.txt')).status, 200);
  assert.equal((await inspect('notes', 'chats/chat.jsonl')).status, 404);
  const own = path.basename(SERVER_ROOT);
  assert.equal((await inspect('self', own + '/package.json')).status, 200);
  // Только читаем: в папку сервера тест ничего не пишет.
  if (existsSync(path.join(SERVER_ROOT, 'config.json'))) assert.equal((await inspect('self', own + '/config.json')).status, 404);
});
