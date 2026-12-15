import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { HttpError } from '../../errors.js';
import { Rpc, type Launch } from './rpc.js';

export type HookChange = { key: string; hash: string; enabled: boolean };
type Hook = {
  source: string; sourcePath: string; handlerType: string; key: string; currentHash: string;
  isManaged: boolean; enabled: boolean; trustStatus: string; matcher?: string; command: string;
  statusMessage?: string; eventName: string; timeoutSec: number; async: boolean; additionalContextLimit?: number | null;
};

async function list(rpc: Rpc, cwd: string) {
  const result = await rpc.call<{ data: { cwd: string; hooks: Hook[] }[] }>('hooks/list', { cwds: [cwd] });
  const dir = path.join(cwd, '.codex');
  const files = [path.join(dir, 'hooks.json'), path.join(dir, 'config.toml')];
  const entry = result.data.find(row => path.resolve(row.cwd) === path.resolve(cwd));
  if (!entry) throw new HttpError(409, 'Codex не вернул данные проекта');
  if (process.platform === 'win32' && /^[a-z]:[\\/]/i.test(cwd)) {
    const alternate = (cwd[0] === cwd[0].toUpperCase() ? cwd[0].toLowerCase() : cwd[0].toUpperCase());
    const aliases = files.map(file => alternate + file.slice(1));
    if (entry.hooks.some(h => h.source === 'project' && aliases.includes(path.resolve(h.sourcePath)))) {
      throw new HttpError(409, 'Codex вернул другой регистр диска. Проверьте каталог сессии и обновите список.');
    }
  }
  return entry.hooks.filter(h => h.source === 'project' && !h.isManaged && h.trustStatus !== 'managed'
    && h.handlerType === 'command' && files.includes(path.resolve(h.sourcePath))
    && h.key.startsWith(h.sourcePath + ':') && !!h.currentHash).map(h => ({
    source: '.codex/' + path.basename(h.sourcePath),
    manifest: {
      eventName: h.eventName, matcher: h.matcher || undefined, type: h.handlerType,
      command: h.command, timeoutSec: h.timeoutSec, async: h.async, statusMessage: h.statusMessage,
      additionalContextLimit: h.additionalContextLimit ?? undefined,
    },
    key: h.key, hash: h.currentHash, title: h.statusMessage || h.eventName, event: h.eventName,
    command: h.command, matcher: h.matcher || undefined, enabled: h.enabled, trusted: h.trustStatus === 'trusted',
  }));
}

/** Только локальные команды проекта. Клиент не задаёт путь, команду или хеш для записи. */
export async function projectHooks(run: Launch, cwd: string, change?: HookChange) {
  const rpc = new Rpc(run(cwd), ({ id }) => { if (id !== undefined) rpc.unsupported(id); });
  const done = rpc.done.catch(() => {});
  try {
    await rpc.initialize();
    if (!change) return await list(rpc, cwd);
    const config = await rpc.call<{ layers: { name: { type: string }; version: string }[] }>(
      'config/read', { cwd, includeLayers: true },
    );
    const version = config.layers.find(l => l.name.type === 'user')?.version;
    if (!version) throw new HttpError(409, 'Codex не вернул версию настроек');
    const hook = (await list(rpc, cwd)).find(h => h.key === change.key);
    if (!hook || hook.hash !== change.hash) {
      throw new HttpError(409, 'Хук изменился. Обновите список и проверьте команду ещё раз.');
    }
    await rpc.call('config/value/write', {
      keyPath: 'hooks.state.' + JSON.stringify(hook.key), mergeStrategy: 'replace', expectedVersion: version,
      value: change.enabled ? { enabled: true, trusted_hash: hook.hash } : { enabled: false },
    });
    const updated = await list(rpc, cwd);
    const actual = updated.find(h => h.key === hook.key && h.hash === hook.hash);
    if (!actual || actual.enabled !== change.enabled || actual.trusted !== change.enabled) {
      throw new HttpError(409, 'Не удалось подтвердить состояние хука. Обновите список.');
    }
    return updated;
  } finally {
    rpc.close(0);
    await done;
  }
}

// Правки из интерфейса RemoteLLM, другого клиента Codex или редактора.
// Не читаем пользовательский TOML и не переносим доверие между путями.
export function hookConfigVersion(cwd: string): string {
  const home = process.env.CODEX_HOME || path.join(homedir(), '.codex');
  return [home, path.join(cwd, '.codex')].flatMap(dir =>
    ['config.toml', 'hooks.json'].map(name => {
      const file = statSync(path.join(dir, name), { bigint: true, throwIfNoEntry: false });
      return file ? `${file.ino}:${file.mtimeNs}:${file.ctimeNs}:${file.size}` : '-';
    })
  ).join('|');
}
