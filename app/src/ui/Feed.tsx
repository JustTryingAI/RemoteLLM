import { MessageBody } from './MessageBody';
import { Fragment } from 'preact';
import { memo } from 'preact/compat';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { fileImageUrl, mediaUrl } from '../api';
import { buildFeed, placeReply, type Action, type FeedItem } from '../feed';
import { cost, duration, renderMarkdown, webLinks } from '../format';
import { loc, locale, t } from '../i18n';
import { HookRun } from './HookRun';
import { returnable, type Outgoing } from '../outbox';
import { actions, useAgent, useApp } from '../store';
import type { Peer, StoredEntry, Subagent } from '../types';
import { Icon, reserveBackEntry, toolIcon } from './common';
import { imagePaths, ImageStrip, ImageViewer } from './Images';
import { openFile, resolveFile } from '../files';
import { go, href } from '../router';

function userText(text: string) {
  const links = webLinks(text);
  if (!links.length) return text;
  const parts = [];
  let start = 0;
  for (const link of links) {
    parts.push(text.slice(start, link.index), <a key={link.index} href={link.url} target="_blank" rel="noopener noreferrer">{link.raw}</a>);
    start = link.lastIndex;
  }
  return [...parts, text.slice(start)];
}

const KIND: Record<string, string> = {
  Hook: t('feed.kindHook'),
  ImageView: t('feed.kindImageView'),
  ImageGeneration: t('feed.kindImageGeneration'),
  Bash: t('feed.kindCommand'),
  PowerShell: t('feed.kindCommand'),
  Read: t('feed.kindRead'),
  Edit: t('feed.kindEdit'),
  MultiEdit: t('feed.kindEdit'),
  Write: t('feed.kindEdit'),
  NotebookEdit: t('feed.kindEdit'),
  Grep: t('feed.kindSearch'),
  Glob: t('feed.kindSearch'),
  Task: t('feed.kindSubtask'),
  Agent: t('feed.kindSubtask'),
  Skill: t('feed.kindSkill'),
  WebFetch: t('feed.kindWeb'),
  WebSearch: t('feed.kindWeb'),
  AskUserQuestion: t('feed.kindQuestion'),
  SendMessage: t('feed.kindAgentMessage'),
  mcp__remotellm__list_chats: t('feed.kindChats'),
  mcp__remotellm__send_message: t('feed.kindLetter'),
};

export const toolKind = (name: string) => KIND[name] ?? name;

const dayDate = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' });

function dayLabel(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return t('feed.today');
  if (d.toDateString() === yesterday.toDateString()) return t('feed.yesterday');
  // Без точки сокращения: «12 дек», а не «12 дек.».
  return dayDate.format(d).replace(/\./g, '');
}

function itemAt(item: FeedItem): string {
  return item.type === 'actions' ? item.actions[0].use.at : item.entry.at;
}

