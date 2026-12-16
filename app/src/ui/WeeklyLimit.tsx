import { useEffect, useState } from 'preact/hooks';
import { api } from '../api';
import { useApp } from '../store';

const options = {
  none: 'Скрыть индикатор', context: 'Только контекст', week: 'Только недельный лимит', both: 'Два кольца',
};
type Mode = keyof typeof options;
const key = 'remotellm.codexDial';
function readMode(): Mode {
  const saved = localStorage.getItem(key);
  return saved && Object.hasOwn(options, saved) ? saved as Mode : 'context';
}

export function useDialMode() {
  const [mode, setMode] = useState(readMode);
  useEffect(() => {
    const sync = () => setMode(readMode());
    window.addEventListener(key, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(key, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);
  return mode;
}

type Weekly = Awaited<ReturnType<typeof api.weeklyLimit>>['weekly'];
export function useWeekly(id: string, enabled: boolean, open: boolean) {
  const [value, setValue] = useState<Weekly>();
  const [attempt, setAttempt] = useState(0);
  // Открытие карточки или долгий запрос не продлевают старое окно.
  useEffect(() => {
    if (!value) return;
    const expires = value.resetsAt * 1000;
    const expire = () => {
      if (Date.now() >= expires) setValue(current => current === value ? undefined : current);
    };
    const timer = window.setTimeout(expire, Math.max(0, expires - Date.now()));
    document.addEventListener('visibilitychange', expire);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', expire);
    };
  }, [value]);
  useEffect(() => {
    if (!enabled) { setValue(undefined); return; }
    let stopped = false;
    let pending = false;
    let timer: number;
    let active: AbortController | undefined;
    async function refresh() {
      if (pending || stopped || document.hidden) return;
      window.clearTimeout(timer);
      pending = true;
      active = new AbortController();
      const deadline = window.setTimeout(() => active?.abort(), 8000);
      const limit = await api.weeklyLimit(id, active.signal).then(r => r.weekly).catch(() => null);
      window.clearTimeout(deadline);
      pending = false;
      if (stopped) return;
      const left = limit ? limit.resetsAt * 1000 - Date.now() : 0;
      setValue(left > 0 ? limit : null);
      timer = window.setTimeout(refresh, left > 0 ? Math.min(left, 60000) : 60000);
    }
    void refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => {
      stopped = true;
      active?.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [enabled, id, open, attempt]);
  return { value: enabled ? value : undefined, retry: () => { setValue(undefined); setAttempt(n => n + 1); } };
}

function arc(radius: number, pct: number | undefined, color: string) {
  return <>
    <circle cx="22" cy="22" r={radius} stroke="var(--border)" />
    <circle cx="22" cy="22" r={radius} pathLength="100" stroke={color} stroke-dasharray={`${pct ?? 0} 100`}
      stroke-linecap={pct ? 'round' : 'butt'} transform="rotate(-90 22 22)" />
  </>;
}

export function LimitRing({ used, inner, dual }: { used?: number; inner?: number; dual?: boolean }) {
  const color = used == null ? 'border' : used >= 90 ? 'ring-red' : used >= 70 ? 'ring-orange' : 'accent';
  const value = dual ? inner : used;
  return <span aria-hidden="true" class={dual ? 'context-ring context-ring--double' : 'context-ring'}>
    <svg viewBox="0 0 44 44" fill="none" stroke-width={dual ? 2.8 : 3.2}>
      {arc(dual ? 20 : 19.25, used, `var(--${color})`)}
      {dual && arc(15, inner, 'var(--accent)')}
    </svg>
    {value == null ? '—' : value + '%'}
  </span>;
}

export function DialSettings() {
  const mode = useDialMode();
  const available = useApp(s => s.agent.id === 'codex' || Object.values(s.chats).some(c => c.agent?.id === 'codex'));
  if (!available) return null;
  return <fieldset class="dial-settings">
    <legend>Индикатор в шапке чата</legend>
    {(Object.keys(options) as Mode[]).map(option =>
      <label key={option} class="dial-option">
        {option === 'none' ? <span class="dial-off" aria-hidden="true">—</span> :
          <LimitRing used={option === 'context' ? 43 : 69} dual={option === 'both'} inner={43} />}
        <span>{options[option]}</span>
        <input type="radio" name="codex-dial" value={option} checked={mode === option} onChange={() => {
          localStorage.setItem(key, option);
          window.dispatchEvent(new Event(key));
        }} />
      </label>)}
    <p class="hint">В двойном индикаторе число и внутреннее кольцо показывают контекст чата, внешнее — недельный расход Codex.</p>
  </fieldset>;
}

function remaining(until: number) {
  const mins = Math.max(0, Math.ceil((until - Date.now()) / 60000));
  return [mins >= 1440 && Math.floor(mins / 1440) + ' д', mins >= 60 && Math.floor(mins / 60) % 24 + ' ч', mins % 60 + ' мин'].filter(Boolean).join(' ');
}

export function WeeklyBlock({ value, retry, offline }: ReturnType<typeof useWeekly> & { offline: boolean }) {
  const used = value?.usedPercent;
  return <div class="context-card__body weekly-block">
    <div class="context-card__head">
      <LimitRing used={used} />
      <div class="context-card__detail">
        <h2 class="sheet__title">Недельный лимит</h2>
        <span class="hint">Codex · Весь аккаунт</span>
      </div>
    </div>
    {value ? <ul class="ctx__list" aria-label="Недельный лимит Codex">
      {[
        ['Использовано', value.usedPercent + '%'],
        ['Осталось', (100 - value.usedPercent) + '%'],
        ['Сброс', new Date(value.resetsAt * 1000).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })],
        ['До сброса', remaining(value.resetsAt * 1000)],
      ].map(([label, text]) => <li key={label} class="ctx__row"><span>{label}</span>
        <span class="ctx__tokens" style={label === 'Осталось' ? { fontWeight: 700, color: value.usedPercent >= 90 ? 'var(--ring-red)' : 'var(--text)' } : undefined}>{text}</span></li>)}
    </ul> : <div class="ctx__row weekly-state" role="status">
      <span>{offline ? 'Нет связи' : value === undefined ? 'Загрузка…' : 'Лимит недоступен'}</span>
      {!offline && value === null && <button type="button" onClick={retry}>Повторить</button>}
    </div>}
  </div>;
}
