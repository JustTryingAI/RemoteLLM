import type { StoredEntry } from './types';

type E<K extends StoredEntry['kind']> = Extract<StoredEntry, { kind: K }>;

/** Одно действие Claude: вызов инструмента, его результат и (если был) запрос разрешения. */
export type Action = {
  use: E<'tool_use'>;
  hook?: E<'hook'>;
  result?: E<'tool_result'>;
  permission?: E<'permission'>;
  outcome?: 'allow' | 'deny' | 'cancelled';
  /** Ход закончился, а итога этого действия нет: оно уже не идёт. */
  ended?: boolean;
  /** Твои ответы, если это был вопрос агента. */
  answers?: Record<string, string>;
};

export type FeedItem =
  /** file — путь к картинке из вызова инструмента (для заголовка просмотра и имени при сохранении). */
  | { type: 'toolImages'; entry: E<'tool_result'>; generated: boolean; file?: string }
  | { type: 'user'; entry: E<'user'> }
  | { type: 'assistant'; entry: E<'assistant'> }
  | { type: 'actions'; key: number; actions: Action[] }
  | { type: 'result'; entry: E<'result'> }
  | { type: 'note'; entry: E<'system'> | E<'error'> };

/** Агент отправляет письмо другому агенту. Доставленное письмо стоит в ленте само, поэтому строку удачного вызова убираем. */
const isSend = (e: E<'tool_use'>) =>
  e.name === 'mcp__remotellm__send_message' || (e.name === 'MCP' && e.summary === 'remotellm / send_message');

/**
 * Лента → элементы для показа. Подряд идущие действия собираются в одну группу,
 * результат и разрешение прикрепляются к своему действию.
 * previews: true — просмотренные картинки прямо в ленте, false — не показывать,
 * undefined — оставить в карточке действия.
 */
