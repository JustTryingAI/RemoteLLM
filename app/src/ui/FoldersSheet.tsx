import { useEffect, useState } from 'preact/hooks';
import { api, ApiError } from '../api';
import { useAgent } from '../store';
import type { FoldersInfo } from '../types';
import { Sheet, type SheetNavigation } from './common';

/**
 * «Папки»: где можно открывать чаты. Только просмотр — менять их с телефона нельзя
 * намеренно: список правится в config.json на компьютере (см. server/README.md).
 */
export function FoldersSheet({ onClose, onBack }: SheetNavigation) {
  const agent = useAgent();
  const [info, setInfo] = useState<FoldersInfo | null>(null);
  const [error, setError] = useState('');
  useEffect(
    () =>
      void api.folders().then(setInfo, (err) =>
        // 404 — на компьютере ещё старая версия сервера без /api/folders.
        setError(err instanceof ApiError && err.status === 404 ? 'Сервер устарел — перезапустите его на компьютере.' : String(err?.message ?? err)),
      ),
    [],
  );

  const own = info?.projects.filter((p) => !p.auto) ?? [];
  const found = info?.projects.filter((p) => p.auto) ?? [];
  const row = (p: { name: string; path: string }) => (
    <div class="folders__row">
      <span class="project-card__name">{p.name}</span>
      <span class="project-card__path">{p.path}</span>
    </div>
  );

  return (
    <Sheet title="Папки" onClose={onClose} onBack={onBack}>
      {error && (
        <p class="form-error" role="alert">
          {error}
        </p>
      )}
      {!info && !error && <p class="hint">Загружаем…</p>}
      {info && (
        <div class="folders">
          <p class="hint">Чаты открываются только в этих папках.</p>

          <div class="menu__label">Ищем проекты внутри</div>
          {info.roots.length ? info.roots.map((r) => <div class="folders__row project-card__path">{r}</div>) : <p class="hint">Автопоиск выключен</p>}
          <p class="hint">Папка внутри появляется здесь сама, когда вы хоть раз запустите в ней {agent.product} на компьютере.</p>

          {own.length > 0 && <div class="menu__label">Добавлены вручную</div>}
          {own.map(row)}

          {found.length > 0 && <div class="menu__label">Найдены автоматически · {found.length}</div>}
          {found.map(row)}

          <div class="menu__sep" />
          <p class="hint">
            Изменить список — в файле <code>{info.configFile}</code> на компьютере (поля <code>autoProjectRoots</code> и{' '}
            <code>projects</code>), затем перезапустить сервер.
          </p>
        </div>
      )}
    </Sheet>
  );
}
