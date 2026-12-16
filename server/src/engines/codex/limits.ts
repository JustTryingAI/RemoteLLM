import type { UsageLimits } from '../../engine.js';
import { limitWindow, type WindowName } from '../../limits.js';
import { Rpc, type Launch } from './rpc.js';

type WindowInfo = { windowDurationMins?: number; usedPercent?: number; resetsAt?: number };
type Limits = { limitId?: string | null; primary?: WindowInfo | null; secondary?: WindowInfo | null };
type Response = { rateLimits?: Limits; rateLimitsByLimitId?: Record<string, Limits> | null };

const WINDOWS: Record<number, WindowName> = { 300: 'fiveHour', 10080: 'week' };

/** Окна Codex на 5 часов (300 мин) и неделю (10080 мин) из account/rateLimits/read. */
export function codexLimits(data: Response, now = Date.now()): UsageLimits | null {
  const limits = data?.rateLimitsByLimitId?.codex ?? data?.rateLimits;
  if (limits?.limitId != null && limits.limitId !== 'codex') return null;
  const out: UsageLimits = { at: now };
  for (const w of [limits?.primary, limits?.secondary]) {
    const name = w?.windowDurationMins === undefined ? undefined : WINDOWS[w.windowDurationMins];
    if (!w || !name || out[name]) continue;
    const window = limitWindow(w.usedPercent, w.resetsAt, name, now);
    if (window) out[name] = window;
  }
  return out.fiveHour || out.week ? out : null;
}

// Все чаты используют один аккаунт. Объединяем одновременные запросы, результат
// держим не дольше минуты и никогда не возвращаем его после сброса.
export class LimitsReader {
  private cached: UsageLimits | null = null;
  private until = 0;
  private pending?: Promise<UsageLimits | null>;

  read(run: Launch, cwd: string): Promise<UsageLimits | null> {
    if (this.pending) return this.pending;
    if (Date.now() < this.until) return Promise.resolve(this.cached);
    this.pending = this.fetch(run, cwd).catch(() => null).then(value => {
      this.cached = value;
      const resets = value ? Math.min(...[value.fiveHour, value.week].flatMap(w => (w ? [w.resetsAt * 1000] : []))) : 0;
      this.until = value ? Math.min(resets, Date.now() + 60_000) : Date.now() + 3000;
      this.pending = undefined;
      return value;
    });
    return this.pending;
  }

  private async fetch(run: Launch, cwd: string) {
    const rpc = new Rpc(run(cwd), ({ id }) => { if (id !== undefined) rpc.unsupported(id); });
    void rpc.done.catch(() => undefined);
    const timer = setTimeout(() => rpc.close(0), 6000);
    try {
      await rpc.initialize();
      return codexLimits(await rpc.call<Response>('account/rateLimits/read', {}));
    } finally {
      clearTimeout(timer);
      rpc.close(1000);
    }
  }
}
