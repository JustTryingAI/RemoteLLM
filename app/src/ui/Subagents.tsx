import { useEffect, useState } from 'preact/hooks';
import { api } from '../api';
import { duration } from '../format';
import { t } from '../i18n';
import { useGrowingField, useMessageDraft } from '../messageDraft';
import { onMessageKey } from '../messageKeys';
import { backTo } from '../router';
import { actions, subagentFeed, useAgent } from '../store';
import type { Chat, Subagent } from '../types';
import { dismissSheet, Icon, IconButton, navigateFromSheet, Sheet } from './common';
import { toolKind } from './Feed';
import './subagents.css';

const NONE: Subagent[] = [];
const isRunning = (s: Subagent) => s.status === 'running';

/** Сколько работает или работал. Минуты без секунд: строка не должна всё время меняться. */
function worked(s: Subagent, now: number): string {
  if (s.old || (!s.endedAt && !isRunning(s))) return '';
  const ms = Math.max(0, (s.endedAt ? Date.parse(s.endedAt) : now) - Date.parse(s.startedAt));
  return duration(ms < 60_000 ? Math.round(ms / 1000) * 1000 : Math.floor(ms / 60_000) * 60_000);
}

/** Текущее время, пока оно нужно. */
function useNow(on: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => window.clearInterval(timer);
  }, [on]);
  return now;
}

const STATE = { running: 'subagents.running', done: 'common.done', failed: 'common.error', stopped: 'subagents.stopped' } as const;
const MARK = { done: 'check', failed: 'alert', stopped: 'stop' } as const;

function Mark({ status }: { status: Subagent['status'] }) {
  return (
    <span class={`subagent-mark subagent-mark--${status}`} aria-hidden="true">
      {status === 'running' ? <span class="spinner" style={{ width: 16, height: 16 }} /> : <Icon name={MARK[status]} size={18} />}
    </span>
  );
}

/** Строка над полем ввода: кто работает сейчас, а потом — сколько закончили, пока список не откроют. */
export function SubagentsBar({ list = NONE, onOpen }: { list?: Subagent[]; onOpen: () => void }) {
  const running = list.filter(isRunning).length;
  const fresh = list.filter((s) => s.fresh).length;
  if (!running && !fresh) return null;
  return (
    <button type="button" class="subagents-bar" aria-haspopup="dialog" onClick={onOpen}>
      <Mark status={running ? 'running' : 'done'} />
      <span class="subagents-bar__text">{running ? t('subagents.barRunning', { n: running }) : t('subagents.barDone', { n: fresh })}</span>
      <Icon name="chevron" size={18} />
    </button>
  );
}

export function SubagentsSheet({ chatId, list = NONE, onClose }: { chatId: string; list?: Subagent[]; onClose: () => void }) {
  const now = useNow(list.some(isRunning));
  const fresh = list.some((s) => s.fresh);
  useEffect(() => {
    if (fresh) void actions.subagentsSeen(chatId).catch(() => {});
  }, [fresh]);
  // Сначала те, кто работает, потом недавно закончившие.
  const order = [...list].sort((a, b) => Number(isRunning(b)) - Number(isRunning(a)) || (b.endedAt ?? b.startedAt).localeCompare(a.endedAt ?? a.startedAt));
  return (
    <Sheet title={t('subagents.title')} onClose={onClose}>
      <div class="menu">
        {order.map((s) => (
          <button type="button" class="menu__item" key={s.id} onClick={() => {
            navigateFromSheet({ name: 'chat', id: chatId, subagent: s.id });
            onClose();
          }}>
            <Mark status={s.status} />
            <span class="menu__text">
              {s.title}
              <span class="menu__value subagents__now">{isRunning(s) && s.last ? `${toolKind(s.last.name)} · ${s.last.summary}` : t(STATE[s.status])}</span>
            </span>
            <span class="subagents__time">{worked(s, now)}</span>
          </button>
        ))}
      </div>
    </Sheet>
  );
}

