import { MessageBody } from './MessageBody';
import { Fragment } from 'preact';
import { memo } from 'preact/compat';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { fileImageUrl, mediaUrl } from '../api';
import { buildFeed, placeReply, type Action, type FeedItem } from '../feed';
import { cost, countLabel, duration, renderMarkdown, webLinks } from '../format';
import { HookRun } from './HookRun';
import { useAgent, useApp } from '../store';
import type { StoredEntry } from '../types';
import { Icon, reserveBackEntry, toolIcon } from './common';
import { imagePaths, ImageStrip, ImageViewer } from './Images';
import { openFile, resolveFile } from '../files';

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
  Hook: 'Хук',
  ImageView: 'Просмотр изображения',
  ImageGeneration: 'Генерация изображения',
  Bash: 'Команда',
  PowerShell: 'Команда',
  Read: 'Чтение',
  Edit: 'Правка',
  MultiEdit: 'Правка',
  Write: 'Правка',
  NotebookEdit: 'Правка',
  Grep: 'Поиск',
  Glob: 'Поиск',
  Task: 'Подзадача',
  Agent: 'Подзадача',
  Skill: 'Навык',
  WebFetch: 'Запрос в интернете',
  WebSearch: 'Запрос в интернете',
  AskUserQuestion: 'Вопрос',
};

const MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

function dayLabel(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return 'Сегодня';
  if (d.toDateString() === yesterday.toDateString()) return 'Вчера';
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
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

const clock = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' });
const fullTime = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'medium' });

