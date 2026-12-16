import { useLayoutEffect, useRef } from 'preact/hooks';
import type { RefObject } from 'preact';
import type { Chat, ContextSummary, EffortLevel } from '../types';
import { useAgent } from '../store';
import { useBackClose } from './common';
import { EFFORT_TEXT } from './ModelContext';
import { LimitRing, useDialMode, useWeekly, WeeklyBlock } from './WeeklyLimit';

const DISPLAY_MS = 10_000;
const number = new Intl.NumberFormat('ru-RU');

function Ring({ summary }: { summary?: ContextSummary }) {
  const value = summary?.percentage;
  const pct = summary?.maxTokens ? Math.min(100, 100 * summary.totalTokens / summary.maxTokens) : 0;
  const colors = ['var(--accent)', 'var(--ring-gold)', 'var(--ring-orange)', 'var(--ring-coral)', 'var(--ring-red)'];
  const position = Math.min(4, Math.max(0, (pct - 50) / 10));
  const index = Math.min(3, Math.floor(position));
  const style = {
    '--from': colors[index], '--to': colors[index + 1], '--mix': (position - index) * 100 + '%',
  };
  return (
    <span class="context-ring" style={style} aria-hidden="true">
      <svg viewBox="0 0 48 48" fill="none" stroke-width="3.5">
        <circle cx="24" cy="24" r="21" stroke="var(--border)" />
        <circle class="context-ring__arc" cx="24" cy="24" r="21" pathLength="100"
          stroke-dasharray={`${pct} 100`} stroke-linecap={pct ? 'round' : 'butt'} transform="rotate(-90 24 24)" />
      </svg>
      {value == null ? '—' : `${value}%`}
    </span>
  );
}

type Props = { chat: Chat; offline: boolean; onClose: () => void };

export function ContextDial(props: Props & { open: boolean; onOpen: () => void }) {
  const anchor = useRef<HTMLButtonElement>(null);
  const pct = props.chat.context?.percentage;
  const codex = useAgent(props.chat).id === 'codex';
  const saved = useDialMode();
  const mode = codex ? saved : 'context';
  const showWeek = mode === 'week' || mode === 'both';
  const weekly = useWeekly(props.chat.id, codex && !props.offline && (showWeek || props.open), props.open);
  const contextLabel = pct == null ? 'Контекст: пока нет данных' : `Контекст: занято ${pct}%`;
  const weekLabel = weekly.value ? `Недельный расход Codex: ${weekly.value.usedPercent}%` : 'Недельный лимит недоступен';
  return (
    <>
      <button ref={anchor} type="button" class="context-dial" hidden={mode === 'none'} aria-haspopup="dialog" aria-expanded={props.open}
        aria-label={mode === 'week' ? weekLabel : mode === 'both' ? contextLabel + '. ' + weekLabel : contextLabel} onClick={props.onOpen}>
        {showWeek ? <LimitRing used={weekly.value?.usedPercent} dual={mode === 'both'} inner={pct} /> : <Ring summary={props.chat.context} />}
      </button>
      {props.open && <ContextCard {...props} anchor={anchor} weekly={codex ? weekly : undefined} />}
    </>
  );
}

function Metrics({ summary }: { summary: ContextSummary }) {
  const { maxTokens, totalTokens, percentage, modelWindow, compactAt } = summary;
  const remaining = compactAt ? Math.max(0, compactAt - totalTokens) : undefined;
  return (
    <ul class="ctx__list" aria-label="Токены">
      {([
        ['Занято', totalTokens, percentage],
        ['Свободно', Math.max(0, maxTokens - totalTokens), 100 - percentage],
        ['До автосжатия', remaining, remaining == null ? null : Math.round(100 * remaining / maxTokens)],
        ['Размер модели', modelWindow, null],
        ['Порог автосжатия', compactAt, null],
      ] as const).filter(([, count]) => count != null).map(([label, count, percent]) => (
        <li key={label} class="ctx__row">
          <span>{label}</span>
          <span class="ctx__tokens">
            {percent !== null && `(${percent}%) `}
            {count == null ? '—' : number.format(count)}
          </span>
        </li>
      ))}
    </ul>
  );
}