/** Шапка ленты субагента. */
export function SubagentHead({ chat, subagent, offline }: { chat: Chat; subagent?: Subagent; offline: boolean }) {
  const [asking, setAsking] = useState(false);
  const now = useNow(!!subagent && isRunning(subagent));
  const time = subagent && worked(subagent, now);
  return (
    <header class="chat-head">
      <IconButton icon="back" label={t('subagents.back')} onClick={() => backTo({ name: 'chat', id: chat.id })} />
      <div class="chat-head__titles subagent-head">
        <span class="chat-head__text">
          <span class="chat-head__title"><span class="subagent-head__title">{subagent?.title ?? t('subagents.one')}</span></span>
          <span class="chat-head__sub" aria-live="polite">
            <span class="chat-head__project">{[subagent && t(STATE[subagent.status]), time].filter(Boolean).join(' · ')}</span>
          </span>
        </span>
      </div>
      {subagent && isRunning(subagent) && (
        <IconButton icon="stop" label={t('subagents.stop')} size={24} disabled={offline} onClick={() => setAsking(true)} />
      )}
      {asking && subagent && <StopSheet chatId={chat.id} subagent={subagent} onClose={() => dismissSheet(() => setAsking(false))} />}
    </header>
  );
}

function StopSheet({ chatId, subagent, onClose }: { chatId: string; subagent: Subagent; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Пока спрашивали, он закончил сам.
  useEffect(() => {
    if (!isRunning(subagent)) onClose();
  }, [subagent.status]);
  async function stop() {
    setBusy(true);
    setError('');
    try {
      await api.stopSubagent(subagentFeed(chatId, subagent.id));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }
  return (
    <Sheet title={t('subagents.stopTitle')} onClose={onClose}>
      <p style={{ margin: 0 }}>{t('subagents.stopText', { title: subagent.title })}</p>
      {error && <p class="form-error" role="alert">{error}</p>}
      <div class="sheet__actions">
        <button type="button" class="btn" onClick={onClose}>{t('common.cancel')}</button>
        <button type="button" class="btn btn--danger" disabled={busy} onClick={() => void stop()}>{t('subagents.stop')}</button>
      </div>
    </Sheet>
  );
}

/** Поле сообщения субагенту. Передаёт его агент чата. */
export function SubagentComposer({ chat, subagent, offline, onSent }: { chat: Chat; subagent: Subagent; offline: boolean; onSent: () => void }) {
  const feed = subagentFeed(chat.id, subagent.id);
  const agent = useAgent(chat);
  const draft = useMessageDraft(feed);
  const { text, setText, sending, ref } = draft;
  const [error, setError] = useState('');
  useGrowingField(ref, text);
  const canSend = !!text.trim() && !sending && !offline;

  async function send() {
    if (!canSend) return;
    setError('');
    draft.begin();
    try {
      await api.tellSubagent(feed, text.trim());
      draft.finish(true);
      onSent();
    } catch (err) {
      draft.finish(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  if (chat.archived || subagent.locked) {
    return <div class="archived-bar"><span class="hint">{t(chat.archived ? 'chatScreen.archived' : 'subagents.locked')}</span></div>;
  }
  return (
    <div class="composer-box">
      <div class="composer">
        {error && <p class="composer__error" role="alert">{error}</p>}
        {text.trim() && <p class="composer__note">{t(offline ? 'chatScreen.draftSaved' : 'subagents.via', { agent: agent.name })}</p>}
        <div class="composer__row">
          <div class="composer__field subagent-field">
            <textarea ref={ref} class="composer__input" rows={1} placeholder={t('subagents.placeholder')} value={text}
              aria-label={t('subagents.messageFor', { title: subagent.title })}
              onInput={(e) => setText(e.currentTarget.value)} onKeyDown={(e) => onMessageKey(e, send)} />
          </div>
          <button type="button" class="composer__send" aria-label={t('chatScreen.send')} title={t('chatScreen.send')} disabled={!canSend}
            onPointerDown={(e) => { if (e.button === 0) e.preventDefault(); }} onClick={() => void send()}>
            {sending ? <span class="spinner" /> : <Icon name="plane" />}
          </button>
        </div>
      </div>
    </div>
  );
}