export function buildFeed(entries: StoredEntry[], previews?: boolean): FeedItem[] {
  const out: FeedItem[] = [];
  const byToolUse = new Map<string, Action>();
  const byHook = new Map<string, Action>();
  /** Действия этого хода, о конце которых агент ещё не сообщил. */
  const unfinished = new Set<Action>();
  const byRequest = new Map<string, Action>();
  // Запрос или ответ, пришедшие раньше записи о вызове, ждут её здесь.
  const earlyPermission = new Map<string, E<'permission'>>();
  const earlyAnswer = new Map<string, E<'permission_answer'>>();
  let group: Extract<FeedItem, { type: 'actions' }> | null = null;
  let lastAction: Action | null = null;

  const hide = (action: Action) => {
    const i = out.findIndex((item) => item.type === 'actions' && item.actions.includes(action));
    const item = out[i];
    if (item?.type !== 'actions') return;
    item.actions = item.actions.filter((a) => a !== action);
    if (item.actions.length) return;
    out.splice(i, 1);
    if (group === item) group = null;
  };

  const answer = (action: Action, a: E<'permission_answer'>) => {
    action.outcome = a.outcome;
    if (a.answers) action.answers = a.answers;
  };
  const attach = (action: Action, p: E<'permission'>) => {
    action.permission = p;
    byRequest.set(p.requestId, action);
    const early = earlyAnswer.get(p.requestId);
    if (early) {
      earlyAnswer.delete(p.requestId);
      answer(action, early);
    }
  };

  for (const e of entries) {
    switch (e.kind) {
      case 'hook': {
        let action = byHook.get(e.runId);
        if (!action) {
          if (!group || !group.actions[0]?.hook) {
            group = { type: 'actions', key: e.seq, actions: [] };
            out.push(group);
          }
          action = { use: { kind: 'tool_use', seq: e.seq, at: e.at, name: 'Hook',
            summary: e.title || e.event, toolUseId: e.runId } };
          byHook.set(e.runId, action);
          group.actions.push(action);
        }
        // Запрос разрешения по-прежнему относится к последнему инструменту.
        // Some versions only supply handler metadata at the start of a run.
        action.hook = action.hook?.details
          ? { ...e, details: { ...action.hook.details, ...e.details } }
          : e;
        // Фоновый хук может пережить ход.
        if (e.status === 'running' && e.details?.mode !== 'async') unfinished.add(action);
        else unfinished.delete(action);
        break;
      }
      case 'tool_use': {
        const action: Action = { use: e };
        if (!group || group.actions[0]?.hook) {
          group = { type: 'actions', key: e.seq, actions: [] };
          out.push(group);
        }
        group.actions.push(action);
        byToolUse.set(e.toolUseId, action);
        unfinished.add(action);
        lastAction = action;
        const early = earlyPermission.get(e.toolUseId);
        if (early) {
          earlyPermission.delete(e.toolUseId);
          attach(action, early);
        }
        break;
      }
      case 'tool_result': {
        const action = byToolUse.get(e.toolUseId);
        if (action) unfinished.delete(action);
        if (action && !e.isError && isSend(action.use)) {
          hide(action);
          break;
        }
        if (previews !== undefined && e.images?.length) {
          if (action) action.result = { ...e, images: undefined };
          const generated = action?.use.name === 'ImageGeneration';
          if (generated || previews) {
            group = null;
            // В summary вызова — путь к файлу картинки; у снимка экрана или страницы его нет.
            const file = action?.use.summary;
            out.push({ type: 'toolImages', entry: e, generated, ...(file && /\.\w+$/.test(file) ? { file } : {}) });
          }
        } else if (action) action.result = e;
        break;
      }
      case 'permission': {
        if (e.toolUseId) {
          // Движок назвал вызов: связываем по нему, даже если вызовов подряд несколько.
          const action = byToolUse.get(e.toolUseId);
          if (action) attach(action, e);
          else earlyPermission.set(e.toolUseId, e);
        } else {
          // Старые записи без ID: запрос приходит после вызова инструмента и до результата.
          const action = lastAction && !lastAction.permission && !lastAction.result ? lastAction : null;
          if (action) attach(action, e);
        }
        break;
      }
      case 'permission_answer': {
        const action = byRequest.get(e.requestId);
        if (action) answer(action, e);
        else earlyAnswer.set(e.requestId, e);
        break;
      }
      case 'user':
        group = null;
        out.push({ type: 'user', entry: e });
        break;
      case 'assistant':
        group = null;
        placeReply(out, { type: 'assistant', entry: e });
        break;
      case 'replied':
        // Самой записи в ленте нет: ушедшие ответы становятся письмами собеседнику.
        for (const item of out) if (item.type === 'assistant' && e.seqs.includes(item.entry.seq)) item.entry = { ...item.entry, peer: e.peer };
        break;
      case 'result':
        group = null;
        // После «Стоп» Codex не сообщает, чем закончились хук или команда. Ход окончен, значит, они уже не идут. Если итог придёт позже, он заменит эту отметку.
        for (const action of unfinished) {
          if (action.hook) action.hook = { ...action.hook, status: 'stopped' };
          else action.ended = true;
        }
        unfinished.clear();
        out.push({ type: 'result', entry: e });
        break;
      case 'system':
      case 'error':
        group = null;
        out.push({ type: 'note', entry: e });
        break;
    }
  }
  return out;
}

/** Открытые запросы разрешения чата — в порядке появления. */
export function pendingPermissions(entries: StoredEntry[] | undefined, ids: string[]): E<'permission'>[] {
  if (!entries || !ids.length) return [];
  const want = new Set(ids);
  // Событие ответа может прийти раньше обновления списка запросов чата.
  for (const e of entries) if (e.kind === 'permission_answer') want.delete(e.requestId);
  return entries.filter((e): e is E<'permission'> => e.kind === 'permission' && want.has(e.requestId));
}

// Меняем только порядок показа. Сохранённые seq нужны для дозагрузки записей.
// Уточнения до первого фрагмента и старые ответы без отметки остаются на месте.
export function placeReply(items: FeedItem[], reply: Extract<FeedItem, { type: 'assistant' }>) {
  const start = reply.entry.startedAfterSeq;
  let index = items.length;
  if (start !== undefined) {
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if ((item.type === 'actions' ? item.key : item.entry.seq) <= start) break;
      if (item.type === 'user' && item.entry.delivery === 'steer') index = i;
    }
  }
  items.splice(index, 0, reply);
}
