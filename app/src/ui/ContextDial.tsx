import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren, RefObject } from 'preact';
import type { Chat, ContextSummary, EffortLevel } from '../types';
import { useAgent } from '../store';
import { useBackClose } from './common';
import { locale, t } from '../i18n';
import { EFFORT_TEXT } from './ModelContext';
import { dialLayout, MeterRing, LimitsDetails, LimitsRing, limitsLabel, useDialMode, useLimits } from './UsageLimits';

const DISPLAY_MS = 10_000;
const number = new Intl.NumberFormat(locale);

function Ring({ summary, outer }: { summary?: ContextSummary; outer?: number }) {
  const pct = summary?.maxTokens ? Math.min(100, 100 * summary.totalTokens / summary.maxTokens) : 0;
  return <MeterRing arcs={outer == null ? [pct] : [outer, pct]} center={summary?.percentage} />;
}

type Props = { chat: Chat; offline: boolean; onClose: () => void };

export function ContextDial(props: Props & { open: boolean; onOpen: () => void }) {
  const anchor = useRef<HTMLButtonElement>(null);
  const limitsAnchor = useRef<HTMLButtonElement>(null);
  const [limitsOpen, setLimitsOpen] = useState(false);
  const pct = props.chat.context?.percentage;
  const agent = useAgent(props.chat);
  const mode = useDialMode(agent.id);
  const limits = useLimits(props.chat.id, agent.id, mode !== 'context' && mode !== 'none');
  const { context, paired, separate } = dialLayout(mode, limits);
  const contextLabel = pct == null ? t('contextDial.noData') : t('contextDial.used', { pct });
  useLayoutEffect(() => {
    if (!separate && limitsOpen) setLimitsOpen(false);
  }, [!!separate, limitsOpen]);
  return (
    <>
      {/* Кольцо контекста скрыто, но остаётся якорем карточки: её открывает и пункт меню «Контекст». */}
      <button ref={anchor} type="button" class="context-dial" hidden={!context}
        aria-haspopup="dialog" aria-expanded={props.open}
        aria-label={paired && limits ? contextLabel + '. ' + limitsLabel(limits) : contextLabel} onClick={props.onOpen}>
        <Ring summary={props.chat.context} outer={paired?.usedPercent} />
      </button>
      {separate && (
        <button ref={limitsAnchor} type="button" class="context-dial" aria-haspopup="dialog" aria-expanded={limitsOpen}
          aria-label={limitsLabel(separate)} onClick={() => setLimitsOpen(true)}>
          <LimitsRing limits={separate} />
        </button>
      )}
      {props.open && (
        <DialCard anchor={anchor} label={t('contextDial.chatContext')} onClose={props.onClose}>
          <ContextDetails chat={props.chat} offline={props.offline} />
          {paired && limits && <LimitsDetails limits={limits} agentName={agent.name} offline={props.offline} />}
        </DialCard>
      )}
      {limitsOpen && separate && limits && (
        <DialCard anchor={limitsAnchor} label={t('contextDial.accountLimits')} onClose={() => setLimitsOpen(false)}>
          <LimitsDetails limits={limits} agentName={agent.name} offline={props.offline} />
        </DialCard>
      )}
    </>
  );
}

function Metrics({ summary }: { summary: ContextSummary }) {
  const { maxTokens, totalTokens, percentage, modelWindow, compactAt } = summary;
  const remaining = compactAt ? Math.max(0, compactAt - totalTokens) : undefined;
  return (
    <ul class="ctx__list" aria-label={t('contextDial.tokens')}>
      {([
        [t('contextDial.rowUsed'), totalTokens, percentage],
        [t('contextDial.rowFree'), Math.max(0, maxTokens - totalTokens), 100 - percentage],
        [t('contextDial.rowToCompact'), remaining, remaining == null ? null : Math.round(100 * remaining / maxTokens)],
        [t('contextDial.rowWindow'), modelWindow, null],
        [t('contextDial.rowCompactAt'), compactAt, null],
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

/** Карточка, которая раскрывается из кольца в шапке и сворачивается обратно в него. */
function DialCard({ anchor, label, onClose, children }: {
  anchor: RefObject<HTMLButtonElement | null>; label: string; onClose: () => void; children: ComponentChildren;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const dismiss = useRef(onClose);
  const returnFocus = useRef(false);
  const renew = useRef<() => void>(() => {});
  const close = useBackClose(() => dismiss.current());

  useLayoutEffect(() => {
    const dialog = ref.current!;
    const button = anchor.current!;
    returnFocus.current = button.matches(':focus-visible');
    const start = button.getBoundingClientRect();
    dialog.style.top = `${button.hidden ? 12 : start.top}px`;
    dialog.showModal();
    if (!button.hidden) {
      // Правый край карточки — у кольца, но карточка целиком на экране (широкая вёрстка, два кольца).
      const room = innerWidth - dialog.offsetWidth - 12;
      dialog.style.right = `${Math.max(12, Math.min(innerWidth - start.right, room))}px`;
    }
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
    <dialog ref={ref} class="context-card" aria-label={label}
      onCancel={e => { e.preventDefault(); returnFocus.current = true; close(); }}
      onClick={e => {
        if (e.target !== e.currentTarget) return renew.current();
        returnFocus.current = e.detail === 0;
        close();
      }}>
      {children}
    </dialog>
  );
}

function ContextDetails({ chat, offline }: { chat: Chat; offline: boolean }) {
  const agent = useAgent(chat);
  const summary = chat.context;
  const effort = summary ? summary.effort : chat.effort;
  const effortText = effort && Object.hasOwn(EFFORT_TEXT, effort)
    ? EFFORT_TEXT[effort as EffortLevel] : effort || t('ui.default');
  return (
    <div class="context-card__body">
      <div class="context-card__head">
        <Ring summary={summary} />
        <div class="context-card__detail">
          <h2 class="sheet__title">{t('contextDial.chatContext')}</h2>
          <span class="hint">{summary?.model || chat.model || chat.modelChoice || agent.name} · {effortText}</span>
        </div>
      </div>
      <div class="context-card__detail">
        {summary ? (
          <>
            <Metrics summary={summary} />
            <p class="sheet__note">
              {offline ? `${t('common.offline')} · ` : ''}{new Date(summary.at).toLocaleString(locale, {
                day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit',
              })}
            </p>
          </>
        ) : <p class="sheet__note">{t('contextDial.noSize', { agent: agent.name })}</p>}
      </div>
    </div>
  );
}
