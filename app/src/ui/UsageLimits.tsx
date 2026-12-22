import { ChatTitle } from './ChatTitle';
// Лимиты аккаунта (5 часов и неделя) рядом с кольцом контекста и выбор индикаторов в шапке чата.
import { useEffect, useState } from 'preact/hooks';
import { api } from '../api';
import { getState, limitsByAgent, useApp } from '../store';
import type { LimitWindow, UsageLimits } from '../types';
import { locale, t } from '../i18n';

const OPTIONS = {
  auto: t('usage.optAuto'),
  none: t('usage.optNone'),
  context: t('usage.optContext'),
  limits: t('usage.optLimits'),
  both: t('usage.optBoth'),
  fiveHour: t('usage.optFiveHour'),
  week: t('usage.optWeek'),
  compact: t('usage.optCompact'),
  splitWeek: t('usage.optSplitWeek'),
  compactShort: t('usage.optCompactShort'),
};
export type DialMode = keyof typeof OPTIONS;
const KEY = 'remotellm.headerDials';
const ENGINES = ['codex', 'claude'] as const;
const POLL_MS = 60_000;
const NAMES = ['fiveHour', 'week'] as const;
const TITLES = { fiveHour: t('usage.titleFiveHour'), week: t('usage.titleWeek') };
const SHORT = { fiveHour: t('usage.shortFiveHour'), week: t('usage.shortWeek') };

/** Режим один для всех агентов, поэтому прежние отдельные ключи больше не нужны. */
function saveMode(mode: string): void {
  localStorage.setItem(KEY, mode);
  for (const engine of ENGINES) localStorage.removeItem(KEY + '.' + engine);
}

function readMode(): DialMode {
  const { loaded, agent } = getState();
  const old = (engine: string) => localStorage.getItem(KEY + '.' + engine);
  const previous = ENGINES.map(old).find(mode => mode != null);
  // Раньше режим хранился у каждого агента. Оставляем выбранный для агента по умолчанию.
  if (loaded && previous != null) saveMode(old(agent.id) ?? localStorage.getItem(KEY) ?? previous);
  const saved = localStorage.getItem(KEY);
  return saved && Object.hasOwn(OPTIONS, saved) ? (saved as DialMode) : 'auto';
}

export function useDialMode(): DialMode {
  const [mode, setMode] = useState(readMode);
  useEffect(() => {
    const sync = () => setMode(readMode());
    sync();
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

/** Окна всех агентов вместе: период есть, если он есть хотя бы у одного. */
const joinLimits = (list: Iterable<UsageLimits | null>) => currentLimits(Object.assign({}, ...list));

/** Лимиты аккаунта для чата: раз в минуту, пока вкладка видна. Ошибка оставляет прежние данные. */
export function useLimits(chatId: string, engine: string, enabled: boolean): UsageLimits | null {
  // При смене чата первый кадр сразу использует действующие окна этого движка.
  const [value, setValue] = useState(() => currentLimits(limitsByAgent.get(engine)));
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
        if (!stopped && active === request) {
          const fresh = currentLimits(reply?.limits);
          if (fresh) limitsByAgent.set(engine, fresh);
          else limitsByAgent.delete(engine);
          setValue(fresh);
        }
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
  }, [chatId, engine, enabled]);
  return enabled ? currentLimits(value) : null;
}

function ringStyle(pct: number) {
  const colors = ['var(--accent)', 'var(--ring-gold)', 'var(--ring-orange)', 'var(--ring-coral)', 'var(--ring-red)'];
  const position = Math.min(4, Math.max(0, (pct - 50) / 10));
  const index = Math.min(3, Math.floor(position));
  return {
    '--from': colors[index], '--to': colors[index + 1], '--mix': (position - index) * 100 + '%',
  };
}
const percent = (pct: number) => `${Math.round(pct)}%`;

/** Кольцо-шкала: первая дуга снаружи, вторая внутри; в центре — center. */
export function MeterRing({ arcs, center }: { arcs: number[]; center?: number }) {
  const double = arcs.length > 1;
  const radii = double ? [20, 15] : [19.25];
  return (
    <span aria-hidden="true" class={double ? 'context-ring context-ring--double' : 'context-ring'} data-full={double && center === 100 || undefined}>
      <svg viewBox="0 0 44 44" fill="none" stroke-width={double ? 2.8 : 3.2}>
        {radii.map((r, i) => {
          const pct = Math.min(100, Math.max(0, arcs[i]));
          return (
            <g key={r}>
              <circle cx="22" cy="22" r={r} stroke="var(--border)" />
              <circle cx="22" cy="22" r={r} pathLength="100" class="context-ring__arc" style={ringStyle(pct)} stroke-dasharray={`${pct} 100`}
                stroke-linecap={pct ? 'round' : 'butt'} transform="rotate(-90 22 22)" />
            </g>
          );
        })}
      </svg>
      {center == null ? '—' : percent(center)}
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
  return t('usage.label', { list: NAMES.flatMap(n => (limits[n] ? [`${SHORT[n]} — ${percent(limits[n]!.usedPercent)}`] : [])).join(', ') });
}

function remaining(until: number) {
  const mins = Math.max(0, Math.ceil((until - Date.now()) / 60_000));
  const days = Math.floor(mins / 1440), hours = Math.floor(mins / 60) % 24, rest = mins % 60;
  if (days) return t('usage.days', { d: days, h: hours });
  if (hours) return t('usage.hours', { h: hours, m: rest });
  return t('usage.minutes', { m: rest });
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
                <span class="hint">{t('usage.shared', { agent: agentName })}</span>
              </div>
            </div>
            <ul class="ctx__list context-card__detail" aria-label={TITLES[name]}>
              <li class="ctx__row"><span>{t('usage.used')}</span><span class="ctx__tokens">{percent(w.usedPercent)}</span></li>
              <li class="ctx__row">
                <span>{t('usage.left')}</span>
                <span class={w.usedPercent >= 90 ? 'ctx__tokens limits-left limits-left--low' : 'ctx__tokens limits-left'}>{percent(left)}</span>
              </li>
              <li class="ctx__row">
                <span>{t('usage.reset')}</span>
                <span class="ctx__tokens">
                  {new Date(w.resetsAt * 1000).toLocaleString(locale, { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })}
                </span>
              </li>
              <li class="ctx__row"><span>{t('usage.untilReset')}</span><span class="ctx__tokens">{remaining(w.resetsAt * 1000)}</span></li>
            </ul>
          </div>
        );
      })}
      <p class="sheet__note limits-note context-card__detail">
        {offline ? `${t('common.offline')} · ` : ''}{t('usage.dataAt', { time: new Date(limits.at).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }) })}
      </p>
    </>
  );
}

