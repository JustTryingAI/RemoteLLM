import type { Chat, Project } from './types';

/**
 * Проекты по свежести: сначала те, где недавно были чаты, затем в порядке сервера
 * (он ставит выше проекты со свежими сессиями Claude Code на компьютере).
 */
export function byRecentUse(projects: Project[], chats: Record<string, Chat>): Project[] {
  const last = new Map<string, string>();
  for (const c of Object.values(chats)) {
    const prev = last.get(c.projectId);
    if (!prev || c.updatedAt > prev) last.set(c.projectId, c.updatedAt);
  }
  return projects
    .map((p, i) => ({ p, i, t: last.get(p.id) ?? '' }))
    .sort((a, b) => b.t.localeCompare(a.t) || a.i - b.i)
    .map((x) => x.p);
}
