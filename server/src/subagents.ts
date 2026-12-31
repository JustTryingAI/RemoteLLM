/**
 * Субагенты: помощники, которых запускает агент чата. У каждого своя лента, в общем списке чатов их нет.
 * На диске: data/subagents/<чат>/index.json — список, <субагент>.jsonl — лента.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { readEntries, readPage, writeAtomic, type Entry, type PageQuery, type StoredEntry } from './store.js';

export type SubagentStatus = 'running' | 'done' | 'failed' | 'stopped';

export type Subagent = {
  id: string;
  title: string;
  /** Вызов инструмента, которым его запустили: по нему приложение находит субагента для строки в ленте чата. */
  toolUseId?: string;
  status: SubagentStatus;
  startedAt: string;
  endedAt?: string;
  /** Что делает сейчас: последний вызов инструмента. */
  last?: { name: string; summary: string };
  /** Остановил человек. Такому субагенту сообщение уже не передать. */
  locked?: boolean;
  /** Закончил, а список после этого ещё не открывали. */
  fresh?: boolean;
  /** Работал до того, как сервер начал вести ленты: её прочитаем у движка, когда откроют. */
  old?: boolean;
};

/** Адрес ленты субагента: в событиях и в приложении он стоит там, где у обычной ленты id чата. */
export const subagentFeed = (chatId: string, id: string) => `${chatId}/subagents/${id}`;

export class Subagents {
  private readonly lists = new Map<string, Subagent[]>();
  private readonly seqs = new Map<string, number>();

  constructor(private readonly dir: string, private readonly onEntry: (feed: string, entry: StoredEntry) => void) {}

  /** undefined — список этого чата ещё не заводили. */
  list(chatId: string): Subagent[] | undefined {
    const known = this.lists.get(chatId);
    if (known) return known;
    const file = path.join(this.dir, chatId, 'index.json');
    if (!existsSync(file)) return undefined;
    const list = JSON.parse(readFileSync(file, 'utf8')) as Subagent[];
    this.lists.set(chatId, list);
    return list;
  }

  init(chatId: string, list: Subagent[]): Subagent[] {
    this.lists.set(chatId, list);
    this.save(chatId);
    return list;
  }

  put(chatId: string, next: Subagent): void {
    const list = this.lists.get(chatId)!;
    const i = list.findIndex((s) => s.id === next.id);
    // Текущее действие меняется часто, а после перезапуска оно не нужно.
    const quiet = i >= 0 && list[i].status === next.status && next.status === 'running';
    if (i >= 0) list[i] = next;
    else list.push(next);
    if (!quiet) this.save(chatId);
  }

  append(chatId: string, id: string, entry: Entry, at = new Date().toISOString()): StoredEntry {
    const feed = subagentFeed(chatId, id);
    const file = this.file(chatId, id);
    const seq = (this.seqs.get(feed) ?? readPage(file, { limit: 1 })[0]?.seq ?? 0) + 1;
    const stored = { ...entry, seq, at } as StoredEntry;
    appendFileSync(file, JSON.stringify(stored) + '\n', 'utf8');
    this.seqs.set(feed, seq);
    this.onEntry(feed, stored);
    return stored;
  }

  entries(chatId: string, id: string, afterSeq = 0): StoredEntry[] {
    return readEntries(this.file(chatId, id), afterSeq);
  }

  page(chatId: string, id: string, query: PageQuery): StoredEntry[] {
    return readPage(this.file(chatId, id), query);
  }

  private file(chatId: string, id: string): string {
    // id присылает движок, а из него получается имя файла.
    if (!/^[\w-]{1,100}$/.test(id)) throw new Error(`bad subagent id ${id}`);
    return path.join(this.dir, chatId, `${id}.jsonl`);
  }

  private save(chatId: string): void {
    mkdirSync(path.join(this.dir, chatId), { recursive: true });
    writeAtomic(path.join(this.dir, chatId, 'index.json'), JSON.stringify(this.lists.get(chatId), null, 1));
  }
}