function MessageTools({ text, at, mine }: { text: string; at?: string; mine: boolean }) {
  const [feedback, setFeedback] = useState('');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const timestamp = at ? Date.parse(at) : NaN;
  const label = mine ? 'Копировать моё сообщение' : 'Копировать ответ агента';
  const failed = feedback === 'Не удалось скопировать';

  async function copyMessage() {
    const ok = await copy(text);
    window.clearTimeout(timer.current);
    setFeedback(ok ? 'Скопировано' : 'Не удалось скопировать');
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

const ClaudeBubble = memo(function ClaudeBubble({ text, cursor }: { text: string; cursor?: boolean }) {
  return (
    <div class={`bubble bubble--claude${isWide(text) ? ' bubble--wide' : ''}`}>
      <MessageBody html={renderMarkdown(text)} />
      {cursor && <span class="stream__cursor" aria-hidden="true" />}
    </div>
  );
});

/** Ответ Claude и картинки, пути к которым он упомянул. */
function AssistantItem({ chatId, text, cursor }: { chatId: string; text: string; cursor?: boolean }) {
  const images = useMemo(() => cursor ? [] : imagePaths(text).map((p) => ({ url: fileImageUrl(chatId, p), alt: p })), [chatId, text, cursor]);
  return (
    <>
      <ClaudeBubble text={text} cursor={cursor} />
      <ImageStrip items={images} hideMissing />
    </>
  );
}

/** Заметки сервера о ходе, оборванном не тобой: перезапуск сервера, падение процесса Claude. */
const INTERRUPTED_RE = /ход прерван|посреди хода/i;

/** Текст, с которым «Продолжить» досылает Claude: сессия та же, он помнит, что успел сделать. */
export const CONTINUE_TEXT = 'Продолжай с того места, где остановился.';

const mediaItems = (ids: string[] | undefined) => (ids ?? []).map((id) => ({ url: mediaUrl(id), alt: 'Картинка' }));

const isQuestion = (a: Action) => !!a.permission?.questions?.length;

function actionState(a: Action): { cls: string; text: string; icon?: string } {
  if (a.hook) {
    switch (a.hook.status) {
      case 'running': return { cls: 'run', text: 'Выполняется' };
      case 'failed': return { cls: 'error', text: 'Ошибка', icon: 'alert' };
      case 'blocked': return { cls: 'deny', text: 'Блокировка', icon: 'x' };
      case 'stopped': return { cls: 'deny', text: 'Остановлен', icon: 'stop' };
      case 'completed': return { cls: 'ok', text: a.hook.durationMs == null ? 'Готово' : a.hook.durationMs + ' мс', icon: 'check' };
    }
  }
  if (a.outcome === 'deny') return isQuestion(a) ? { cls: 'deny', text: 'Без ответа', icon: 'x' } : { cls: 'deny', text: 'Запрещено', icon: 'x' };
  if (a.outcome === 'cancelled' && !a.result) return { cls: 'deny', text: 'Отменено', icon: 'x' };
  if (a.permission && !a.outcome) return { cls: 'wait', text: isQuestion(a) ? 'Ждёт ответа' : 'Ждёт решения', icon: 'alert' };
  if (!a.result) return { cls: 'run', text: 'Выполняется' };
  if (a.result.isError) return { cls: 'error', text: 'Ошибка', icon: 'alert' };
  return { cls: 'ok', text: '', icon: 'check' };
}

function ActionItem({ action }: { action: Action }) {
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState(false);
  const st = actionState(action);
  const kind = KIND[action.use.name] ?? action.use.name;
  const result = action.result;
  const question = isQuestion(action);
  // У вопроса «ошибка» — это просто «не стал отвечать», строка под действием уже это говорит.
  const showOutput = open || (!question && (result?.isError ?? false));

  return (
    <div class={`action${open ? ' action--open' : ''}`}>
      <button
        type="button"
        class="action__row"
        aria-expanded={open}
        aria-label={`${kind}: ${action.use.summary}. ${st.text || 'Готово'}. ${open ? 'Свернуть' : 'Показать подробности'}`}
        onClick={() => setOpen(!open)}
      >
        <span class="action__icon">
          <Icon name={toolIcon(action.use.name)} size={18} />
        </span>
        <span class="action__body">
          <span class="action__kind">{kind}</span>
          <span class="action__summary">{action.use.summary}</span>
        </span>
        <span class={`action__state action__state--${st.cls}`}>
          {st.cls === 'run' ? <span class="spinner" style={{ width: 14, height: 14 }} /> : st.icon && <Icon name={st.icon} size={16} />}
          {st.text}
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
              ? 'Ты не стал отвечать'
              : action.outcome === 'cancelled'
                ? 'Вопрос отменён'
                : 'Ждёт твоего ответа'
            : action.outcome === 'allow'
              ? 'Разрешено тобой'
              : action.outcome === 'deny'
                ? 'Запрещено тобой'
                : action.outcome === 'cancelled'
                  ? 'Запрос отменён'
                  : 'Запрошено разрешение'}
        </p>
      )}

      {showOutput && result && (
        <div class={`output${full ? ' output--full' : ''}`}>
          <div class={`output__label${result.isError && !question ? ' output__label--error' : ''}`}>
            {question ? 'Что получил агент' : result.isError ? 'Ошибка команды' : 'Вывод'}
          </div>
          <pre>{result.preview || '(пусто)'}</pre>
          <div class="output__tools">
            <button type="button" class="btn btn--ghost btn--small" onClick={() => setFull(!full)}>
              {full ? 'Свернуть' : 'Показать вывод'}
            </button>
            <button type="button" class="btn btn--ghost btn--small" onClick={() => copy(result.preview)}>
              Копировать
            </button>
          </div>
          {result.preview.length >= 1500 && <p class="perm__note">Показан фрагмент до 1500 символов. Полный вывод — на компьютере.</p>}
        </div>
      )}
    </div>
  );
}

