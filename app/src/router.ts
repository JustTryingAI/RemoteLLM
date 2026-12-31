import { useEffect, useState } from 'preact/hooks';
import { fileHash, type FileLink } from './files';

export type Route =
  | { name: 'list' }
  /** subagent — поверх чата открыта лента его субагента. */
  | { name: 'chat'; id: string; subagent?: string; file?: FileLink }
  | { name: 'new'; projectId?: string }
  | { name: 'import'; projectId: string }
  | { name: 'archive' };

export function parse(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(part => {
    try { return decodeURIComponent(part); } catch { return ''; }
  });
  if (parts[0] === 'chat' && parts[1]) return { name: 'chat', id: parts[1], ...(parts[2] === 'subagent' && parts[3] ? { subagent: parts[3] } : {}) };
  if (parts[0] === 'new') return parts[1] ? { name: 'new', projectId: parts[1] } : { name: 'new' };
  if (parts[0] === 'import' && parts[1]) return { name: 'import', projectId: parts[1] };
  if (parts[0] === 'archive') return { name: 'archive' };
  return { name: 'list' };
}

export function href(route: Route): string {
  switch (route.name) {
    case 'list':
      return '#/';
    case 'chat':
      return `#/chat/${encodeURIComponent(route.id)}` + (route.subagent ? `/subagent/${encodeURIComponent(route.subagent)}` : '') + (route.file ? fileHash(route.file).slice(1) : '');
    case 'new':
      return route.projectId ? `#/new/${encodeURIComponent(route.projectId)}` : '#/new';
    case 'import':
      return `#/import/${encodeURIComponent(route.projectId)}`;
    case 'archive':
      return '#/archive';
  }
}

/** Переход внутри приложения. Помечаем запись истории, чтобы «назад» знал, что она наша. */
export function go(route: Route, replace = false): void {
  const h = href(route);
  if (replace) history.replaceState(history.state, '', h);
  else history.pushState({ inApp: true }, '', h);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

/** Назад: по истории, если пришли сюда из приложения, иначе на список (открыли по ссылке). */
export const back = (): void => backTo({ name: 'list' });

/** То же, но у открытого по ссылке экрана есть свой экран уровнем выше. */
export function backTo(fallback: Route): void {
  if ((history.state as { inApp?: boolean } | null)?.inApp) history.back();
  else go(fallback, true);
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parse(location.hash));
  useEffect(() => {
    const on = () => setRoute(parse(location.hash));
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}
