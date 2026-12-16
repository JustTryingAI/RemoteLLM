/**
 * Лимиты аккаунта (окно на 5 часов и недельное) — общая проверка для всех движков.
 * Данные приходят из недокументированных или экспериментальных источников, поэтому
 * всё, что не похоже на окно лимита, отбрасываем, а не показываем.
 */
import type { LimitWindow, UsageLimits } from './engine.js';

const HOUR = 3600_000;
export const WINDOW_MS = { fiveHour: 5 * HOUR, week: 7 * 24 * HOUR } as const;
export type WindowName = keyof typeof WINDOW_MS;
export const WINDOW_NAMES = Object.keys(WINDOW_MS) as WindowName[];

/**
 * Окно лимита или undefined. used — проценты, resetsAt — секунды Unix.
 * Сброс должен быть в будущем и не дальше длины окна (с часом запаса).
 * Перерасход показываем как 100%.
 */
export function limitWindow(used: unknown, resetsAt: unknown, name: WindowName, now = Date.now()): LimitWindow | undefined {
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return undefined;
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt)) return undefined;
  const reset = Math.round(resetsAt);
  if (reset * 1000 <= now || reset * 1000 > now + WINDOW_MS[name] + HOUR) return undefined;
  return { usedPercent: Math.min(100, Math.round(used * 10) / 10), resetsAt: reset };
}

/** Только окна, у которых ещё не прошёл сброс; без окон — null. */
export function current(limits: UsageLimits | null | undefined, now = Date.now()): UsageLimits | null {
  if (!limits) return null;
  const out: UsageLimits = { at: limits.at };
  for (const name of WINDOW_NAMES) {
    const w = limits[name];
    if (w && w.resetsAt * 1000 > now) out[name] = w;
  }
  return out.fiveHour || out.week ? out : null;
}
