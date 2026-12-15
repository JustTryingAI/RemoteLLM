import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Entry } from '../src/store.js';
import type { SessionEvents } from '../src/engine.js';
import { Media, readImageFile, sniffImage } from '../src/media.js';
import { Items } from '../src/engines/codex/convert.js';

test('Codex: просмотр, генерация, файлы и вложенные результаты инструментов', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'remote-images-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'demo');
  mkdirSync(project);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const data = png.toString('base64');
  const media = new Media(path.join(root, 'media'));
  writeFileSync(path.join(project, 'example.png'), png);
  writeFileSync(path.join(root, 'private.png'), png);
  writeFileSync(path.join(project, 'text.png'), 'Not a picture');
  const history: Entry[] = [];
  const events = { entry(e: Entry) { history.push(e); } } as SessionEvents;
  const items = new Items(events, {
    anyProjectDir: () => project,
    saveImage(buffer) {
      const type = sniffImage(buffer);
      return type && media.save(buffer, type);
    },
    saveImageFile(cwd, file) {
      const image = readImageFile(file, cwd, [cwd]);
      return media.save(image.data, image.type);
    },
  }, project);
  const viewed = { id: 'a', type: 'imageView', path: 'example.png' };
  items.update(viewed, false);
  items.update(viewed, true);
  items.update(viewed, true);
  items.update({ id: 'b', type: 'imageGeneration', savedPath: path.join(project, 'example.png') }, true);
  items.update({ id: 'c', type: 'mcpToolCall', result: { content: [{ type: 'image', data }, { type: 'image', data }] } }, true);
  items.update({ id: 'd', type: 'dynamicToolCall', contentItems: [{ type: 'inputImage', imageUrl: 'data:image/png;base64,' + data }] }, true);
  items.update({ id: 'e', type: 'imageGeneration', result: data }, true);
  items.update({ id: 'f', type: 'imageView', path: '../private.png' }, true);
  items.update({ id: 'g', type: 'imageView', path: 'text.png' }, true);
  items.update({ id: 'h', type: 'imageGeneration', savedPath: 'example.png', status: 'failed' }, true);
  items.update({ id: 'i', type: 'imageView', path: 'absent.png' }, true);
  const results = history.filter(e => e.kind === 'tool_result');
  assert.equal(results.length, 9);
  const expected = media.save(png, 'image/png');
  for (const result of results.slice(0, 5)) assert.deepEqual(result.images, [expected]);
  for (const result of results.slice(5)) assert.equal(result.images, undefined);
  assert.ok(!JSON.stringify(history).includes(data));
  rmSync(path.join(project, 'example.png'));
  assert.deepEqual(media.read(expected).data, png);
});

test('only successful Codex imageView expands the preview roots, never paths from the browser', async t => {
  const { ENGINES } = await import('../src/engines/index.js');
  const { loadConfig } = await import('../src/config.js');
  const { Runtime } = await import('../src/runtime.js');
  const { Store } = await import('../src/store.js');
  const root = mkdtempSync(path.join(tmpdir(), 'remote-view-'));
  const config = loadConfig(path.join(root, 'config.json'));
  const current = path.join(root, 'current');
  const other = path.join(root, 'other');
  mkdirSync(current);
  mkdirSync(other);
  config.engine = 'codex';
  config.defaultPermissionMode = 'default';
  config.autoProjectRoots = [];
  config.projects = [current, other].map((dir, i) => ({ id: 'p' + i, name: 'p' + i, path: dir }));
  config.configuredProjects = config.projects;
  config.imageRoots = [];
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const outside = path.join(root, 'outside.png');
  const sibling = path.join(other, 'other.png');
  for (const file of [outside, sibling, path.join(current, 'local.png')]) writeFileSync(file, png);
  writeFileSync(path.join(root, 'fake.png'), 'Not an image');
  const store = new Store(root, { onChat() {}, onEntry() {} });
  const media = new Media(root);
  const original = ENGINES.codex;
  let context!: import('../src/engine.js').EngineContext;
  ENGINES.codex = (ctx, cfg) => { context = ctx; return original(ctx, cfg); };
  t.after(() => {
    ENGINES.codex = original;
    rmSync(root, { recursive: true, force: true });
  });
  const runtime = new Runtime(config, store, media, () => {});
  const chat = runtime.createChat('p0');
  const history: Entry[] = [];
  const items = new Items({ entry(e: Entry) { history.push(e); } } as SessionEvents, context, current);
  function view(file: string, type = 'imageView', status = 'completed') {
    const id = String(history.length);
    items.update({ id, type, status, path: file, savedPath: file }, true);
    const result = history.at(-1);
    assert.ok(result?.kind === 'tool_result');
    return result.images?.[0];
  }
  assert.ok(view('local.png'));
  assert.equal(view(sibling), undefined);
  assert.equal(view(outside), undefined);
  runtime.setToolPreviews(true, 'projects');
  assert.ok(view(sibling));
  assert.equal(view(outside), undefined);
  runtime.setToolPreviews(true, 'all');
  assert.equal(view(outside, 'imageView', 'failed'), undefined);
  assert.equal(view(outside, 'imageGeneration'), undefined);
  assert.equal(view(path.join(root, 'fake.png')), undefined);
  const id = view(outside);
  assert.ok(id);
  assert.deepEqual(media.read(id).data, png);
  assert.throws(() => runtime.imageFile(chat.id, outside), {status: 403});
  runtime.setToolPreviews(false);
  assert.equal(view(outside), undefined);
  runtime.setToolPreviews(true, 'current');
  assert.equal(view(outside), undefined);
  runtime.shutdown();
});
