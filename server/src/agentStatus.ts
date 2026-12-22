/**
 * Окно «Агенты»: какие программы запускает сервер, выполнен ли в них вход и есть ли версия новее.
 * Только чтение: ни вход, ни обновление отсюда не запускаются.
 */
import type { AgentAbout, Engine } from './engine.js';

export type AgentStatus = {
  id: string;
  name: string;
  product: string;
  /** Агент новых чатов из config.json. */
  isDefault: boolean;
  /** unavailable — программа не установлена или не ответила. */
  state: 'ready' | 'signedOut' | 'unavailable';
  account?: string;
  version?: string;
  /** Свежая версия в npm; нет поля — узнать не удалось. */
  latest?: string;
  outdated?: boolean;
  /** Команда обновления. Нет — агент обновляется вместе с RemoteLLM. */
  updateCommand?: string;
  loginCommand?: string;
};

const ABOUT_WAIT_MS = 15_000;
const REGISTRY_WAIT_MS = 5_000;
const LATEST_TTL_MS = 60 * 60 * 1000;
const VERSION = /^\d+\.\d+\.\d+(?:[-+.\w]*)$/;

const latestCache = new Map<string, { at: number; version: Promise<string | undefined> }>();

/** Свежая версия пакета. Запрос не несёт ничего о компьютере. Неудачу не запоминаем. */
export function latestVersion(name: string, load: typeof fetch = fetch): Promise<string | undefined> {
  const cached = latestCache.get(name);
  if (cached && Date.now() - cached.at < LATEST_TTL_MS) return cached.version;
  const version = (async () => {
    const res = await load(`https://registry.npmjs.org/${name}/latest`, { signal: AbortSignal.timeout(REGISTRY_WAIT_MS) });
    const found = res.ok ? ((await res.json()) as { version?: unknown }).version : undefined;
    if (typeof found !== 'string' || !VERSION.test(found)) throw new Error('no version');
    return found;
  })().catch(() => {
    latestCache.delete(name);
    return undefined;
  });
  latestCache.set(name, { at: Date.now(), version });
  return version;
}

/** Сравнение по числам: 0.179.0 новее 0.99.0. */
export function isOlder(version: string, latest: string): boolean {
  const parts = (v: string) => v.split(/[-+]/)[0].split('.').map(Number);
  const [a, b] = [parts(version), parts(latest)];
  const i = b.findIndex((n, at) => n !== (a[at] ?? 0));
  return i >= 0 && (a[i] ?? 0) < b[i];
}

async function ask(engine: Engine): Promise<AgentAbout | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      engine.about?.(),
      new Promise<undefined>((resolve) => { timer = setTimeout(resolve, ABOUT_WAIT_MS, undefined); }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function agentStatus(engine: Engine, isDefault: boolean, latestOf = latestVersion): Promise<AgentStatus> {
  const base = { id: engine.id, name: engine.agentName, product: engine.displayName, isDefault };
  const about = await ask(engine);
  if (!about) return { ...base, state: 'unavailable' };
  const { signedIn, account, version, npmPackage, updateCommand, loginCommand } = about;
  const latest = version && npmPackage ? await latestOf(npmPackage) : undefined;
  return {
    ...base, state: signedIn ? 'ready' : 'signedOut', account: signedIn ? account : undefined,
    version, latest, outdated: version && latest ? isOlder(version, latest) : undefined, updateCommand, loginCommand,
  };
}
