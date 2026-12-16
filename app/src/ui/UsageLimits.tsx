// Лимиты аккаунта (5 часов и неделя) рядом с кольцом контекста и выбор индикаторов в шапке чата.
import { useEffect, useState } from 'preact/hooks';
import { api } from '../api';
import type { LimitWindow, UsageLimits } from '../types';

const OPTIONS = {
  none: 'Скрыть',
  context: 'Только контекст',
  limits: 'Только лимиты',
  both: 'Контекст и лимиты',
};
export type DialMode = keyof typeof OPTIONS;
const KEY = 'remotellm.headerDials';
const POLL_MS = 60_000;
const NAMES = ['fiveHour', 'week'] as const;
const TITLES = { fiveHour: 'Лимит на 5 часов', week: 'Недельный лимит' };
const SHORT = { fiveHour: '5 часов', week: 'неделя' };

function readMode(): DialMode {
  const saved = localStorage.getItem(KEY);
  return saved && Object.hasOwn(OPTIONS, saved) ? (saved as DialMode) : 'both';
}

export function useDialMode(): DialMode {
  const [mode, setMode] = useState(readMode);
  useEffect(() => {
    const sync = () => setMode(readMode());
    window.addEventListener(KEY, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(KEY, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);
  return mode;
}

const validWindow = (w: unknown): w is LimitWindow =>
  !!w && typeof w === 'object' &&
  Number.isFinite((w as LimitWindow).usedPercent) && Number.isFinite((w as LimitWindow).resetsAt);

/** Только правильные окна, у которых ещё не прошёл сброс; без окон — null. */
function currentLimits(limits: UsageLimits | null | undefined, now = Date.now()): UsageLimits | null {
  if (!limits || typeof limits !== 'object') return null;
  const out: UsageLimits = { at: Number.isFinite(limits.at) ? limits.at : now };
  for (const name of NAMES) {
    const w = limits[name];
    if (validWindow(w) && w.resetsAt * 1000 > now) out[name] = w;
  }
  return out.fiveHour || out.week ? out : null;
}

/** Лимиты аккаунта для чата: раз в минуту, пока вкладка видна. Ошибка оставляет прежние данные. */
export function useLimits(chatId: string, enabled: boolean): UsageLimits | null {
  const [value, setValue] = useState<UsageLimits | null>(null);
  // Окно, у которого прошёл сброс, убираем без нового запроса.
  useEffect(() => {
    if (!value) return;
    const resets = NAMES.flatMap(n => (value[n] ? [value[n]!.resetsAt * 1000] : []));
    const timer = window.setTimeout(() => setValue(v => currentLimits(v)), Math.max(0, Math.min(...resets) - Date.now()) + 500);
    return () => window.clearTimeout(timer);
  }, [value]);
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let timer: number | undefined;
    let active: AbortController | undefined;
    async function refresh() {
      if (stopped || document.hidden) return;
      window.clearTimeout(timer);
      active?.abort();
      const request = (active = new AbortController());
      const deadline = window.setTimeout(() => request.abort(), 15_000);
      try {
        const reply = await api.limits(chatId, request.signal);
        if (!stopped && active === request) setValue(currentLimits(reply?.limits));
      } catch {
        /* нет связи или старый сервер — оставляем то, что было */
      } finally {
        window.clearTimeout(deadline);
      }
      if (!stopped && active === request) timer = window.setTimeout(refresh, POLL_MS);
    }
    const onVisible = () => { if (!document.hidden) void refresh(); };
    void refresh();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      active?.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [chatId, enabled]);
  return enabled ? currentLimits(value) : null;
}

const level = (pct: number) => (pct >= 90 ? 'var(--ring-red)' : pct >= 75 ? 'var(--ring-orange)' : 'var(--accent)');
const percent = (pct: number) => `${Math.round(pct)}%`;

/** Кольцо-шкала: первая дуга снаружи, вторая внутри; в центре — center. */
function MeterRing({ arcs, center }: { arcs: number[]; center: number }) {
  const double = arcs.length > 1;
  const radii = double ? [20, 15] : [19.25];
  return (
    <span aria-hidden="true" class={double ? 'context-ring context-ring--double' : 'context-ring'}>
      <svg viewBox="0 0 44 44" fill="none" stroke-width={double ? 2.8 : 3.2}>
        {radii.map((r, i) => {
          const pct = Math.min(100, Math.max(0, arcs[i]));
          return (
            <g key={r}>
              <circle cx="22" cy="22" r={r} stroke="var(--border)" />
              <circle cx="22" cy="22" r={r} pathLength="100" stroke={level(pct)} stroke-dasharray={`${pct} 100`}
                stroke-linecap={pct ? 'round' : 'butt'} transform="rotate(-90 22 22)" />
            </g>
          );
        })}
      </svg>
      {percent(center)}
    </span>
  );
}

/** Неделя снаружи, 5 часов внутри и в центре. Если окно одно — простое кольцо. */
export function LimitsRing({ limits }: { limits: Pick<UsageLimits, 'fiveHour' | 'week'> }) {
  const { fiveHour, week } = limits;
  const arcs = [week, fiveHour].flatMap(w => (w ? [w.usedPercent] : []));
  return <MeterRing arcs={arcs} center={(fiveHour ?? week)?.usedPercent ?? 0} />;
}

export function limitsLabel(limits: UsageLimits): string {
  return 'Лимиты аккаунта: ' + NAMES.flatMap(n => (limits[n] ? [`${SHORT[n]} — ${percent(limits[n]!.usedPercent)}`] : [])).join(', ');
}

function remaining(until: number) {
  const mins = Math.max(0, Math.ceil((until - Date.now()) / 60_000));
  const days = Math.floor(mins / 1440), hours = Math.floor(mins / 60) % 24, rest = mins % 60;
  if (days) return `${days} д ${hours} ч`;
  if (hours) return `${hours} ч ${rest} мин`;
  return `${rest} мин`;
}

/** Содержимое карточки лимитов: по блоку на окно. */
export function LimitsDetails({ limits, agentName, offline }: { limits: UsageLimits; agentName: string; offline: boolean }) {
  return (
    <>
      {NAMES.map(name => {
        const w = limits[name];
        if (!w) return null;
        const left = Math.max(0, 100 - w.usedPercent);
        return (
          <div key={name} class="context-card__body limits-block">
            <div class="context-card__head">
              <LimitsRing limits={{ [name]: w }} />
              <div class="context-card__detail">
                <h2 class="sheet__title">{TITLES[name]}</h2>
                <span class="hint">{agentName} · общий для аккаунта</span>
              </div>
            </div>
            <ul class="ctx__list context-card__detail" aria-label={TITLES[name]}>
              <li class="ctx__row"><span>Использовано</span><span class="ctx__tokens">{percent(w.usedPercent)}</span></li>
              <li class="ctx__row">
                <span>Осталось</span>
                <span class={w.usedPercent >= 90 ? 'ctx__tokens limits-left limits-left--low' : 'ctx__tokens limits-left'}>{percent(left)}</span>
              </li>
              <li class="ctx__row">
                <span>Сброс</span>
                <span class="ctx__tokens">
                  {new Date(w.resetsAt * 1000).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })}
                </span>
              </li>
              <li class="ctx__row"><span>До сброса</span><span class="ctx__tokens">{remaining(w.resetsAt * 1000)}</span></li>
            </ul>
          </div>
        );
      })}
      <p class="sheet__note limits-note context-card__detail">
        {offline ? 'Нет связи · ' : ''}Данные на {new Date(limits.at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}
      </p>
    </>
  );
}

const SAMPLE = { context: 43, fiveHour: 28, week: 76 };

export function DialSettings() {
  const mode = useDialMode();
  return (
    <fieldset class="dial-settings">
      <legend>Индикаторы в шапке чата</legend>
      {(Object.keys(OPTIONS) as DialMode[]).map(option => (
        <label key={option} class="dial-option">
          <span class="dial-preview" aria-hidden="true">
            {option === 'none' && <span class="dial-off">—</span>}
            {(option === 'context' || option === 'both') && <MeterRing arcs={[SAMPLE.context]} center={SAMPLE.context} />}
            {(option === 'limits' || option === 'both') && <MeterRing arcs={[SAMPLE.week, SAMPLE.fiveHour]} center={SAMPLE.fiveHour} />}
          </span>
          <span>{OPTIONS[option]}</span>
          <input type="radio" name="header-dials" value={option} checked={mode === option} onChange={() => {
            localStorage.setItem(KEY, option);
            window.dispatchEvent(new Event(KEY));
          }} />
        </label>
      ))}
      <p class="hint">
        Кольцо лимитов: внутри и в центре — расход за 5 часов, снаружи — за неделю. Лимиты общие для аккаунта
        и появляются, когда Claude или Codex сообщат расход.
      </p>
    </fieldset>
  );
}