const isWide = (text: string) => /```|\n\|.*\|/.test(text);

async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

const clock = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' });
const fullTime = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'medium' });

function MessageTools({ text, at, mine }: { text: string; at?: string; mine: boolean }) {
  const [feedback, setFeedback] = useState('');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const timestamp = at ? Date.parse(at) : NaN;
  const label = mine ? t('feed.copyMine') : t('feed.copyReply');
  const failed = feedback === t('feed.copyFailed');

  async function copyMessage() {
    const ok = await copy(text);
    window.clearTimeout(timer.current);
    setFeedback(ok ? t('feed.copied') : t('feed.copyFailed'));
    timer.current = window.setTimeout(() => setFeedback(''), ok ? 1500 : 3000);
  }

  return (
    <div class="message-tools">
      {Number.isFinite(timestamp) && (
        <time dateTime={at} title={fullTime.format(timestamp)}>{clock.format(timestamp)}</time>
      )}
      <button type="button" class="message-copy" onClick={copyMessage} title={feedback || label}
        aria-label={label} data-state={failed ? 'error' : feedback ? 'success' : undefined}>
        <Icon name={failed ? 'alert' : feedback ? 'check' : 'copy'} size={17} />
      </button>
      <span role="status" class={failed ? 'copy-error' : 'sr-only'}>{feedback}</span>
    </div>
  );
}

/** Сообщение ждало связи: рядом с ним время, когда его написали, а здесь — когда дошло. */
function lateLabel(sentAt: string, at: string): string {
  const time = clock.format(Date.parse(at));
  return dayLabel(sentAt) === dayLabel(at) ? t('feed.deliveredAt', { time }) : t('feed.writtenDelivered', { day: dayLabel(sentAt).toLowerCase(), time });
}

/** Своё сообщение, которое компьютер ещё не подтвердил. */
function OutgoingMessage({ message: m, onTakeBack }: { message: Outgoing; onTakeBack?: (message: Outgoing) => void }) {
  const online = useApp((s) => s.conn === 'online');
  return (
    <>
      {m.state === 'waiting' && <span class="feed__delivery">{m.error ? t('feed.waitingFor', { error: m.error }) : t(online ? 'feed.waitingTurn' : m.maybe ? 'feed.waitingMaybe' : 'feed.waiting')}</span>}
      {m.state === 'failed' && <span class="feed__delivery feed__delivery--failed" role="alert">{t('feed.notSent', { error: m.error ?? '' })}</span>}
      <ImageStrip items={m.images.map((i) => ({ url: `data:${i.mediaType};base64,${i.data}`, alt: t('attachments.defaultName') }))} align="end" />
      {m.text && (
        <div class="message-line message-line--me">
          <div class={`bubble bubble--me${m.state === 'sending' ? '' : ' bubble--waiting'}`}>{userText(m.text)}</div>
          <MessageTools mine text={m.text} at={new Date(m.at).toISOString()} />
        </div>
      )}
      {returnable(m) && (m.state === 'failed' || onTakeBack) && (
        <div class="feed__failed">
          {m.state === 'failed' && <button type="button" class="btn btn--small" onClick={() => actions.resend(m.id)}>{t('common.retry')}</button>}
          {onTakeBack && <button type="button" class="btn btn--small" onClick={() => onTakeBack(m)}>{t('feed.takeBack')}</button>}
        </div>
      )}
    </>
  );
}

/** Раскрыто ли письмо seq. Помнит об этом лента. */
type Folding = { seq: number; open: boolean; onToggle: (seq: number, open: boolean) => void };

/** С peer — письмо между агентами: его можно свернуть до подписи. */
const ClaudeBubble = memo(function ClaudeBubble({ text, cursor, peer, incoming = false, seq, open, onToggle }: { text: string; cursor?: boolean; peer?: Peer; incoming?: boolean } & Folding) {
  return (
    <div class={`bubble bubble--${peer ? 'peer' : 'claude'}${!open ? ' bubble--folded' : isWide(text) ? ' bubble--wide' : ''}`}>
      {peer && <PeerLabel peer={peer} incoming={incoming} seq={seq} open={open} onToggle={onToggle} />}
      {open && <MessageBody html={renderMarkdown(text)} />}
      {cursor && <span class="stream__cursor" aria-hidden="true" />}
    </div>
  );
});

/** Подпись сообщения между агентами: кому написал агент этого чата или кто написал ему. */
function PeerLabel({ peer, incoming, seq, open, onToggle }: { peer: Peer; incoming: boolean } & Folding) {
  // Чат могли переименовать: показываем нынешнее название.
  const known = useApp((s) => s.chats[peer.chatId]?.title);
  const title = known ?? peer.title;
  const route = { name: 'chat' as const, id: peer.chatId };
  const label = t(incoming ? 'feed.peerFrom' : 'feed.peerTo', {
    name: [peer.agent, title, peer.project && t('feed.peerProject', { project: peer.project })].filter(Boolean).join(' · '),
  });
  const name = <><Icon name="talk" size={16} /><span>{label}</span></>;
  return (
    <div class="peer">
      {/* Свёрнутое письмо нажатие раскрывает. Чат в архиве: открывать нечего. */}
      {!open || known === undefined ? <div class="peer__name">{name}</div> : (
        <a class="peer__name" href={href(route)} onClick={(e) => { e.preventDefault(); go(route); }}>{name}</a>
      )}
      <button
        type="button"
        class="peer__fold"
        aria-expanded={open}
        aria-label={`${open ? t('feed.collapse') : t('feed.expand')}: ${label}`}
        onClick={() => onToggle(seq, !open)}
      >
        <Icon name="down" size={18} />
      </button>
    </div>
  );
}

/** Сообщение, которое пришло от агента другого чата. */
function PeerMessage({ peer, text, at, ...folding }: { peer: Peer; text: string; at: string } & Folding) {
  return (
    <div class="message-line message-line--me">
      <ClaudeBubble text={text} peer={peer} incoming {...folding} />
      <MessageTools mine text={text} at={at} />
    </div>
  );
}

/** Ответ Claude и картинки, пути к которым он упомянул. С peer — сообщение агенту другого чата: ответ получает его уже на экране. */
function AssistantItem({ chatId, text, cursor, peer, ...folding }: { chatId: string; text: string; cursor?: boolean; peer?: Peer } & Folding) {
  const images = useMemo(() => cursor ? [] : imagePaths(text).map((p) => ({ url: fileImageUrl(chatId, p), alt: p })), [chatId, text, cursor]);
  return (
    <>
      <ClaudeBubble text={text} cursor={cursor} peer={peer} {...folding} />
      {folding.open && <ImageStrip items={images} hideMissing />}
    </>
  );
}

/** Заметки сервера о ходе, оборванном не тобой: перезапуск сервера, падение процесса Claude. Только в старых записях без перевода, у новых есть code. */
const INTERRUPTED_RE = /ход прерван|посреди хода/i;

/**
 * Текст, с которым «Продолжить» досылает Claude: сессия та же, он помнит, что успел сделать.
 * На языке интерфейса: английская фраза посреди русской переписки может переключить язык ответов.
 */
export const CONTINUE_TEXT = t('feed.continueMessage');

const mediaItems = (ids: string[] | undefined) => (ids ?? []).map((id) => ({ url: mediaUrl(id), alt: t('feed.picture') }));

const isQuestion = (a: Action) => !!a.permission?.questions?.length;

function actionState(a: Action): { cls: string; text: string; icon?: string } {
  if (a.hook) {
    switch (a.hook.status) {
      case 'running': return { cls: 'run', text: t('feed.running') };
      case 'failed': return { cls: 'error', text: t('common.error'), icon: 'alert' };
      case 'blocked': return { cls: 'deny', text: t('feed.blocked'), icon: 'x' };
      case 'stopped': return { cls: 'deny', text: t('feed.stopped'), icon: 'stop' };
      case 'completed': return { cls: 'ok', text: a.hook.durationMs == null ? t('common.done') : t('feed.ms', { n: a.hook.durationMs }), icon: 'check' };
    }
  }
  if (a.outcome === 'deny') return isQuestion(a) ? { cls: 'deny', text: t('feed.noAnswer'), icon: 'x' } : { cls: 'deny', text: t('feed.denied'), icon: 'x' };
  if (a.outcome === 'cancelled' && !a.result) return { cls: 'deny', text: t('feed.cancelled'), icon: 'x' };
  if (a.permission && !a.outcome) return { cls: 'wait', text: isQuestion(a) ? t('feed.awaitingAnswer') : t('feed.awaitingDecision'), icon: 'alert' };
  if (!a.result) return { cls: 'run', text: t('feed.running') };
  if (a.result.isError) return { cls: 'error', text: t('common.error'), icon: 'alert' };
  return { cls: 'ok', text: '', icon: 'check' };
}

/** Запуск субагента: нажатие открывает его ленту. */
type Launched = { status?: Subagent['status']; open: () => void };

function ActionItem({ action, launched, onOpen }: { action: Action; launched?: Launched; onOpen?: (open: boolean) => void }) {
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState(false);
  // Вызов вернулся сразу, а субагент ещё работает.
  const st = launched?.status === 'running' ? { cls: 'run', text: t('feed.running') } : actionState(action);
  const kind = KIND[action.use.name] ?? action.use.name;
  const summary = loc(action.use, 'summary', action.use.summary);
  const result = action.result;
  const preview = result ? loc(result, 'preview', result.preview) : '';
  const question = isQuestion(action);
  // У вопроса «ошибка» — это просто «не стал отвечать», строка под действием уже это говорит.
  const showOutput = open || (!question && (result?.isError ?? false));

  return (
    <div class={`action${open ? ' action--open' : ''}`}>
      <button
        type="button"
        class="action__row"
        aria-expanded={launched ? undefined : open}
        aria-label={`${kind}: ${summary}. ${st.text || t('common.done')}. ${launched ? t('subagents.openFeed') : open ? t('feed.collapse') : t('feed.showDetails')}`}
        onClick={() => {
          if (launched) return launched.open();
          setOpen(!open);
          onOpen?.(!open);
        }}
      >
        <span class="action__icon">
          <Icon name={toolIcon(action.use.name)} size={18} />
        </span>
        <span class="action__body">
          <span class="action__kind">{kind}</span>
          <span class="action__summary">{summary}</span>
        </span>
        <span class={`action__state action__state--${st.cls}`}>
          {st.cls === 'run' ? <span class="spinner" style={{ width: 14, height: 14 }} /> : st.icon && <Icon name={st.icon} size={16} />}
          {st.text}
          {launched && <Icon name="chevron" size={16} />}
        </span>
      </button>

      {result?.images?.length ? (
        <div class="action__images">
          <ImageStrip items={mediaItems(result.images)} />
        </div>
      ) : null}

      {open && action.hook && <HookRun hook={action.hook} firstAt={action.use.at} />}

      {action.permission && isQuestion(action) && action.outcome === 'allow' && action.answers ? (
        <dl class="action__answers">
          {Object.entries(action.answers).map(([q, a]) => (
            <div key={q}>
              <dt>{q}</dt>
              <dd>{a}</dd>
            </div>
          ))}
        </dl>
      ) : action.permission && (
        <p class={`action__perm action__perm--${action.outcome ?? 'wait'}`}>
          {isQuestion(action)
            ? action.outcome === 'deny'
              ? t('feed.youSkipped')
              : action.outcome === 'cancelled'
                ? t('feed.questionCancelled')
                : t('feed.awaitingYourAnswer')
            : action.outcome === 'allow'
              ? t('feed.allowedByYou')
              : action.outcome === 'deny'
                ? t('feed.deniedByYou')
                : action.outcome === 'cancelled'
                  ? t('feed.requestCancelled')
                  : t('feed.permissionRequested')}
        </p>
      )}

      {showOutput && result && (
        <div class={`output${full ? ' output--full' : ''}`}>
          <div class={`output__label${result.isError && !question ? ' output__label--error' : ''}`}>
            {question ? t('feed.agentGot') : result.isError ? t('feed.commandError') : t('feed.output')}
          </div>
          <pre>{preview || t('feed.empty')}</pre>
          <div class="output__tools">
            <button type="button" class="btn btn--ghost btn--small" onClick={() => setFull(!full)}>
              {full ? t('feed.collapse') : t('feed.showOutput')}
            </button>
            <button type="button" class="btn btn--ghost btn--small" onClick={() => copy(preview)}>
              {t('feed.copy')}
            </button>
          </div>
          {result.preview.length >= 1500 && <p class="perm__note">{t('feed.truncated')}</p>}
        </div>
      )}
    </div>
  );
}

function ActionGroup(props: { actions: Action[]; open: boolean; live: boolean; launched: (action: Action) => Launched | undefined; onToggle: () => void }) {
  const { actions, open, onToggle } = props;
  const hooks = !!actions[0].hook;
  const running = actions.some(a => a.hook ? a.hook.status === 'running' : !a.result && !a.outcome);
  const waiting = actions.some((a) => a.permission && !a.outcome);
  const asking = actions.some((a) => a.permission && !a.outcome && isQuestion(a));
  // «Живая» группа — последняя в ленте, пока Claude работает. Строку текущего действия
  // держим и в паузах между вызовами: иначе она пропадает и появляется на каждом
  // инструменте, и лента дёргается. Сворачиваем один раз — когда пошёл текст или ход кончился.
  const busy = running || waiting || (!hooks && props.live);
  const denied = actions.filter(a => a.outcome === 'deny' || a.hook?.status === 'blocked').length;
  const errors = actions.filter(a => a.hook?.status === 'failed' || (a.result?.isError && a.outcome !== 'deny')).length;
  const first = actions[0];
  const single = actions.length === 1;
  const base = hooks ? t('feed.hooks', { n: actions.length }) : single
    ? `${KIND[first.use.name] ?? first.use.name}`
    : t('feed.actions', { n: actions.length });
  const state = waiting
    ? asking ? t('feed.groupAwaitingAnswer') : t('feed.groupAwaitingDecision')
    : busy
      ? t('feed.groupRunning')
      : errors
        ? t('feed.errors', { n: errors })
        : denied
          ? single
            ? isQuestion(first) ? t('feed.groupNoAnswer') : t('feed.groupDenied')
            : t('feed.denials', { n: denied })
          : '';
  const label = state ? `${base} · ${state}` : base;
  const last = actions.find(a => a.hook?.status === 'running') ?? actions[actions.length - 1];
  // Единственное текущее действие видно и в свёрнутой группе, поэтому стрелка ничего бы не меняла.
  // Если человек раскрыл само действие, группа потом не свернётся у него на глазах.
  const fixed = single && busy;
  const shown = open ? actions : busy ? [last] : [];
  const headClass = `actions__head${errors ? ' actions__head--error' : ''}`;
  const head = (
    <>
      {busy ? (
        <span class="spinner" style={{ width: 16, height: 16 }} />
      ) : (
        <Icon name={hooks ? 'hook' : errors ? 'alert' : denied ? 'x' : single ? toolIcon(first.use.name) : 'gear'} size={18} />
      )}
      <span>{label}</span>
    </>
  );

  return (
    <div class={`actions${open ? ' actions--open' : ''}${single ? ' actions--single' : ''}`}>
      {fixed ? (
        <div class={`${headClass} actions__head--fixed`}>{head}</div>
      ) : (
        <button
          type="button"
          class={headClass}
          aria-expanded={open}
          aria-label={`${open ? t('feed.collapse') : t('feed.expand')}: ${label}`}
          onClick={onToggle}
        >
          {head}
          <Icon name="down" size={18} />
        </button>
      )}
      {shown.length > 0 && (
        <div class="actions__list">
          {shown.map((a) => (
            <ActionItem key={a.use.seq} action={a} launched={props.launched(a)} onOpen={fixed ? (on) => on !== open && onToggle() : undefined} />
          ))}
        </div>
      )}
    </div>
  );
}

function ContinueButton({ onContinue }: { onContinue: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <div class="continue">
      <button
        type="button"
        class="btn btn--small btn--primary"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setError('');
          onContinue().catch((err) => {
            setError(err instanceof Error ? err.message : String(err));
            setBusy(false);
          });
        }}
      >
        {busy ? t('feed.sending') : t('feed.continue')}
      </button>
      {error && (
        <span class="composer__error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

function ResultNote({ entry }: { entry: Extract<StoredEntry, { kind: 'result' }> }) {
  const parts = [
    entry.stopped ? t('feed.stoppedByYou') : entry.ok ? t('common.done') : t('feed.turnFailed'),
    duration(entry.durationMs),
    entry.numTurns > 0 && t('feed.steps', { n: entry.numTurns }),
    entry.costUsd !== undefined && cost(entry.costUsd),
  ].filter(Boolean);
  return (
    <div class={`pill-note${entry.ok ? '' : ' pill-note--error'}`}>
      <Icon name={entry.stopped ? 'stop' : entry.ok ? 'check' : 'alert'} size={14} />
      {parts.join(' · ')}
      {entry.errors?.length ? ` — ${entry.errors.map((e, i) => loc(entry, `errors.${i}`, e)).join('; ')}` : ''}
    </div>
  );
}

/** true, только если `on` держится дольше `ms`. Гасит мигание коротких состояний. */
function useSettled(on: boolean, ms: number): boolean {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (!on) {
      setSettled(false);
      return;
    }
    const t = setTimeout(() => setSettled(true), ms);
    return () => clearTimeout(t);
  }, [on, ms]);
  return on && settled;
}

// «Выбрать всё» берёт одно сообщение. Указатели Chrome ставит на края настоящего выделения, поэтому ограничиваем саму команду:
// в редактируемом элементе она выбирает только его. Выделение из скрипта не годится: Android убирает указатели и меню.
function limitSelectAllToMessage() {
  function onSelectStart(event: Event) {
    // На body событие приходит только от «Выбрать всё», до самого выделения.
    if (event.target !== document.body) return;
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed) return;
    const node = sel.getRangeAt(0).commonAncestorContainer;
    const parent = node instanceof Element ? node : node.parentElement;
    const message = parent?.closest<HTMLElement>('.chat-body .bubble--me, .chat-body .bubble--claude .prose, .chat-body .bubble--peer .prose');
    if (!message) return;
    event.preventDefault();
    message.contentEditable = 'true';
    document.execCommand('selectAll');
    message.removeAttribute('contenteditable');
  }
  document.addEventListener('selectstart', onSelectStart);
  return () => document.removeEventListener('selectstart', onSelectStart);
}

export function Feed(props: {
  chatId: string;
  entries: StoredEntry[];
  streaming?: { text: string; startedAfterSeq?: number };
  working: boolean;
  waiting: boolean;
  /** Ещё не дошли до компьютера: стоят под лентой. */
  outgoing?: Outgoing[];
  onTakeBack?: (message: Outgoing) => void;
  onRetry?: (text: string) => void;
  /** Дослать «продолжай» после оборванного хода. Нет — кнопку не показываем (чат в архиве). */
  onContinue?: () => Promise<unknown>;
}) {
  const agent = useAgent(useApp((s) => s.chats[props.chatId]));
  const project = useApp(s => s.chats[props.chatId]?.projectId);
  const subagents = useApp((s) => s.subagents[props.chatId]);
  const projects = useApp(s => s.projects);
  const [preview, setPreview] = useState<{ src: string; alt: string } | null>(null);

  function openInlineImage(event: MouseEvent) {
    if (!(event.target instanceof Element)) return;
    const anchor = event.target.closest('.prose a, .bubble--me a');
    const raw = anchor?.getAttribute('href') || event.target.closest('[data-project-file]')?.getAttribute('data-project-file');
    if (raw && project && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      const target = resolveFile(raw, { project, file: '' }, projects);
      if (target) {
        event.preventDefault();
        openFile(target);
        return;
      }
    }
    const image = event.target.closest('.inline-image')?.querySelector('img');
    if (!image?.naturalWidth) return;
    reserveBackEntry();
    setPreview({ src: image.currentSrc || image.src, alt: image.alt || t('format.image') });
  }

  const openSubagent = (id: string) => go({ name: 'chat', id: props.chatId, subagent: id });
  function launched({ use }: Action): Launched | undefined {
    const sub = subagents?.find((s) => s.toolUseId === use.toolUseId);
    return sub && { status: sub.status, open: () => openSubagent(sub.id) };
  }

  const [openGroups, setOpenGroups] = useState<Set<number>>(() => new Set());
  // Письма между агентами свёрнуты, пока человек их не раскроет. Место в ленте меняется, номер записи — нет.
  const [letters, setLetters] = useState<Map<number, boolean>>(() => new Map());
  const toggleLetter = useCallback((seq: number, open: boolean) => setLetters((prev) => new Map(prev).set(seq, open)), []);
  // Ответ, который стал письмом у человека на глазах, не сворачиваем: он его читает.
  const seen = useRef(new Set<number>());
  const folding = ({ seq, peer }: { seq: number; peer?: Peer }): Folding => {
    if (!peer) seen.current.add(seq);
    return { seq, open: !peer || (letters.get(seq) ?? seen.current.has(seq)), onToggle: toggleLetter };
  };
  useEffect(limitSelectAllToMessage, [props.chatId]);
  // Одна настройка для всех агентов. Пока она не загрузилась, показываем картинки, как по умолчанию на сервере.
  const shown = useApp(s => s.codexImagePreviews) !== false;
  // У Codex скрытые картинки убираем совсем, у остальных они остаются в карточке действия.
  const previews = shown || (agent.id === 'codex' ? false : undefined);
  // Ленту пересобираем, только когда изменились записи: фрагменты ответа приходят часто.
  const built = useMemo(() => buildFeed(props.entries, previews), [props.entries, previews]);
  const items: FeedItem[] = props.streaming ? built.slice() : built;
  const lastUser = useMemo(() => {
    for (let i = props.entries.length - 1; i >= 0; i--) {
      const e = props.entries[i];
      // Письмо другого агента повторить нельзя: оно ушло бы от имени человека.
      if (e.kind === 'user') return e.peer || e.to ? undefined : e;
    }
  }, [props.entries]);
  // Ключ ответа — его номер от первой записи, с которой чат открыли: ранние записи,
  // вставленные сверху, получают отрицательные номера и не сдвигают ключи показанных ответов.
  const pivot = useRef({ chat: '', seq: 0 });
  if (pivot.current.chat !== props.chatId) pivot.current = { chat: props.chatId, seq: props.entries[0]?.seq ?? 0 };
  const lastItem = items[items.length - 1];
  // Последняя группа действий, пока Claude работает и ещё не пишет текст, сама
  // показывает крутилку — отдельное «Claude пишет…» под ней не нужно.
  const liveGroup = props.working && !props.streaming && lastItem?.type === 'actions' &&
    (!lastItem.actions[0].hook || lastItem.actions.some(a => a.hook?.status === 'running'));
  // «Пишет…» — только если пауза затянулась: короткие паузы между вызовами
  // не должны вставлять и тут же убирать пузырь.
  const showTyping = useSettled(props.working && !props.waiting && !props.streaming && !liveGroup, 600);

  const toggle = (key: number) =>
    setOpenGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  // «Продолжить» — только под последней записью, когда ход оборван и Claude сейчас не работает.
  const tail = lastItem?.type === 'actions' && lastItem.actions[0].hook ? items[items.length - 2] : lastItem;
  const lastEntry = tail && tail.type !== 'actions' ? tail.entry : undefined;
  const canContinue =
    !!props.onContinue &&
    !props.working &&
    !!lastEntry &&
    ((lastEntry.kind === 'system' && (lastEntry.code === 'interrupted' || (!lastEntry.l10n && INTERRUPTED_RE.test(lastEntry.text)))) ||
      (lastEntry.kind === 'result' && !!lastEntry.stopped));

  const pending: FeedItem | undefined = props.streaming ? {
    type: 'assistant', entry: { kind: 'assistant', seq: -1, at: '', ...props.streaming },
  } : undefined;
  if (pending) placeReply(items, pending);
  let answer = 0;
  for (const item of items) if (item.type === 'assistant' && item !== pending && item.entry.seq < pivot.current.seq) answer--;
  let prevDay = '';
  return (
    <div class="feed" onClick={openInlineImage}>
      {items.map((item) => {
        const at = itemAt(item);
        const day = new Date(at).toDateString();
        // У лент, прочитанных из записей агента, времени нет.
        const datePill = at && item !== pending && day !== prevDay ? <div class="pill-note feed__day">{dayLabel(at)}</div> : null;
        if (item !== pending) prevDay = day;
        let body;
        switch (item.type) {
          case 'toolImages':
            body = item.entry.images?.map(id => (
              <div class="bubble bubble--claude tool-image" key={id}>
                <span class="tool-image__label">
                  <Icon name={item.generated ? 'image' : 'eye'} size={16} />
                  {item.generated ? t('feed.codexCreatedImage') : t('feed.viewedImage', { agent: agent.name })}
                </span>
                <ImageStrip items={[{ url: mediaUrl(id), alt: item.file ?? id }]} />
              </div>
            ));
            break;
          case 'user':
            body = !item.entry.peer && /^\/compact\b/.test(item.entry.text.trim()) ? (
              <div class="pill-note">
                <Icon name="layers" size={14} />
                {t('feed.compactRequested')}
              </div>
            ) : (
              <>
                {item.entry.relay && (
                  <span class={`feed__delivery${item.relayed === false ? ' feed__delivery--failed' : ''}`} role="status">
                    {t(item.relayed === undefined ? 'subagents.relaying' : item.relayed ? 'subagents.relayed' : 'subagents.notRelayed')}
                  </span>
                )}
                {item.entry.to && (
                  <button type="button" class="feed__delivery feed__to" onClick={() => openSubagent((item.entry as { to: { id: string } }).to.id)}>
                    {t('subagents.to', { title: item.entry.to.title })}<Icon name="chevron" size={14} />
                  </button>
                )}
                {(item.entry.delivery || item.entry.sentAt) && (
                  <span class="feed__delivery">
                    {[item.entry.sentAt && lateLabel(item.entry.sentAt, item.entry.at), item.entry.delivery && (item.entry.delivery === 'steer' ? t('feed.deliverySteer') : t('feed.deliveryQueue'))].filter(Boolean).join(' · ')}
                  </span>
                )}
                <ImageStrip items={mediaItems(item.entry.images)} align="end" />
                {item.entry.peer ? (
                  <PeerMessage peer={item.entry.peer} text={item.entry.text} at={item.entry.at} {...folding(item.entry)} />
                ) : item.entry.text && (
                  <div class="message-line message-line--me">
                    <div class="bubble bubble--me">{userText(item.entry.text)}</div>
                    <MessageTools mine text={item.entry.text} at={item.entry.sentAt ?? item.entry.at} />
                  </div>
                )}
              </>
            );
            break;
          case 'assistant':
            body = <AssistantItem chatId={props.chatId} text={loc(item.entry, 'text', item.entry.text)} cursor={item === pending} peer={item.entry.peer} {...folding(item.entry)} />;
            break;
          case 'actions':
            body = (
              <ActionGroup
                actions={item.actions}
                open={openGroups.has(item.key)}
                live={liveGroup && item === lastItem}
                launched={launched}
                onToggle={() => toggle(item.key)}
              />
            );
            break;
          case 'result':
            body = <ResultNote entry={item.entry} />;
            break;
          case 'note':
            body =
              item.entry.kind === 'error' ? (
                <div class="bubble bubble--claude bubble--error" role="alert">
                  <strong>{t('feed.taskFailed')}</strong>
                  <div>{loc(item.entry, 'text', item.entry.text)}</div>
                  {props.onRetry && lastUser && !props.working && (
                    <button type="button" class="btn btn--small" style={{ marginTop: 8 }} onClick={() => props.onRetry!(lastUser.text)}>
                      {t('feed.retryTask')}
                    </button>
                  )}
                </div>
              ) : (
                <div class="pill-note">
                  <Icon name="clock" size={14} />
                  {loc(item.entry, 'text', item.entry.text)}
                </div>
              );
            break;
        }
        return (
          <Fragment key={item.type === 'assistant' ? `${props.chatId}:a${answer++}` : item.type === 'actions' ? `g${item.key}` : item.entry.seq}>
            {datePill}
            {item.type === 'assistant' ? (
              <div class="message-line">
                {body}
                <MessageTools mine={false} text={loc(item.entry, 'text', item.entry.text)} at={item.entry.at} />
              </div>
            ) : body}
            {canContinue && item === lastItem && <ContinueButton onContinue={props.onContinue!} />}
          </Fragment>
        );
      })}

      {props.outgoing?.map((m) => <OutgoingMessage key={m.id} message={m} onTakeBack={props.onTakeBack} />)}
      {showTyping && (
        <div class="bubble bubble--claude" aria-live="off">
          <span class="typing">
            <span class="typing__dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            {t('feed.typing', { agent: agent.name })}
          </span>
        </div>
      )}
      {preview && <ImageViewer src={preview.src} alt={preview.alt} onClose={() => setPreview(null)} />}
    </div>
  );
}
