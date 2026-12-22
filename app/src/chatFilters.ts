import type { Chat } from './types';

export type Filter = 'all' | 'attention' | 'working';
export type Indicator = 'attention' | 'working' | 'done';

/** Ход закончен, но фоновые задачи агента ещё идут. */
export const inBackground = (chat: Chat) => chat.status === 'idle' && !!chat.background;

function indicator(chat: Chat): Indicator | undefined {
  if (chat.status === 'waiting' || chat.status === 'error') return 'attention';
  if (chat.status === 'working' || inBackground(chat)) return 'working';
  if (chat.status === 'idle' && chat.unread) return 'done';
}

/** Значки относятся ко всему проекту. Цифры на кнопках учитывают проект и поиск. */
export function chatFilters(chats: Record<string, Chat>, project: string | null, query: string, filter: Filter) {
  const indicators = new Map<string, Set<Indicator>>();
  const counts = { working: 0, attention: 0 };
  const list: Chat[] = [];
  let hasChats = false;
  const q = query.trim().toLowerCase();
  for (const chat of Object.values(chats)) {
    if (chat.archived) continue;
    hasChats = true;
    const state = indicator(chat);
    if (state) {
      let states = indicators.get(chat.projectId);
      if (!states) {
        states = new Set<Indicator>();
        indicators.set(chat.projectId, states);
      }
      states.add(state);
    }
    if (project && chat.projectId !== project) continue;
    if (q && !chat.title.toLowerCase().includes(q) && !chat.lastPreview?.toLowerCase().includes(q)) continue;
    if (state === 'working' || state === 'attention') counts[state]++;
    if (filter === 'all' || filter === state) list.push(chat);
  }
  const rank = (c: Chat) => (c.status === 'waiting' ? 0 : c.status === 'error' ? 1 : 2);
  list.sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt));
  return { indicators, counts, list, hasChats };
}
