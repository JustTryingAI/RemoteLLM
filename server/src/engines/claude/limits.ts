/**
 * Лимиты аккаунта Claude: окно на 5 часов и недельное.
 *
 * Два источника, оба могут пропасть в новой версии SDK:
 *  - событие rate_limit_event в каждом ходе (поле unifiedWindows не описано в типах SDK);
 *  - экспериментальный метод с данными /usage (SDK прямо предупреждает, что его
 *    переименуют или уберут).
 * Поэтому метод ищем по имени во время работы, ответы проверяем по форме, на вызов
 * ставим тайм-аут, а любые ошибки превращаем в «данных нет». Если метода больше нет,
 * лимиты обновляются только из событий хода.
 */
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import type { UsageLimits } from '../../engine.js';
import { current, limitWindow, WINDOW_NAMES, type WindowName } from '../../limits.js';

export const USAGE_METHOD = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET';
const CALL_TIMEOUT_MS = 10_000;
/** Есть открытая сессия — вызов почти бесплатный. */
const LIVE_TTL_MS = 60_000;
/** Сессий нет — для вызова нужен отдельный процесс Claude Code, спрашиваем реже. */
const PROBE_TTL_MS = 5 * 60_000;
const RETRY_MS = 2 * 60_000;

type Fields = Record<string, unknown>;
const fields = (v: unknown): Fields | undefined => (v && typeof v === 'object' ? (v as Fields) : undefined);
const isoSeconds = (v: unknown) => (typeof v === 'string' ? Date.parse(v) / 1000 : undefined);

function collect(pick: (name: WindowName) => ReturnType<typeof limitWindow>, now: number): UsageLimits | null {
  const out: UsageLimits = { at: now };
  for (const name of WINDOW_NAMES) {
    const w = pick(name);
    if (w) out[name] = w;
  }
  return out.fiveHour || out.week ? out : null;
}

/** Ответ метода usage: rate_limits.five_hour / seven_day — проценты и время сброса ISO. */
export function fromUsage(data: unknown, now = Date.now()): UsageLimits | null {
  const limits = fields(fields(data)?.rate_limits);
  if (!limits) return null;
  return collect((name) => {
    const w = fields(limits[name === 'fiveHour' ? 'five_hour' : 'seven_day']);
    return w && limitWindow(w.utilization_precise ?? w.utilization, isoSeconds(w.resets_at), name, now);
  }, now);
}

/** rate_limit_info из события хода: unifiedWindows.five_hour / seven_day — доля 0…1 и сброс в секундах. */
export function fromEvent(info: unknown, now = Date.now()): UsageLimits | null {
  const windows = fields(fields(info)?.unifiedWindows);
  if (!windows) return null;
  return collect((name) => {
    const w = fields(windows[name === 'fiveHour' ? 'five_hour' : 'seven_day']);
    const used = w?.utilization;
    return w && limitWindow(typeof used === 'number' ? used * 100 : undefined, w.resetsAt, name, now);
  }, now);
}

function timeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    // Обработчики висят на p всегда: поздний отказ после тайм-аута не станет необработанным.
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

export type Probe = <T>(fn: (q: Query) => Promise<T>) => Promise<T>;

export class ClaudeLimits {
  constructor(private readonly callTimeoutMs = CALL_TIMEOUT_MS) {}

  private known: UsageLimits | null = null;
  /** Раньше этого времени метод не вызываем. */
  private next = 0;
  /** В этой версии SDK метода нет. */
  private missing = false;
  private pending?: Promise<UsageLimits | null>;

  /** Окна из события хода; всё непонятное пропускаем. */
  record(info: unknown): void {
    try {
      const value = fromEvent(info);
      if (value) this.merge(value);
    } catch {
      /* событие другого формата — ждём следующее */
    }
  }

  /** Последние известные лимиты; при необходимости спрашивает Claude Code. Не бросает. */
  read(live: Query | undefined, probe: Probe): Promise<UsageLimits | null> {
    if (this.pending) return this.pending;
    if (this.missing || Date.now() < this.next) return Promise.resolve(current(this.known));
    this.pending = this.call(live, probe)
      .then((value) => {
        if (value) this.merge(value);
        this.next = Date.now() + (value ? (live ? LIVE_TTL_MS : PROBE_TTL_MS) : RETRY_MS);
        return current(this.known);
      })
      .catch(() => current(this.known))
      .finally(() => {
        this.pending = undefined;
      });
    return this.pending;
  }

  /** Новые окна заменяют старые; окно, которого в новых данных нет, держим до его сброса. */
  private merge(value: UsageLimits): void {
    this.known = { ...current(this.known), ...value };
  }

  private async call(live: Query | undefined, probe: Probe): Promise<UsageLimits | null> {
    const run = async (q: Query) => {
      const method = (q as unknown as Fields)[USAGE_METHOD];
      if (typeof method !== 'function') {
        this.missing = true;
        return null;
      }
      return fromUsage(await timeout(Promise.resolve(method.call(q, { skipBehaviors: true })), this.callTimeoutMs));
    };
    try {
      return await (live ? run(live) : probe(run));
    } catch {
      return null;
    }
  }
}