function ActionGroup(props: { actions: Action[]; open: boolean; live: boolean; onToggle: () => void }) {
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
  const base = hooks ? countLabel(actions.length, 'хук', 'хука', 'хуков') : single
    ? `${KIND[first.use.name] ?? first.use.name}`
    : countLabel(actions.length, 'действие', 'действия', 'действий');
  const label =
    base +
    (waiting
      ? asking ? ' · ждёт ответа' : ' · ждёт решения'
      : busy
        ? ' · выполняется'
        : errors
          ? ` · ${countLabel(errors, 'ошибка', 'ошибки', 'ошибок')}`
          : denied
            ? single
              ? isQuestion(first) ? ' · без ответа' : ' · запрещено'
              : ` · ${countLabel(denied, 'запрет', 'запрета', 'запретов')}`
            : '');
  const last = actions.find(a => a.hook?.status === 'running') ?? actions[actions.length - 1];

  return (
    <div class={`actions${open ? ' actions--open' : ''}${single ? ' actions--single' : ''}`}>
      <button
        type="button"
        class={`actions__head${errors ? ' actions__head--error' : ''}`}
        aria-expanded={open}
        aria-label={`${open ? 'Свернуть' : 'Раскрыть'}: ${label}`}
        onClick={onToggle}
      >
        {busy ? (
          <span class="spinner" style={{ width: 16, height: 16 }} />
        ) : (
          <Icon name={hooks ? 'hook' : errors ? 'alert' : denied ? 'x' : single ? toolIcon(first.use.name) : 'gear'} size={18} />
        )}
        <span>{label}</span>
        <Icon name="down" size={18} />
      </button>
      {open ? (
        <div class="actions__list">
          {actions.map((a) => (
            <ActionItem action={a} />
          ))}
        </div>
      ) : (
        busy && (
          <div class="actions__list">
            <ActionItem key={last.use.toolUseId} action={last} />
          </div>
        )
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
        {busy ? 'Отправляю…' : 'Продолжить'}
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
    entry.stopped ? 'Остановлено тобой' : entry.ok ? 'Готово' : 'Ход завершён с ошибкой',
    duration(entry.durationMs),
    entry.numTurns > 0 && countLabel(entry.numTurns, 'шаг', 'шага', 'шагов'),
    entry.costUsd !== undefined && cost(entry.costUsd),
  ].filter(Boolean);
  return (
    <div class={`pill-note${entry.ok ? '' : ' pill-note--error'}`}>
      <Icon name={entry.stopped ? 'stop' : entry.ok ? 'check' : 'alert'} size={14} />
      {parts.join(' · ')}
      {entry.errors?.length ? ` — ${entry.errors.join('; ')}` : ''}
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

// В Chrome на Android системная панель привязана к нативному диапазону.
// Ограничиваем «Выбрать всё» до команды браузера, не пересоздавая выделение.
function limitSelectAllToMessage() {
  let message: Element | null = null;
  let screen: Element | null = null;
  function reset() {
    message?.removeAttribute('data-message-selection');
    screen?.removeAttribute('data-selecting-message');
    message = screen = null;
  }
  function onSelection() {
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount !== 1) return reset();
    const node = sel.getRangeAt(0).commonAncestorContainer;
    const parent = node instanceof Element ? node : node.parentElement;
    const target = parent?.closest('.chat-body .bubble--me, .chat-body .bubble--claude .prose');
    if (target === message) return;
    reset();
    if (!target) return;
    message = target;
    screen = message.closest('.screen');
    message.setAttribute('data-message-selection', '');
    screen?.setAttribute('data-selecting-message', '');
  }
  document.addEventListener('selectionchange', onSelection);
  document.addEventListener('pointerdown', reset, true);
  return () => {
    document.removeEventListener('selectionchange', onSelection);
    document.removeEventListener('pointerdown', reset, true);
    reset();
  };
}

export function Feed(props: {
  chatId: string;
  entries: StoredEntry[];
  streaming?: { text: string; startedAfterSeq?: number };
  working: boolean;
  waiting: boolean;
  onRetry?: (text: string) => void;
  /** Дослать «продолжай» после оборванного хода. Нет — кнопку не показываем (чат в архиве). */
  onContinue?: () => Promise<unknown>;
}) {
  const agent = useAgent(useApp((s) => s.chats[props.chatId]));
  const project = useApp(s => s.chats[props.chatId]?.projectId);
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
    setPreview({ src: image.currentSrc || image.src, alt: image.alt || 'Изображение' });
  }

  const [openGroups, setOpenGroups] = useState<Set<number>>(() => new Set());
  useEffect(limitSelectAllToMessage, [props.chatId]);
  const previews = useApp(s => s.codexImagePreviews);
  // Пока настройка не загрузилась, показываем картинки, как по умолчанию на сервере.
  const items: FeedItem[] = buildFeed(props.entries, agent.id === 'codex' ? previews !== false : undefined);
  const lastUser = [...props.entries].reverse().find((e) => e.kind === 'user') as Extract<StoredEntry, { kind: 'user' }> | undefined;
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
    ((lastEntry.kind === 'system' && INTERRUPTED_RE.test(lastEntry.text)) || (lastEntry.kind === 'result' && !!lastEntry.stopped));

  const pending: FeedItem | undefined = props.streaming ? {
    type: 'assistant', entry: { kind: 'assistant', seq: -1, at: '', ...props.streaming },
  } : undefined;
  if (pending) placeReply(items, pending);
  let answer = 0;
  let prevDay = '';
  return (
    <div class="feed" onClick={openInlineImage}>
      {items.map((item) => {
        const at = itemAt(item);
        const day = new Date(at).toDateString();
        const datePill = item !== pending && day !== prevDay ? <div class="pill-note">{dayLabel(at)}</div> : null;
        if (item !== pending) prevDay = day;
        let body;
        switch (item.type) {
          case 'toolImages':
            body = item.entry.images?.map(id => (
              <div class="bubble bubble--claude tool-image" key={id}>
                <span class="tool-image__label">
                  <Icon name={item.generated ? 'image' : 'eye'} size={16} />
                  {item.generated ? 'Codex создал изображение' : 'Codex · просмотр изображения'}
                </span>
                <ImageStrip items={[{ url: mediaUrl(id), alt: item.file ?? id }]} />
              </div>
            ));
            break;
          case 'user':
            body = /^\/compact\b/.test(item.entry.text.trim()) ? (
              <div class="pill-note">
                <Icon name="layers" size={14} />
                Ты попросил сжать контекст
              </div>
            ) : (
              <>
                {item.entry.delivery && (
                  <span class="feed__delivery">
                    {item.entry.delivery === 'steer' ? 'Уточнение к текущей задаче' : 'Отправлено в очередь'}
                  </span>
                )}
                <ImageStrip items={mediaItems(item.entry.images)} align="end" />
                {item.entry.text && (
                  <div class="message-line message-line--me">
                    <div class="bubble bubble--me">{userText(item.entry.text)}</div>
                    <MessageTools mine text={item.entry.text} at={item.entry.at} />
                  </div>
                )}
              </>
            );
            break;
          case 'assistant':
            body = <AssistantItem chatId={props.chatId} text={item.entry.text} cursor={item === pending} />;
            break;
          case 'actions':
            body = (
              <ActionGroup
                actions={item.actions}
                open={openGroups.has(item.key)}
                live={liveGroup && item === lastItem}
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
                  <strong>Не удалось завершить задачу</strong>
                  <div>{item.entry.text}</div>
                  {props.onRetry && lastUser && !props.working && (
                    <button type="button" class="btn btn--small" style={{ marginTop: 8 }} onClick={() => props.onRetry!(lastUser.text)}>
                      Повторить задачу
                    </button>
                  )}
                </div>
              ) : (
                <div class="pill-note">
                  <Icon name="clock" size={14} />
                  {item.entry.text}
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
                <MessageTools mine={false} text={item.entry.text} at={item.entry.at} />
              </div>
            ) : body}
            {canContinue && item === lastItem && <ContinueButton onContinue={props.onContinue!} />}
          </Fragment>
        );
      })}

      {showTyping && (
        <div class="bubble bubble--claude" aria-live="off">
          <span class="typing">
            <span class="typing__dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            {agent.name} пишет…
          </span>
        </div>
      )}
      {preview && <ImageViewer src={preview.src} alt={preview.alt} onClose={() => setPreview(null)} />}
    </div>
  );
}