function ContextCard({ anchor, chat, offline, onClose, weekly }: Props & {
  anchor: RefObject<HTMLButtonElement | null>; weekly?: ReturnType<typeof useWeekly>
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const dismiss = useRef(onClose);
  const returnFocus = useRef(false);
  const renew = useRef<() => void>(() => {});
  const close = useBackClose(() => dismiss.current());
  const agent = useAgent(chat);
  const summary = chat.context;
  const effort = summary ? summary.effort : chat.effort;
  const effortText = effort && Object.hasOwn(EFFORT_TEXT, effort)
    ? EFFORT_TEXT[effort as EffortLevel] : effort || 'По умолчанию';

  useLayoutEffect(() => {
    const dialog = ref.current!;
    const button = anchor.current!;
    returnFocus.current = button.matches(':focus-visible');
    const start = button.getBoundingClientRect();
    dialog.style.top = `${button.hidden ? 12 : start.top}px`;
    dialog.showModal();
    const panel = dialog.getBoundingClientRect();
    const ring = dialog.querySelector<HTMLElement>('.context-ring')!;
    const end = ring.getBoundingClientRect();
    const dx = start.left + start.width / 2 - end.left - end.width / 2;
    const dy = start.top + start.height / 2 - end.top - end.height / 2;
    const inset = [start.top - panel.top, panel.right - start.right, panel.bottom - start.bottom, start.left - panel.left];
    const animations: Animation[] = [];
    if (!button.hidden && !matchMedia('(prefers-reduced-motion: reduce)').matches && dialog.animate) {
      const timing = { duration: 280, easing: 'cubic-bezier(.2,.8,.25,1)', fill: 'both' } as const;
      animations.push(
        dialog.animate([
          { clipPath: `inset(${inset.map(n => n + 'px').join(' ')} round 24px)` },
          { clipPath: 'inset(0px 0px 0px 0px round 20px)' },
        ], timing),
        ring.animate([
          { transform: `translate(${dx}px,${dy}px) scale(${start.width / end.width})` },
          { transform: 'none' },
        ], timing),
      );
      for (const el of dialog.querySelectorAll('.context-card__detail')) {
        animations.push(el.animate([{ opacity: 0 }, { opacity: 0, offset: .35 }, { opacity: 1 }], timing));
      }
    }

    let timer: number | undefined;
    let closing = false;
    let mounted = true;
    dismiss.current = () => {
      if (closing) return;
      closing = true;
      window.clearTimeout(timer);
      for (const animation of animations) animation.reverse();
      void Promise.allSettled(animations.map(a => a.finished)).then(() => { if (mounted) onClose(); });
    };
    renew.current = () => {
      if (!mounted || closing) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(dismiss.current, DISPLAY_MS);
    };
    void Promise.allSettled(animations.map(a => a.finished)).then(renew.current);
    return () => {
      mounted = false;
      window.clearTimeout(timer);
      for (const animation of animations) animation.cancel();
      dialog.close();
      // close() can restore focus automatically, including after a backdrop click.
      if (returnFocus.current) button.focus({ preventScroll: true });
      else if (document.activeElement === button) button.blur();
    };
  }, []);

  return (
    <dialog ref={ref} class="context-card" aria-label="Контекст чата"
      onCancel={e => { e.preventDefault(); returnFocus.current = true; close(); }}
      onClick={e => {
        if (e.target !== e.currentTarget) return renew.current();
        returnFocus.current = e.detail === 0;
        close();
      }}>
      <div class="context-card__body">
        <div class="context-card__head">
          <Ring summary={summary} />
          <div class="context-card__detail">
            <h2 class="sheet__title">Контекст чата</h2>
            <span class="hint">{summary?.model || chat.model || chat.modelChoice || agent.name} · {effortText}</span>
          </div>
        </div>
        <div class="context-card__detail">
          {summary ? (
            <>
              <Metrics summary={summary} />
              <p class="sheet__note">
                {offline ? 'Нет связи · ' : ''}{new Date(summary.at).toLocaleString('ru-RU', {
                  day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit',
                })}
              </p>
            </>
          ) : <p class="sheet__note">{agent.name} пока не сообщил размер и заполненность окна.</p>}
        </div>
      </div>
      {weekly && <WeeklyBlock {...weekly} offline={offline} />}
    </dialog>
  );
}