function choices(limits: UsageLimits | null): DialMode[] {
  const options: DialMode[] = ['none', 'auto', 'context'];
  if (!limits) return options;
  options.push('limits', 'both');
  if (limits.week && limits.fiveHour) options.push('fiveHour', 'week', 'splitWeek');
  if (limits.week) options.push('compact');
  if (limits.fiveHour) options.push('compactShort');
  return options;
}

// У агента с одним окном сохраняем выбранный вид и показываем в нём то окно, которое есть.
function effectiveMode(mode: DialMode, limits: UsageLimits | null): DialMode {
  if (limits && !(limits.week && limits.fiveHour)) {
    if (mode === 'week' || mode === 'fiveHour') return 'limits';
    if (mode === 'splitWeek') return 'both';
    if (mode === 'compact' || mode === 'compactShort') return limits.week ? 'compact' : 'compactShort';
  }
  return choices(limits).includes(mode) ? mode : 'auto';
}

export function dialLayout(mode: DialMode, limits: UsageLimits | null) {
  const { week, fiveHour } = limits ?? {};
  const selected = effectiveMode(mode, limits);
  const context = !['none', 'limits', 'week', 'fiveHour'].includes(selected);
  let paired: LimitWindow | undefined;
  let separate: UsageLimits | null = null;
  if (limits) {
    switch (selected) {
      case 'auto':
        if (week && fiveHour) separate = limits;
        else paired = week ?? fiveHour;
        break;
      case 'compact': paired = week; break;
      case 'compactShort': paired = fiveHour; break;
      case 'fiveHour': separate = { fiveHour, at: limits.at }; break;
      case 'week':
      case 'splitWeek': separate = { week, at: limits.at }; break;
      case 'limits':
      case 'both': separate = limits; break;
    }
  }
  return { context, paired, separate };
}

export function DialSummary({ state }: { state: string }) {
  const limits = joinLimits(limitsByAgent.values());
  const mode = readMode();
  const summary = state + ' • ' + OPTIONS[limits ? effectiveMode(mode, limits) : mode];
  return <span class="menu__value" title={summary}><ChatTitle title={summary} flush /></span>;
}

function useEngineLimits(engine: string): UsageLimits | null {
  const id = useApp(s => Object.values(s.chats).find(c => (c.agent?.id ?? s.agent.id) === engine)?.id);
  return useLimits(id ?? '', engine, !!id);
}

export function DialSettings() {
  const mode = useDialMode();
  const limits = joinLimits([useEngineLimits('codex'), useEngineLimits('claude')]);
  const options = choices(limits);
  const sample = limits && {
    ...limits,
    week: limits.week && { ...limits.week, usedPercent: 76 },
    fiveHour: limits.fiveHour && { ...limits.fiveHour, usedPercent: 28 },
  };
  return (
    <fieldset class="dial-settings">
      <legend>{t('usage.header')}</legend>
      {options.map(option => {
        const { context, paired, separate } = dialLayout(option, sample);
        return (
          <label key={option} class="dial-option">
            <span class="dial-preview" aria-hidden="true">
              {option === 'none' && <span class="dial-off">—</span>}
              {context && <MeterRing arcs={paired ? [paired.usedPercent, 43] : [43]} center={43} />}
              {separate && <LimitsRing limits={separate} />}
            </span>
            <span>{OPTIONS[option]}</span>
            <input type="radio" name="header-dials" value={option}
              checked={effectiveMode(mode, limits) === option} onClick={() => {
                saveMode(option);
                window.dispatchEvent(new Event(KEY));
              }} />
          </label>
        );
      })}
      <p class="hint">{t(limits ? 'usage.autoHint' : 'usage.autoNoData')}</p>
    </fieldset>
  );
}
