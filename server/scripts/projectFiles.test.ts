import { strict as assert } from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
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
  for (const name of ['.env', 'credentials.json', 'id_rsa', 'cert.pem', 'server-data/sample.txt'])
    writeFileSync(path.join(dir, name), 'sensitive');
  for (const download of [false, true]) {
    assert.equal((await inspect(title, download, 'notes', 'wrong')).status, 401);
    assert.equal((await inspect('test.txt', download, 'auto')).status, 404);
    for (const file of ['../outside/test.txt', 'redirect/test.txt', 'hard.txt', 'server-data/sample.txt',
      'C:/file', '//host/share/file', title + ':stream', '.env', 'credentials.json', 'id_rsa', 'cert.pem',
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
    assert.deepEqual([a.status, b.status].sort(), [200, 404]);
    const success = a.ok ? a : b;
    assert.ok(success.headers.get('content-disposition')?.includes(encodeURIComponent(file)));
    assert.equal(success.headers.get('content-type'), 'application/octet-stream');
    const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    assert.equal(hash(Buffer.from(await success.arrayBuffer())), hash(contents));
  }
  const id = await ticket(title);
  config.configuredProjects.push({ id: 'another', name: 'Example', path: other });
  assert.equal((await inspect(title, false, 'Example')).status, 404);
  config.configuredProjects = [];
  assert.equal((await redeem(id)).status, 404);
});
