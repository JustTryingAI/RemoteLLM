import assert from 'node:assert/strict';
import test from 'node:test';
import { engineCwd } from '../src/projects.js';
import type { Project } from '../src/config.js';

const project: Project = {
  id: 'demo',
  name: 'Demo',
  path: 'D:\\Work\\MyProject',
  windowsDriveCase: { codex: 'lower' },
};

test('drive spelling is opt-in per project and engine', () => {
  assert.equal(engineCwd(project, 'codex', 'win32'), 'd:\\Work\\MyProject');
  assert.equal(engineCwd(project, 'claude', 'win32'), 'D:\\Work\\MyProject');
  assert.equal(engineCwd({ ...project, windowsDriveCase: undefined }, 'codex', 'win32'), project.path);
  assert.equal(engineCwd(project, 'codex', 'linux'), project.path);
  assert.equal(project.path, 'D:\\Work\\MyProject');
});

test('upper case preserves the rest of the path', () => {
  const upper: Project = { ...project, path: 'e:/Work/Mixed', windowsDriveCase: { codex: 'upper' } };
  assert.equal(engineCwd(upper, 'codex', 'win32'), 'E:/Work/Mixed');
});

test('UNC, extended, relative and POSIX paths are unchanged', () => {
  for (const path of ['\\\\host\\share', '\\\\?\\D:\\Work', 'D:relative', '/Work']) {
    assert.equal(engineCwd({ ...project, path }, 'codex', 'win32'), path);
  }
});
