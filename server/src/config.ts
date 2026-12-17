import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PERMISSION_MODES, type PermissionMode } from './engine.js';

export type Project = {
  id: string;
  name: string;
  path: string;
  /** Описания команд, привязанные к проверенной версии хука. */
  hookDescriptions?: Record<string, string>;
  windowsDriveCase?: Record<string, 'lower' | 'upper'>;
};

export type Config = {
  /** Адрес, на котором слушает сервер. По умолчанию только этот компьютер. */
  host: string;
  port: number;
  /** Секрет для всех запросов. Генерируется при первом запуске. */
  token: string;
  /**
   * Папки, где можно запускать чаты: из config.json плюс найденные автоматически
   * (см. autoProjectRoots). Обновляется на ходу — см. projects.ts.
   */
  projects: Project[];
  /** Проекты, явно перечисленные в config.json (вычисляется при загрузке). */
  configuredProjects: Project[];
  /**
   * Корни, внутри которых проекты находятся сами: любая папка, где ты уже запускал
   * агента на компьютере (кроме служебных worktree). Пустой список — только projects.
   */
  autoProjectRoots: string[];
  /** Движок новых чатов: 'claude' или 'codex' (см. engines/index.ts). Старые чаты остаются на своём. */
  engine: string;
  defaultPermissionMode: PermissionMode;
  /** Через сколько минут простоя закрывать процесс агента у чата (история остаётся). */
  idleCloseMinutes: number;
  /** Папка со сборкой приложения (PWA), которую сервер раздаёт как сайт. */
  publicDir: string;
  /** Папка для списка чатов и истории сообщений. */
  dataDir: string;
  /**
   * Папки вне проектов, картинки из которых можно смотреть с телефона
   * (например, куда Codex сохраняет сгенерированное). Папки проектов открыты всегда.
   */
  imageRoots: string[];
  /**
   * Путь к Codex CLI (в Windows — к codex.exe). Не задан — сервер ищет сам: codex.exe в PATH
   * или внутри npm-пакета за codex.cmd. Нужен для других установок: pnpm, yarn, своя сборка.
   */
  codexPath?: string;
};


/** Папка сервера (где package.json) — и из src/, и из собранного dist/src/. */
export const SERVER_ROOT = (() => {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!existsSync(path.join(dir, 'package.json'))) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('Could not find the server package.json');
    dir = parent;
  }
  return dir;
})();

const DEFAULTS: Omit<Config, 'token' | 'configuredProjects'> = {
  host: '127.0.0.1',
  port: 8787,
  // Сам RemoteLLM; свои проекты — в config.json или через autoProjectRoots.
  projects: [{ id: 'remotellm', name: 'RemoteLLM', path: path.resolve(SERVER_ROOT, '..') }],
  engine: 'claude',
  defaultPermissionMode: 'acceptEdits',
  idleCloseMinutes: 15,
  publicDir: '../app/dist',
  dataDir: 'data',
  imageRoots: [path.join(os.homedir(), '.codex', 'generated_images')],
  // Папка, рядом с которой лежит RemoteLLM: обычно там и остальные проекты.
  autoProjectRoots: [path.resolve(SERVER_ROOT, '..', '..')],
};

/** Файл настроек. REMOTELLM_CONFIG — другой файл (например, для пробного сервера рядом с рабочим). */
export const CONFIG_FILE = process.env.REMOTELLM_CONFIG ? path.resolve(process.env.REMOTELLM_CONFIG) : path.join(SERVER_ROOT, 'config.json');

export function loadConfig(file = CONFIG_FILE): Config {
  const exists = existsSync(file);
  const raw: Partial<Config> = exists ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const cfg: Config = { ...DEFAULTS, token: '', configuredProjects: [], ...raw };

  if (cfg.engine === 'codex' && raw.defaultPermissionMode === undefined) cfg.defaultPermissionMode = 'default';
  let changed = !exists;
  if (typeof cfg.token !== 'string' || cfg.token.length < 32) {
    cfg.token = randomBytes(32).toString('base64url');
    changed = true;
  }
  if (changed) {
    const { configuredProjects: _derived, ...persisted } = cfg;
    writeFileSync(file, JSON.stringify(persisted, null, 2) + '\n', 'utf8');
  }

  if (!PERMISSION_MODES.includes(cfg.defaultPermissionMode)) {
    throw new Error(`defaultPermissionMode "${cfg.defaultPermissionMode}" is not supported`);
  }

  const ids = new Set<string>();
  cfg.projects = cfg.projects.filter((p) => {
    if (!/^[\w.-]+$/.test(p.id) || ids.has(p.id)) {
      console.warn(`[config] skipping a project with an invalid or duplicate id: ${p.id}`);
      return false;
    }
    if (!existsSync(p.path)) {
      console.warn(`[config] project folder not found, skipping: ${p.path}`);
      return false;
    }
    ids.add(p.id);
    p.path = path.resolve(p.path);
    return true;
  });

  if (!['127.0.0.1', '::1', 'localhost'].includes(cfg.host)) {
    console.warn(
      `[config] WARNING: the server listens on ${cfg.host}, not only on this computer. ` +
        'For phone access it is safer to keep 127.0.0.1 and use tailscale serve.',
    );
  }

  cfg.dataDir = path.resolve(SERVER_ROOT, cfg.dataDir);
  cfg.publicDir = path.resolve(SERVER_ROOT, cfg.publicDir);
  cfg.codexPath = typeof cfg.codexPath === 'string' && cfg.codexPath.trim() ? cfg.codexPath.trim() : undefined;
  if (cfg.codexPath && path.isAbsolute(cfg.codexPath) && !existsSync(cfg.codexPath)) {
    console.warn(`[config] codexPath not found: ${cfg.codexPath}`);
  }
  cfg.imageRoots = (Array.isArray(cfg.imageRoots) ? cfg.imageRoots : []).filter((p) => typeof p === 'string').map((p) => path.resolve(p));
  cfg.autoProjectRoots = (Array.isArray(cfg.autoProjectRoots) ? cfg.autoProjectRoots : [])
    .filter((p) => typeof p === 'string' && existsSync(p))
    .map((p) => path.resolve(p));
  cfg.configuredProjects = cfg.projects;
  return cfg;
}
