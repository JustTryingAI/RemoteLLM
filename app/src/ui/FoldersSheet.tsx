import { useEffect, useState } from 'preact/hooks';
import { api, ApiError } from '../api';
import { useAgent } from '../store';
import type { FoldersInfo } from '../types';
import { t, tx } from '../i18n';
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
        setError(err instanceof ApiError && err.status === 404 ? t('folders.outdated') : String(err?.message ?? err)),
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
    <Sheet title={t('list.folders')} onClose={onClose} onBack={onBack}>
      {error && (
        <p class="form-error" role="alert">
          {error}
        </p>
      )}
      {!info && !error && <p class="hint">{t('folders.loading')}</p>}
      {info && (
        <div class="folders">
          <p class="hint">{t('folders.onlyHere')}</p>

          <div class="menu__label">{t('folders.searchInside')}</div>
          {info.roots.length ? info.roots.map((r) => <div class="folders__row project-card__path">{r}</div>) : <p class="hint">{t('folders.autoOff')}</p>}
          <p class="hint">{t('folders.appears', { product: agent.product })}</p>

          {own.length > 0 && <div class="menu__label">{t('folders.manual')}</div>}
          {own.map(row)}

          {found.length > 0 && <div class="menu__label">{t('folders.found', { n: found.length })}</div>}
          {found.map(row)}

          <div class="menu__sep" />
          <p class="hint">
            {tx('folders.howToChange', {
              file: <code>{info.configFile}</code>,
              roots: <code>autoProjectRoots</code>,
              projects: <code>projects</code>,
            })}
          </p>
        </div>
      )}
    </Sheet>
  );
}
