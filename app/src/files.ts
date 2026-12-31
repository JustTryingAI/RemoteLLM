import type { Project } from './types';

export type FileLink = { project: string; file: string };

export function fileHash(target: FileLink) {
  return '#/file/' + encodeURIComponent(target.project) + '/' + encodeURIComponent(target.file);
}

export function currentFile(): FileLink | undefined {
  const match = /^#\/(?:chat\/[^/]+\/(?:subagent\/[^/]+\/)?)?file\/([^/]+)\/(.+)$/.exec(location.hash);
  if (!match) return;
  try { return { project: decodeURIComponent(match[1]), file: decodeURIComponent(match[2]) }; }
  catch { return; }
}

export function openFile(target: FileLink) {
  const chat = /^#\/chat\/[^/]+(?:\/subagent\/[^/]+)?/.exec(location.hash)?.[0];
  const hash = chat ? chat + fileHash(target).slice(1) : fileHash(target);
  if (hash === location.hash) return;
  const body = document.querySelector('.reader__body');
  if (body) history.replaceState({ ...history.state, readerTop: body.scrollTop }, '');
  history.pushState({ inApp: true }, '', hash);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

// Resolve document links relative to the document, never to the browser's current path.
export function resolveFile(raw: string, base: FileLink, projects: Project[]): FileLink | undefined {
  if (!raw || raw.startsWith('#') || raw.startsWith('//')) return;
  if (/^https?:/i.test(raw)) {
    try {
      const url = new URL(raw);
      if (url.origin !== location.origin) return;
      if (url.hash.startsWith('#/file/')) raw = url.hash.slice(6);
      else {
        const name = decodeURIComponent(url.pathname.split('/')[1]);
        if (!projects.some(p => p.id === name || p.name === name)) return;
        raw = url.pathname;
      }
    } catch { return; }
  }
  let file: string;
  try { file = decodeURIComponent(raw.split(/[?#]/)[0]).replaceAll('\\', '/'); }
  catch { return; }
  if (/^\/?[a-z]:\//i.test(file) || (file.startsWith('/') && projects.some(p => file.startsWith(p.path + '/')))) {
    file = file.replace(/^\/(?=[a-z]:)/i, '');
    const windows = /^[a-z]:/i.test(file);
    const norm = (s: string) => windows ? s.toLowerCase() : s;
    const matches = projects.filter(p => norm(file).startsWith(norm(p.path.replaceAll('\\', '/')) + '/'))
      .sort((a, b) => b.path.length - a.path.length);
    if (!matches.length || matches[0].path.length === matches[1]?.path.length) return;
    return { project: matches[0].id, file: file.slice(matches[0].path.length + 1) };
  }
  if (file.startsWith('/')) {
    const [, project, ...rest] = file.split('/');
    if (!project || !rest.length || ['api', 'assets', 'kuips'].includes(project)) return;
    return { project, file: rest.join('/') };
  }
  if (file.includes(':') || !base.project) return;
  const parts = base.file.split('/').slice(0, -1);
  for (const part of file.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return;
      parts.pop();
    } else parts.push(part);
  }
  if (parts.length) return { project: base.project, file: parts.join('/') };
}
