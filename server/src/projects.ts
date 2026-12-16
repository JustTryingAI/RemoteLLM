import { statSync } from 'node:fs';
import path from 'node:path';
import type { Config, Project } from './config.js';

/** Как часто пересматривать историю движков в поисках новых проектов. */
const RESCAN_MS = 30_000;
let lastScan = 0;

/** Откуда брать папки, где уже работали агенты (Engine.recentDirs каждого подключённого движка). */
type DirSource = () => { path: string; at: number }[];
const sources: DirSource[] = [];

export function registerDirSource(source: DirSource): void {
  sources.push(source);
  lastScan = 0; // новый источник — пересмотреть при следующем обращении
}

/** У некоторых движков доверие к хукам зависит от регистра буквы диска. */
export function engineCwd(project: Project, engine: string, platform = process.platform): string {
  const cwd = project.path;
  if (platform !== 'win32' || !/^[A-Za-z]:[\\/]/.test(cwd)) return cwd;
  const mode = project.windowsDriveCase?.[engine];
  if (mode === 'lower') return cwd[0].toLowerCase() + cwd.slice(1);
  if (mode === 'upper') return cwd[0].toUpperCase() + cwd.slice(1);
  return cwd;
}

const norm = (p: string) => p.toLowerCase().replace(/[\\/]+$/, '');
const inside = (p: string, root: string) => norm(p).startsWith(norm(root) + path.sep.toLowerCase());

/**
 * Проекты, в которых ты уже запускал агента на компьютере, — только внутри autoProjectRoots
 * (по умолчанию — папка, где лежит RemoteLLM). Свежие сверху.
 * id стабилен: это путь от корня, поэтому чаты не теряют проект между перезапусками.
 */
export function discoverProjects(roots: string[], configured: Project[], dirs: { path: string; at: number }[]): Project[] {
  if (!roots.length) return [];
  const seen = new Set(configured.map((p) => norm(p.path)));
  const ids = new Set(configured.map((p) => p.id));
  const found: { project: Project; at: number }[] = [];

  for (const dir of dirs) {
    const full = path.resolve(dir.path);
    const rootIndex = roots.findIndex((r) => inside(full, r));
    if (rootIndex < 0 || seen.has(norm(full))) continue;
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
    const project: Project = { id, name: rel.split(/[\\/]/).join('/'), path: full };
    // Порядок источников истории и написание последнего cwd могут меняться между запусками.
    const root = roots[rootIndex];
    if (process.platform === 'win32' && /^[a-z]:[\\/]/i.test(root)) {
      project.windowsDriveCase = { codex: root[0] === root[0].toLowerCase() ? 'lower' : 'upper' };
    }
    found.push({ project, at: dir.at });
  }
  return found.sort((a, b) => b.at - a.at).map((x) => x.project);
}

/** Папки из всех источников: одна папка — один раз, время — самое свежее. Порядок первого появления сохраняем (от него зависят id). */
function allDirs(): { path: string; at: number }[] {
  const byPath = new Map<string, { path: string; at: number }>();
  for (const source of sources) {
    for (const d of source()) {
      const key = norm(path.resolve(d.path));
      const prev = byPath.get(key);
      if (prev) prev.at = Math.max(prev.at, d.at);
      else byPath.set(key, { ...d });
    }
  }
  return [...byPath.values()];
}

/**
 * Обновляет cfg.projects: сначала проекты из config.json, затем найденные по истории.
 * Не чаще раза в 30 секунд, если не попросить force.
 */
export function refreshProjects(cfg: Config, force = false): void {
  if (!force && Date.now() - lastScan < RESCAN_MS) return;
  lastScan = Date.now();
  try {
    cfg.projects = [...cfg.configuredProjects, ...discoverProjects(cfg.autoProjectRoots, cfg.configuredProjects, allDirs())];
  } catch (err) {
    console.warn('[projects] не удалось просмотреть историю движков:', err);
  }
}
