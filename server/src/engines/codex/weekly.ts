import { Rpc, type Launch } from './rpc.js';

type WindowInfo = { windowDurationMins?: number; usedPercent?: number; resetsAt?: number };
type Limits = { limitId?: string | null; primary?: WindowInfo | null; secondary?: WindowInfo | null };
type Response = { rateLimits?: Limits; rateLimitsByLimitId?: Record<string, Limits> | null };
export type Weekly = { usedPercent: number; resetsAt: number };

export function weeklyWindow(data: Response, now = Date.now()): Weekly | null {
  const limits = data?.rateLimitsByLimitId?.codex ?? data?.rateLimits;
  if (limits?.limitId != null && limits.limitId !== 'codex') return null;
  for (const w of [limits?.primary, limits?.secondary]) {
    if (w?.windowDurationMins !== 10080) continue;
    const { usedPercent, resetsAt } = w;
    if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) continue;
    if (typeof resetsAt !== 'number' || !Number.isSafeInteger(resetsAt) || resetsAt * 1000 <= now ||
        resetsAt * 1000 > now + 8 * 86400_000) continue;
    return { usedPercent, resetsAt };
  }
  return null;
}

// Все чаты используют один аккаунт. Объединяем одновременные запросы, результат
// держим не дольше минуты и никогда не возвращаем его после сброса.
export class WeeklyReader {
  private cached?: Weekly;
  private until = 0;
  private pending?: Promise<Weekly | null>;

  read(run: Launch, cwd: string): Promise<Weekly | null> {
    if (this.pending) return this.pending;
    if (Date.now() < this.until) return Promise.resolve(this.cached ?? null);
    this.pending = this.fetch(run, cwd).catch(() => null).then(value => {
      this.cached = value ?? undefined;
      this.until = value ? Math.min(value.resetsAt * 1000, Date.now() + 60_000) : Date.now() + 3000;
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
      return weeklyWindow(await rpc.call<Response>('account/rateLimits/read', {}));
    } finally {
      clearTimeout(timer);
      rpc.close(1000);
    }
  }
}
