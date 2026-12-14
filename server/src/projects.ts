import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config, Project } from './config.js';

/** Как часто пересматривать историю Claude Code в поисках новых проектов. */
const RESCAN_MS = 30_000;
let lastScan = 0;

/** Папка с журналами сессий Claude Code: ~/.claude/projects (или CLAUDE_CONFIG_DIR/projects). */
function claudeProjectsDir(): string {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
}

/** Рабочая папка сессии — из первых строк журнала, где есть "cwd". Читаем только начало файла. */
function sessionCwd(file: string): string | undefined {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(256 * 1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.subarray(0, n).toString('utf8').split('\n')) {
      if (!line.includes('"cwd"')) continue;
      try {
        const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd;
        if (typeof cwd === 'string' && cwd) return cwd;
      } catch {
        /* строка обрезана на границе буфера */
      }
    }
  } finally {
    closeSync(fd);
  }
  return undefined;
}

const norm = (p: string) => p.toLowerCase().replace(/[\\/]+$/, '');
const inside = (p: string, root: string) => norm(p).startsWith(norm(root) + path.sep.toLowerCase());

/**
 * Проекты, в которых ты уже запускал Claude Code на ноутбуке, — только внутри autoProjectRoots
 * (по умолчанию — папка, где лежит RemoteLLM) и без служебных worktree. Свежие сверху.
 * id стабилен: это путь от корня, поэтому чаты не теряют проект между перезапусками.
 */
export function discoverProjects(roots: string[], configured: Project[]): Project[] {
  const dir = claudeProjectsDir();
  if (!roots.length || !existsSync(dir)) return [];
  const seen = new Set(configured.map((p) => norm(p.path)));
  const ids = new Set(configured.map((p) => p.id));
  const found: { project: Project; at: number }[] = [];

  for (const name of readdirSync(dir)) {
    if (name.includes('--claude-worktrees')) continue;
    const folder = path.join(dir, name);
    let files: { file: string; at: number }[];
    try {
      files = readdirSync(folder)
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => ({ file: path.join(folder, f), at: statSync(path.join(folder, f)).mtimeMs }))
        .sort((a, b) => b.at - a.at);
    } catch {
      continue;
    }
    let cwd: string | undefined;
    for (const f of files.slice(0, 3)) {
      try {
        cwd = sessionCwd(f.file);
      } catch {
        cwd = undefined;
      }
      if (cwd) break;
    }
    if (!cwd) continue;

    const full = path.resolve(cwd);
    const rootIndex = roots.findIndex((r) => inside(full, r));
    if (rootIndex < 0 || /[\\/]\.claude[\\/]worktrees([\\/]|$)/i.test(full)) continue;
    if (seen.has(norm(full))) continue;
    try {
      if (!statSync(full).isDirectory()) continue;
    } catch {
      continue;
    }
    seen.add(norm(full));

    const rel = path.relative(roots[rootIndex], full);
    let id = rel.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
    if (ids.has(id)) id = `${id}-${rootIndex + 1}`;
    if (ids.has(id)) continue;
    ids.add(id);
    found.push({ project: { id, name: rel.split(/[\\/]/).join('/'), path: full }, at: files[0]?.at ?? 0 });
  }
  return found.sort((a, b) => b.at - a.at).map((x) => x.project);
}

/**
 * Обновляет cfg.projects: сначала проекты из config.json, затем найденные по истории.
 * Не чаще раза в 30 секунд, если не попросить force.
 */
export function refreshProjects(cfg: Config, force = false): void {
  if (!force && Date.now() - lastScan < RESCAN_MS) return;
  lastScan = Date.now();
  try {
    cfg.projects = [...cfg.configuredProjects, ...discoverProjects(cfg.autoProjectRoots, cfg.configuredProjects)];
  } catch (err) {
    console.warn('[projects] не удалось просмотреть историю Claude Code:', err);
  }
}
