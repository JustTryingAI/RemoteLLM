/**
 * Безопасный перезапуск под супервизором (supervisor.mjs в папке сервера).
 *
 * npm run restart собирает новую версию в dist-next, помечает её id и просит перезапуск с этим id
 * (чужая или старая сборка в dist-next не подменит работающую). Сервер ждёт, пока
 * ни один чат не работает, не ждёт ответа и не считает в фоне, и передаёт просьбу супервизору по IPC. Тот меняет
 * сборку, проверяет, что новая версия отвечает, а если нет — возвращает прошлую. Итог приходит
 * обратно новому (или вернувшемуся) серверу, и он пишет заметку в чаты, которые просили.
 */
import { HttpError } from './errors.js';
import { notice, type Chat, type Store } from './store.js';

/** Что супервизор сообщает о перезапуске. */
export type RestartResult = { ok: boolean; rolledBack: boolean; error?: string; chatIds: string[] };

type Send = (message: unknown) => unknown;

/** Когда запущен этот процесс сервера: по смене значения видно, что перезапуск прошёл. */
export const STARTED_AT = new Date().toISOString();

const POLL_MS = 2_000;
const MAX_ERROR = 1_500;

const turnOpen = (c: Chat) => c.status === 'working' || c.status === 'waiting';

export class Restarter {
  private readonly chatIds = new Set<string>();
  private build?: string;
  private timer?: NodeJS.Timeout;
  private last?: RestartResult & { at: string };

  constructor(
    private readonly store: Store,
    /** Канал к супервизору; без него сервер запущен сам по себе и перезапускать некому. */
    private readonly send: Send | undefined = process.env.REMOTELLM_SUPERVISOR === '1' ? process.send?.bind(process) : undefined,
    private readonly pollMs = POLL_MS,
    /** Сколько фоновых задач идёт в чате: перезапуск оборвал бы и их. */
    private readonly background: (chatId: string) => number = () => 0,
  ) {}

  get supervised(): boolean {
    return !!this.send;
  }

  /** Чаты, ход или фоновые задачи которых оборвал бы перезапуск. */
  busy(): Chat[] {
    return this.store.list(true).filter((c) => turnOpen(c) || this.background(c.id) > 0);
  }

  state() {
    return {
      supervised: this.supervised,
      pending: !!this.timer,
      waitingFor: this.busy().map((c) => ({ id: c.id, title: c.title, status: turnOpen(c) ? c.status : 'background' })),
      ...(this.last ? { last: this.last } : {}),
    };
  }

  /**
   * build — id проверенной сборки из dist-next/verified.json; chatId — чат, где агент попросил
   * перезапуск: туда придёт заметка об итоге; now — не ждать чаты.
   */
  request(build: string | undefined, chatId?: string, now = false) {
    if (!this.send) throw new HttpError(409, 'notSupervised');
    this.build = build;
    if (chatId && this.store.get(chatId)) this.chatIds.add(chatId);
    if (now) {
      // Сначала уйдёт ответ на запрос, потом супервизор остановит сервер.
      clearInterval(this.timer);
      this.timer = setTimeout(() => this.fire(), 100);
    } else {
      this.timer ??= setInterval(() => {
        if (!this.busy().length) this.fire();
      }, this.pollMs);
    }
    return this.state();
  }

  private fire(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    const chatIds = [...this.chatIds];
    this.chatIds.clear();
    try {
      this.send?.({ type: 'restart', chatIds, build: this.build });
    } catch (err) {
      // Канал к супервизору закрылся: перезапускать некому, но сервер работает дальше.
      console.error(`[restart] could not reach the supervisor: ${(err as Error).message}`);
    }
  }

  /** Итог от супервизора: заметка в чаты, которые просили перезапуск. */
  report(result: RestartResult): void {
    this.last = { ...result, at: new Date().toISOString() };
    const error = (result.error ?? '').slice(0, MAX_ERROR);
    const entry = result.ok
      ? notice('restartDone')
      : result.rolledBack
        ? notice('restartRolledBack', { error })
        : notice('restartFailed', { error });
    for (const id of result.chatIds) if (this.store.get(id)) this.store.append(id, entry);
  }
}

export function isRestartResult(msg: unknown): msg is RestartResult & { type: 'restart-result' } {
  const m = msg as Partial<RestartResult> & { type?: unknown };
  return m?.type === 'restart-result' && typeof m.ok === 'boolean' && Array.isArray(m.chatIds);
}
