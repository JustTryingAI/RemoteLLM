import { SkillSheet } from './SkillSheet';
import { ChatTitle } from './ChatTitle';
import { ProjectHooks } from './ProjectHooks';
import { ContextDial } from './ContextDial';
import { CommandSettings } from './CommandSettings';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { onMessageKey } from '../messageKeys';
import { useGrowingField, useMessageDraft } from '../messageDraft';
import { useAttachments } from '../attachments';
import { pendingPermissions } from '../feed';
import { inBackground } from '../chatFilters';
import { cost } from '../format';
import { back } from '../router';
import { resolveFile } from '../files';
import type { Outgoing } from '../outbox';
import { actions, arrived, reconnect, subagentFeed, useAgent, useApp } from '../store';
import type { Chat, ModelInfo } from '../types';
import { AUTO_MODES, Avatar, Empty, Icon, IconButton, modeInfo, ModeSheet, navigateFromSheet, OfflineBanner, Sheet, StatusBadge, dismissSheet } from './common';
import { CONTINUE_TEXT, Feed } from './Feed';
import { AttachButton, AttachmentStrip } from './Images';
import { ContextSheet, ModelSheet, modelLabel } from './ModelContext';
import { PermissionCard } from './Permission';
import { SubagentComposer, SubagentHead, SubagentsBar, SubagentsSheet } from './Subagents';
import { t } from '../i18n';

// Допуск на округление при масштабировании страницы.
const NEAR_BOTTOM_PX = 2;

function ChatMenu({
  chat,
  onMode,
  onModel,
  onContext,
  onSubagents,
  onClose,
}: {
  chat: Chat;
  onMode: () => void;
  onModel: () => void;
  onContext: () => void;
  /** Нет — в чате ещё не было субагентов. */
  onSubagents?: () => void;
  onClose: () => void;
}) {
  const [view, setView] = useState<'menu' | 'rename' | 'about' | 'delivery' | 'hooks' | 'commands' | 'file'>('menu');
  const [path, setPath] = useState('');
  const projects = useApp(s => s.projects);
  const project = useApp(s => s.projects.find(p => p.id === chat.projectId)?.name ?? chat.projectId);
  const [models, setModels] = useState<ModelInfo[]>();
  useEffect(() => void actions.models(chat).then(setModels, () => undefined), []);
  const [title, setTitle] = useState(chat.title);
  const [error, setError] = useState('');
  const busy = chat.status === 'working' || chat.status === 'waiting';

  const [savingMode, setSavingMode] = useState(false);
  const online = useApp(s => s.conn === 'online');
  const mode = chat.messageMode ?? 'queue';

  const [picked, setPicked] = useState(mode);

  async function chooseMode() {
    if (picked === mode) return onClose();
    setSavingMode(true);
    setError('');
    try {
      await actions.setMessageMode(chat.id, picked);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('chatScreen.saveModeFailed'));
    } finally {
      setSavingMode(false);
    }
  }

  async function rename(e: Event) {
    e.preventDefault();
    if (!title.trim()) return setError(t('chatScreen.enterTitle'));
    try {
      await actions.rename(chat.id, title.trim());
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  if (view === 'file') return (
    <Sheet title={t('chatScreen.openFile')} onClose={onClose} onBack={() => setView('menu')}>
      <form onSubmit={e => {
        e.preventDefault();
        const file = resolveFile(path.trim(), { project: chat.projectId, file: '' }, projects);
        if (!file) return setError(t('chatScreen.checkPath'));
        navigateFromSheet({ name: 'chat', id: chat.id, file });
        onClose();
      }}>
        <label class="field">
          <span class="field__label">{t('chatScreen.pathLabel', { project })}</span>
          <input class="input" placeholder="researches/notes.md" autoFocus autoCapitalize="off" spellcheck={false}
            value={path} onInput={e => { setPath(e.currentTarget.value); setError(''); }} />
        </label>
        {error && <p class="form-error" role="alert">{error}</p>}
        <div class="sheet__actions"><button type="submit" class="btn btn--primary" disabled={!path.trim()}>{t('chatScreen.open')}</button></div>
      </form>
    </Sheet>
  );
  if (view === 'delivery')
    return (
      <Sheet title={t('chatScreen.delivery')} onClose={onClose}>
        <div class="choice-list" role="radiogroup" aria-label={t('chatScreen.delivery')}>
          {(['queue', 'steer'] as const).map(value => (
            <button type="button" key={value} role="radio" aria-checked={picked === value}
              class={picked === value ? 'choice choice--on' : 'choice'} onClick={() => setPicked(value)}>
              <span class="choice__radio" aria-hidden="true" />
              <span class="choice__body">
                <span class="choice__title">{value === 'queue' ? t('chatScreen.queue') : t('chatScreen.steer')}</span>
                <span class="choice__hint">{value === 'queue'
                  ? t('chatScreen.queueHint')
                  : t('chatScreen.steerHint')}</span>
              </span>
            </button>
          ))}
        </div>
        <p class="sheet__note">{t('chatScreen.deliveryNote')}</p>
        {error && <p class="form-error" role="alert">{error}</p>}
        <div class="sheet__actions">
          <button type="button" class="btn" onClick={onClose}>{t('common.cancel')}</button>
          <button type="button" class="btn btn--primary" disabled={!online || savingMode} onClick={chooseMode}>
            {savingMode ? t('chatScreen.applying') : t('chatScreen.apply')}
          </button>
        </div>
      </Sheet>
    );

  if (view === 'hooks') return <ProjectHooks id={chat.id} project={project} agent={chat.agent} onClose={onClose} />;
  if (view === 'commands') return <CommandSettings chat={chat} onClose={onClose} />;
  if (view === 'rename')
    return (
      <Sheet title={t('chatScreen.rename')} onClose={onClose}>
        <form class="sheet__body" onSubmit={rename}>
          <label class="field">
            <span class="field__label">{t('chatScreen.chatName')}</span>
            <input class="input" value={title} onInput={(e) => setTitle((e.target as HTMLInputElement).value)} />
          </label>
          {error && (
            <p class="form-error" role="alert">
              {error}
            </p>
          )}
          <div class="sheet__actions">
            <button type="button" class="btn" onClick={onClose}>
              {t('common.cancel')}
            </button>
            <button type="submit" class="btn btn--primary">
              {t('common.save')}
            </button>
          </div>
        </form>
      </Sheet>
    );

  if (view === 'about')
    return (
      <Sheet title={t('chatScreen.about')} onClose={onClose}>
        <p class="sheet__note">{t('chatScreen.aboutModel', { model: chat.model ?? t('chatScreen.modelUnknown') })}</p>
        {chat.context && (
          <p class="sheet__note">
            {t('chatScreen.aboutContext', {
              percent: chat.context.percentage,
              used: Math.round(chat.context.totalTokens / 1000),
              max: Math.round(chat.context.maxTokens / 1000),
            })}
          </p>
        )}
        <p class="sheet__note">{t('chatScreen.aboutCost', { cost: chat.costUsd === undefined ? t('chatScreen.costUnavailable') : cost(chat.costUsd) })}</p>
        <p class="sheet__note">{t('chatScreen.costNote')}</p>
        <p class="sheet__note">
          {t('chatScreen.aboutAuth', {
            auth: chat.auth ??
              (chat.apiKeySource === 'none' ? t('chatScreen.authSubscription')
                : chat.apiKeySource ? t('chatScreen.authApiKey', { source: chat.apiKeySource }) : t('chatScreen.authUnknown')),
          })}
        </p>
      </Sheet>
    );

  return (
    <Sheet title={t('chatScreen.menu')} onClose={onClose}>
      <div class="menu">
        <button type="button" class="menu__item" onClick={() => { setView('file'); setError(''); }}>
          <Icon name="file" /><span class="menu__text">{t('chatScreen.openFile')}</span><Icon name="chevron" />
        </button>
        {onSubagents && (
          <button type="button" class="menu__item" onClick={onSubagents}>
            <Icon name="agent" /><span class="menu__text">{t('subagents.title')}</span><Icon name="chevron" />
          </button>
        )}
        <button type="button" class="menu__item" onClick={onMode}>
          <Icon name="shield" />
          <span class="menu__text">
            {t('chatScreen.permissionMode')}
            <span class="menu__value">{chat.fullAuto ? AUTO_MODES[chat.fullAccess ? 'full' : 'project'].title : modeInfo(chat.permissionMode, chat.agent).title}</span>
          </span>
          <Icon name="chevron" />
        </button>
        <button type="button" class="menu__item" disabled={!chat.canSteer}
          onClick={() => { setPicked(mode); setError(''); setView('delivery'); }}>
          <Icon name="send" />
          <span class="menu__text">
            {t('chatScreen.delivery')}
            <span class="menu__value">{chat.canSteer && mode === 'steer' ? t('chatScreen.steer') : t('chatScreen.queue')}</span>
          </span>
          {chat.canSteer && <Icon name="chevron" />}
        </button>
        <button type="button" class="menu__item" onClick={() => setView('commands')}>
          <Icon name="terminal" />
          <span class="menu__text">{t('chatScreen.commandConfirm')}
            <span class="menu__value">{chat.confirmations?.double === false ? t('chatScreen.oneTap') : t('chatScreen.twoTaps')}</span>
          </span>
          <Icon name="chevron" />
        </button>
        {chat.agent?.hooks && (
          <button type="button" class="menu__item" onClick={() => setView('hooks')}>
            <Icon name="gear" />
            <span class="menu__text">{t('chatScreen.projectHooks')}<span class="menu__value">{project}</span></span>
            <Icon name="chevron" />
          </button>
        )}
        <button type="button" class="menu__item" onClick={onModel}>
          <Icon name="chip" />
          <span class="menu__text">
            {t('chatScreen.model')}
            <span class="menu__value">{modelLabel(chat, models)}</span>
          </span>
          <Icon name="chevron" />
        </button>
        {chat.agent?.canShowContext !== false && (
          <button type="button" class="menu__item" onClick={onContext}>
            <Icon name="layers" />
            <span class="menu__text">
              {t('chatScreen.context')}
              <span class="menu__value">{chat.context ? t('chatScreen.contextUsed', { percent: chat.context.percentage }) : t('chatScreen.noData')}</span>
            </span>
            <Icon name="chevron" />
          </button>
        )}
        <button type="button" class="menu__item" onClick={() => setView('rename')}>
          <Icon name="edit" /> {t('chatScreen.rename')}
        </button>
        <button
          type="button"
          class="menu__item"
          onClick={async () => {
            try {
              await actions.refreshChat(chat.id);
              onClose();
            } catch (err) {
              setError(t('chatScreen.refreshFailed', { error: err instanceof Error ? err.message : String(err) }));
            }
          }}
        >
          <Icon name="restore" />
          <span class="menu__text">
            {t('chatScreen.refresh')}
            <span class="menu__hint">{t('chatScreen.refreshHint')}</span>
          </span>
        </button>
        {error && view === 'menu' && (
          <p class="form-error" role="alert">
            {error}
          </p>
        )}
        <button type="button" class="menu__item" onClick={() => setView('about')}>
          <Icon name="clock" /> {t('chatScreen.about')}
        </button>
        <div class="menu__sep" />
        {chat.archived ? (
          <button type="button" class="menu__item" onClick={() => (actions.setArchived(chat.id, false), onClose())}>
            <Icon name="restore" /> {t('chatScreen.unarchive')}
          </button>
        ) : (
          <button
            type="button"
            class="menu__item"
            disabled={busy}
            onClick={async () => {
              await actions.setArchived(chat.id, true);
              navigateFromSheet({ name: 'list' });
            }}
          >
            <Icon name="archive" />
            <span class="menu__text">
              {t('chatScreen.archive')}
              {busy && <span class="menu__hint">{t('chatScreen.archiveBusy')}</span>}
            </span>
          </button>
        )}
      </div>
    </Sheet>
  );
}

function Composer({ chat, offline, returned, onReturned, onSent }: { chat: Chat; offline: boolean; returned?: Outgoing; onReturned: () => void; onSent?: () => void }) {
  const agent = useAgent(chat);
  const draft = useMessageDraft(chat.id);
  const { text, setText, sending, ref } = draft;
  const [skillsOpen, setSkillsOpen] = useState(false);
  const skillPrefix = useRef('');
  const [stopping, setStopping] = useState(false);
  const working = chat.status === 'working' || chat.status === 'waiting';
  const files = useAttachments(chat.id);
  const hasDraft = !!text.trim() || files.items.length > 0;
  const preferSteer = chat.canSteer && chat.messageMode === 'steer';
  const steering = working && preferSteer;
  // Без связи сообщение подождёт её в ленте.
  const canSend = hasDraft && !sending && !files.busy && (offline || !steering || !!chat.steerTarget);

  // Одна кнопка справа: пока агент работает и поле пустое — это «Стоп»,
  // как только что-то набрано — «Отправить».
  const showStop = working && !sending && !hasDraft && !files.busy;
  const sendLabel = steering ? t('chatScreen.steer') : working ? t('chatScreen.queue') : t('chatScreen.send');

  useEffect(() => {
    if (!working) setStopping(false);
  }, [working]);

  // Недоставленное вернули в поле: набранное за это время остаётся перед ним.
  useEffect(() => {
    if (!returned) return;
    onReturned();
    // Не поместились картинки или сообщение уже отправляют — оно остаётся в ленте.
    if (!actions.takeBack(returned.id, (m) => files.restore(m.images))) return;
    setText([text.trimEnd(), returned.text].filter(Boolean).join('\n'));
  }, [returned]);

  useGrowingField(ref, text);

  async function send() {
    const value = text.trim();
    if (!canSend) return;
    draft.begin();
    await actions.send(chat.id, value, files.uploads);
    draft.finish(true);
    files.clear();
    onSent?.();
  }

  // Команда встаёт в начало поля: навыку обычно нужна задача, её дописывают
  // и отправляют как обычное сообщение. Черновик остаётся после команды,
  // а команда, вставленная раньше, заменяется новой.
  function insertSkill(command: string) {
    setSkillsOpen(false);
    const prev = skillPrefix.current;
    const rest = prev && text.startsWith(prev) ? text.slice(prev.length) : text;
    const value = `${command} ${rest.trimStart()}`;
    skillPrefix.current = command + ' ';
    setText(value);
    const el = ref.current;
    // Фокус — прямо в обработчике нажатия, иначе телефон не покажет клавиатуру.
    el?.focus({ preventScroll: true });
    requestAnimationFrame(() => el?.setSelectionRange(value.length, value.length));
  }

  async function stop() {
    setStopping(true);
    try {
      await actions.interrupt(chat.id);
    } catch {
      setStopping(false);
    }
  }

  return (
    <div class="composer">
      {files.error && (
        <p class="composer__error" role="alert">
          {files.error}
        </p>
      )}
      <AttachmentStrip items={files.items} busy={files.busy} onRemove={files.remove} />
      {offline && text && <p class="composer__note">{t('chatScreen.draftSaved')}</p>}
      {steering && !chat.steerTarget && hasDraft && (
        <p class="composer__note">{t('chatScreen.steerUnavailable')}</p>
      )}
      <div class="composer__row">
        <div class="composer__field">
          <AttachButton onFiles={(f) => void files.add(f)} disabled={sending} count={files.items.length} />
          <button type="button" class="composer__skills" aria-haspopup="dialog" disabled={offline || sending}
            aria-label={t('skills.title')} title={t('skills.title')} onClick={() => setSkillsOpen(true)}>
            <Icon name="brain" />
          </button>
          <textarea
            ref={ref}
            class="composer__input"
            rows={1}
            placeholder={steering ? t('chatScreen.placeholderSteer') : working ? t('chatScreen.placeholderQueue') : t('chatScreen.placeholderNext')}
            value={text}
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
            onPaste={(e) => {
              const pasted = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
              if (pasted.length) {
                e.preventDefault();
                if (!sending) void files.add(pasted);
              }
            }}
            onKeyDown={e => onMessageKey(e, send)}
            aria-label={t('chatScreen.messageFor', { agent: agent.name })}
          />
        </div>
        {/* Один и тот же элемент в обоих состояниях — цвет меняется плавно. */}
        <button
          type="button"
          class={showStop ? 'composer__send composer__send--stop' : 'composer__send'}
          aria-label={showStop ? (stopping ? t('chatScreen.stopping') : t('chatScreen.stop')) : sendLabel}
          title={showStop ? t('chatScreen.stop') : sendLabel}
          disabled={showStop ? stopping || offline : !canSend}
          onPointerDown={e => { if (!showStop && e.button === 0) e.preventDefault(); }}
          onClick={showStop ? stop : send}
        >
          {showStop ? (
            stopping ? (
              <span class="spinner" style={{ width: 18, height: 18 }} />
            ) : (
              <Icon name="stop" size={26} />
            )
          ) : sending ? (
            <span class="spinner" />
          ) : (
            <Icon name="plane" />
          )}
        </button>
      </div>
      {skillsOpen && <SkillSheet chatId={chat.id} engine={agent.id}
        onPick={insertSkill} onClose={() => dismissSheet(() => setSkillsOpen(false))} />}
    </div>
  );
}

// Запоминаем верхнюю видимую запись. В длинном чате ищем её по высоте за O(log n).
function readingPosition(scroller: HTMLElement) {
  const items = scroller.querySelector('.feed')?.children;
  if (!items?.length) return null;
  const top = scroller.getBoundingClientRect().top;
  let lo = 0, hi = items.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (items[mid].getBoundingClientRect().bottom <= top) lo = mid + 1;
    else hi = mid;
  }
  const item = items[lo];
  return { item, offset: item.getBoundingClientRect().top - top };
}

/** С subagentId — лента субагента этого чата: она открывается поверх него, а прокрутка и загрузка у них общие. */
export function ChatScreen({ id, subagentId, covered = false, listHidden = false, toggleList }: {
  id: string;
  subagentId?: string;
  /** Поверх чата открыта лента субагента. */
  covered?: boolean;
  listHidden?: boolean;
  toggleList?: () => void;
}) {
  const feedId = subagentId ? subagentFeed(id, subagentId) : id;
  const chat = useApp((s) => s.chats[id]);
  const subagents = useApp((s) => s.subagents[id]);
  const subagent = subagentId ? subagents?.find((s) => s.id === subagentId) : undefined;
  const entries = useApp((s) => s.entries[feedId]);
  const chatEntries = useApp((s) => s.entries[id]);
  const older = useApp((s) => s.older[feedId]);
  const streaming = useApp((s) => s.streaming[feedId]);
  const activity = useApp((s) => s.activity[id] ?? null);
  const conn = useApp((s) => s.conn);
  const projectName = useApp((s) => s.projects.find((p) => p.id === chat?.projectId)?.name ?? chat?.projectId ?? '');
  const [loadError, setLoadError] = useState('');
  const outbox = useApp((s) => s.outbox);
  const outgoing = outbox.filter((m) => m.chatId === feedId && !arrived(id, m.id));
  // Историю ещё не загрузили, а сообщение уже ждёт: показываем хотя бы его.
  const history = entries ?? (outgoing.length ? [] : undefined);
  const [returned, setReturned] = useState<Outgoing>();
  // dial — карточка у кольца контекста; context — пункт меню «Контекст»
  // (у Codex открывает ту же карточку, у Claude — экран с категориями и сжатием).
  const [sheet, setSheet] = useState<'none' | 'menu' | 'mode' | 'model' | 'context' | 'dial' | 'title' | 'subagents'>('none');
  const [newCount, setNewCount] = useState(0);
  const agent = useAgent(chat);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [paused, setPaused] = useState(false);
  const touchY = useRef<number | null>(null);
  const autoScrolling = useRef(false);
  const lastHeight = useRef(0);
  const lastWidth = useRef(0);
  const lastTop = useRef(0);
  const anchor = useRef<ReturnType<typeof readingPosition>>(null);
  // Что ты читал перед вставкой ранних записей сверху.
  const restore = useRef<{ item: Element | null; offset: number; fromBottom: number } | null>(null);
  // Последний seq, который ты видел внизу: новые записи считаем по seq, ведь лента растёт и сверху.
  const seen = useRef(0);
  const offline = conn !== 'online';
  // Непрочитанное есть только у самого чата, и под лентой субагента его не видно.
  const reads = !subagentId && !covered;

  useEffect(() => {
    setLoadError('');
    actions.openChat(feedId).catch((err) => setLoadError(err.message));
  }, [feedId, conn === 'online']);

  const lastSeq = entries?.length ? entries[entries.length - 1].seq : 0;
  const firstSeq = entries?.length ? entries[0].seq : 0;

  // Автоскролл, только если ты внизу; иначе — кнопка «Новые записи».
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (stick.current) {
      el.scrollTop = el.scrollHeight;
      seen.current = lastSeq;
      setNewCount(0);
    } else if (lastSeq > seen.current) {
      setNewCount(lastSeq - seen.current);
    }
  }, [lastSeq, streaming, chat?.pendingPermissions.length]);

  useEffect(() => {
    setPaused(false);
    stick.current = true;
    seen.current = 0;
    // Ушёл из чата — в памяти остаётся только последняя порция ленты.
    return () => actions.closeChat(feedId);
  }, [feedId]);

  // Ранние записи вставили сверху: возвращаем на экран то, что ты читал.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const saved = restore.current;
    restore.current = null;
    if (!el || !saved) return;
    if (stick.current) el.scrollTop = el.scrollHeight;
    else if (saved.item && el.contains(saved.item)) {
      el.scrollTop += saved.item.getBoundingClientRect().top - el.getBoundingClientRect().top - saved.offset;
    } else el.scrollTop = el.scrollHeight - saved.fromBottom;
  }, [firstSeq]);

  // Вызывается прямо перед вставкой ранних записей. Дату над первой записью при вставке
  // могут убрать, поэтому держимся за следующий под ней элемент.
  function keepPosition() {
    const el = scrollRef.current;
    if (!el) return;
    let item = stick.current ? null : readingPosition(el)?.item ?? null;
    while (item?.classList.contains('feed__day')) item = item.nextElementSibling;
    const offset = item ? item.getBoundingClientRect().top - el.getBoundingClientRect().top : 0;
    restore.current = { item, offset, fromBottom: el.scrollHeight - el.scrollTop };
  }

  // До верха меньше экрана (или лента короче экрана) — заранее грузим, что было раньше.
  function loadOlderNearTop() {
    const el = scrollRef.current;
    if (el && older === 'more' && !offline && el.scrollTop < el.clientHeight) void actions.loadOlder(feedId, keepPosition);
  }
  useEffect(loadOlderNearTop, [id, firstSeq, older, offline]);

  // Непрочитанное снимаем, когда конец ленты действительно виден.
  useEffect(() => {
    if (reads && chat?.unread && stick.current && document.visibilityState === 'visible' && entries) void actions.markRead(id);
  }, [chat?.unread, lastSeq, newCount, reads]);

  // Лента меняет высоту без новой записи: догрузились картинки, появилось «пишет…»,
  // открылась/закрылась клавиатура, выросло поле ввода. Если ты внизу — остаёмся внизу.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    lastHeight.current = el.clientHeight;
    lastWidth.current = el.clientWidth;
    const ro = new ResizeObserver(() => {
      // Окно ленты сжалось/выросло (клавиатура, поле ввода): если ты не внизу,
      // держим на месте нижний край того, что читаешь, — как в мессенджерах.
      const shrunk = lastHeight.current - el.clientHeight;
      lastHeight.current = el.clientHeight;
      const reflow = lastWidth.current !== el.clientWidth;
      lastWidth.current = el.clientWidth;
      const saved = anchor.current;
      if (stick.current) pinBottom();
      else if (reflow && saved && el.contains(saved.item)) {
        const rect = saved.item.getBoundingClientRect();
        // При переносе строк запись может стать короче. Оставляем видимой хотя бы одну строку.
        const offset = Math.max(saved.offset, Math.min(0, 22 - rect.height));
        el.scrollTop += rect.top - el.getBoundingClientRect().top - offset;
      } else if (shrunk) el.scrollTop += shrunk;
    });
    ro.observe(el);
    for (const child of el.children) ro.observe(child);
    return () => ro.disconnect();
  }, [id, !!chat, !!entries, entries?.length === 0]);

  // Колесо и касание приходят раньше scroll. Следующий фрагмент ответа уже
  // может перерисовать ленту, поэтому снимаем привязку сразу.
  function pauseFollow() {
    const el = scrollRef.current;
    if (!el || !stick.current) return;
    if (autoScrolling.current) el.scrollTo({ top: el.scrollTop, behavior: 'instant' });
    autoScrolling.current = false;
    stick.current = false;
    setPaused(true);
    anchor.current = readingPosition(el);
  }

  function onScroll() {
    const el = scrollRef.current;
    if (!el) return; // событие догнало уже закрытый чат
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    const movedUp = el.scrollTop < lastTop.current - 1;
    lastTop.current = el.scrollTop;
    // Экран сжался (открылась клавиатура) — эту прокрутку сделал браузер, а не ты:
    // решение «прилипать ли к низу» не меняем, ResizeObserver докрутит.
    if (el.clientHeight !== lastHeight.current || (lastWidth.current && el.clientWidth !== lastWidth.current)) {
      if (stick.current) el.scrollTop = el.scrollHeight;
      return;
    }
    // Пока сами плавно едем вниз, промежуточные позиции не считаем «пролистал вверх».
    if (autoScrolling.current) {
      if (!near) return;
      autoScrolling.current = false;
    }
    // Лента выросла раньше, чем мы докрутили её вниз (своё сообщение, фрагмент ответа):
    // до низа далеко, но ты ленту вверх не двигал — остаёмся внизу.
    if (stick.current && !near && !movedUp) {
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
      return;
    }
    if (stick.current !== near) setPaused(!near);
    stick.current = near;
    anchor.current = near ? null : readingPosition(el);
    loadOlderNearTop();
    if (near) {
      seen.current = lastSeq;
      setNewCount(0);
      if (reads && chat?.unread) void actions.markRead(id);
    }
  }

  // Докрутить вниз, если ты и так внизу (лента выросла без новой записи).
  function pinBottom() {
    const el = scrollRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }

  /** Вниз и прилипнуть. smooth=false — сразу (после своего сообщения). */
  function toBottom(smooth = true) {
    const el = scrollRef.current;
    if (!el) return;
    setPaused(false);
    stick.current = true;
    seen.current = lastSeq;
    setNewCount(0);
    const animate = smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    autoScrolling.current = animate;
    // Своё сообщение придёт с компьютера чуть позже — его докрутит ResizeObserver.
    if (animate) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    else el.scrollTop = el.scrollHeight;
  }

  const navigation = (
    <>
      <span class="phone-back"><IconButton icon="back" label={t('common.back')} onClick={back} /></span>
      <button type="button" class="icon-btn list-toggle" aria-expanded={!listHidden} aria-controls="chat-list"
        aria-label={listHidden ? t('chatScreen.showChats') : t('chatScreen.hideChats')} onClick={toggleList}>
        <Icon name="list" />
      </button>
    </>
  );

  if (!chat) {
    return (
      <main class="screen">
        <header class="chat-head">
          {navigation}
        </header>
        <Empty title={conn === 'online' ? t('chatScreen.notFound') : t('chatScreen.loadingChat')} />
      </main>
    );
  }

  // Карточку субагента видно и в чате: иначе запрос остался бы незамеченным.
  const perms = pendingPermissions(chatEntries, chat.pendingPermissions).filter((p) => !subagentId || p.subagent?.id === subagentId);
  const nextMode = chat.nextSettings?.mode ?? chat;
  const next = chat.nextSettings;
  const working = subagentId ? subagent?.status === 'running' : chat.status === 'working' || chat.status === 'waiting';

  return (
    <main class={subagentId ? 'screen screen--subagent' : 'screen'} inert={covered}>
      {subagentId ? <SubagentHead chat={chat} subagent={subagent} offline={offline} /> : <header class="chat-head">
        {navigation}
        <button type="button" class="chat-head__titles" onClick={() => setSheet('title')} aria-label={chat.title}>
          <Avatar name={projectName} small />
          <span class="chat-head__text">
            <span class="chat-head__title">
              {chat.fullAuto && <span class="status--waiting">{AUTO_MODES[chat.fullAccess ? 'full' : 'project'].title} · </span>}
              <ChatTitle title={chat.title} />
            </span>
            <span class="chat-head__sub" aria-live="polite">
              <span class="chat-head__project">{projectName}</span>
              <span aria-hidden="true">·</span>
              {activity === 'compacting' ? <span>{t('chatScreen.compacting')}</span> : <StatusBadge status={chat.status} background={inBackground(chat)} />}
            </span>
          </span>
        </button>
        <ContextDial key={chat.id} chat={chat} offline={offline}
          open={sheet === 'dial' || (sheet === 'context' && agent.id === 'codex')}
          onOpen={() => setSheet('dial')} onClose={() => setSheet('none')} />
        <IconButton icon="more" label={t('chatScreen.menu')} size={24} onClick={() => setSheet('menu')} />
      </header>}
      <OfflineBanner conn={conn} onRetry={reconnect} />

      <div class="chat-body">
        <div
          class="scroll"
          ref={scrollRef}
          onClickCapture={event => {
            const target = event.target as Element;
            if (target.closest('.block-toggle[aria-expanded="false"]')) pauseFollow();
            if (target.closest('.peer__fold[aria-expanded="false"]')) {
              pauseFollow();
              // Письмо может уместиться на экране целиком: тогда паузу снимаем.
              requestAnimationFrame(onScroll);
            }
          }}
          onScroll={onScroll}
          onTouchStart={e => {
            touchY.current = e.touches.length === 1 && !(e.target as Element).closest('.viewer')
              ? e.touches[0].clientY : null;
          }}
          onTouchMove={e => {
            if (e.touches.length !== 1) touchY.current = null;
            if (touchY.current !== null && e.touches[0].clientY - touchY.current > 6 &&
                e.currentTarget.scrollTop > 0) pauseFollow();
          }}
          onWheel={e => {
            if (e.ctrlKey || (e.target as Element).closest('.viewer')) return;
            if (e.deltaY < -Math.abs(e.deltaX) && e.currentTarget.scrollTop > 0) pauseFollow();
          }}
        >
          {older && entries && !loadError && (
            <div class="feed__older" role="status">
              {older === 'error' ? (
                <>
                  <span>{t('chatScreen.olderFailed')}</span>
                  <button type="button" class="btn btn--small" onClick={() => void actions.loadOlder(feedId, keepPosition)}>
                    {t('common.retry')}
                  </button>
                </>
              ) : (
                <span class="spinner" style={{ width: 18, height: 18 }} aria-label={t('chatScreen.loadingOlder')} />
              )}
            </div>
          )}
          {loadError && !history ? (
            <Empty title={t('chatScreen.loadFailed')} text={loadError}>
              <button class="btn" onClick={() => actions.openChat(feedId).then(() => setLoadError(''), (e) => setLoadError(e.message))}>
                {t('common.retry')}
              </button>
            </Empty>
          ) : !history ? (
            <Empty title={t('chatScreen.loadingHistory')} />
          ) : history.length === 0 && !outgoing.length && !streaming && !working ? (
            <div class="feed__empty">
              {subagentId ? <Empty title={t('subagents.empty')} />
                : <Empty title={t('chatScreen.firstTask')} text={t('chatScreen.firstTaskHint', { agent: agent.name })} />}
            </div>
          ) : (
            <Feed
              chatId={chat.id}
              entries={history}
              streaming={streaming}
              working={working}
              waiting={perms.length > 0}
              outgoing={outgoing}
              onTakeBack={chat.archived ? undefined : setReturned}
              onRetry={chat.archived || subagentId ? undefined : (text) => actions.send(chat.id, text).then(() => toBottom(false))}
              onContinue={chat.archived || offline || subagentId ? undefined : () => actions.send(chat.id, CONTINUE_TEXT).then(() => toBottom(false))}
            />
          )}
        </div>
        {(paused || newCount > 0) && (
          <button type="button" class="jump" onClick={() => toBottom()}>
            {newCount > 0 ? t('chatScreen.newEntries', { count: newCount }) : t('chatScreen.toLatest')}
          </button>
        )}
      </div>

      <div class="dock">
        {perms[0] && !chat.archived && (
          <PermissionCard
            key={perms[0].requestId}
            perm={perms[0]}
            agent={agent}
            onCheck={() => actions.checkPermission(chat.id, perms[0].requestId)}
            confirmations={chat.confirmations}
            index={0}
            total={perms.length}
            offline={offline}
            onDecide={(decision, always, message, answers) =>
              actions.answer(chat.id, perms[0].requestId, decision, always, message, answers).then(() => undefined)
            }
          />
        )}
        {!subagentId && <SubagentsBar list={subagents} onOpen={() => setSheet('subagents')} />}
        {subagentId ? subagent && <SubagentComposer key={feedId} chat={chat} subagent={subagent} offline={offline} onSent={() => toBottom(false)} /> : chat.archived ? (
          <div class="archived-bar">
            <span class="hint">{t('chatScreen.archived')}</span>
            <button type="button" class="btn btn--small" onClick={() => actions.setArchived(chat.id, false)}>
              {t('chatScreen.unarchive')}
            </button>
          </div>
        ) : (
          <div class="composer-box">
            <Composer key={chat.id} chat={chat} offline={offline} returned={returned} onReturned={() => setReturned(undefined)} onSent={() => toBottom(false)} />
            <div class="chat-tools">
              <button type="button" aria-haspopup="dialog" title={t('chatScreen.pickModel')} onClick={() => setSheet('model')}>
                <span>{modelLabel(chat)}</span><Icon name="down" size={15} />
              </button>
              <button type="button" aria-haspopup="dialog" title={t('chatScreen.pickMode')} onClick={() => setSheet('mode')}>
                <span>{chat.fullAuto ? AUTO_MODES[chat.fullAccess ? 'full' : 'project'].title : modeInfo(chat.permissionMode, chat.agent).title}</span>
                <Icon name="down" size={15} />
              </button>
            </div>
          </div>
        )}
      </div>

      {sheet === 'menu' && (
        <ChatMenu
          chat={chat}
          onMode={() => setSheet('mode')}
          onModel={() => setSheet('model')}
          onContext={() => setSheet('context')}
          onSubagents={subagents?.length ? () => setSheet('subagents') : undefined}
          onClose={() => dismissSheet(() => setSheet('none'))}
        />
      )}
      {sheet === 'subagents' && <SubagentsSheet chatId={chat.id} list={subagents} onClose={() => dismissSheet(() => setSheet('none'))} />}
      {sheet === 'model' && (
        <ModelSheet
          chat={chat}
          value={next?.model !== undefined ? next.model ?? '' : chat.modelChoice ?? ''}
          fast={next?.fast ?? chat.fast}
          effort={next?.effort !== undefined ? next.effort ?? '' : chat.effort ?? ''}
          offline={offline}
          note={working && agent.settingsBetweenTurns ? t('chatScreen.nextTurnNote') : undefined}
          onApply={async (m, e, fast) => {
            await actions.setModel(chat.id, m, e, fast);
          }}
          onClose={() => dismissSheet(() => setSheet('none'))}
        />
      )}
      {sheet === 'context' && agent.id !== 'codex' && <ContextSheet chat={chat} offline={offline} onClose={() => dismissSheet(() => setSheet('none'))} />}
      {sheet === 'mode' && (
        <ModeSheet
          agent={agent}
          auto={agent.canFullAuto ? {
            project: projectName, enabled: !!nextMode.fullAuto, full: nextMode.fullAccess,
            working: working && !!agent.settingsBetweenTurns,
            enable: async full => { await actions.enableFullAuto(chat.id, chat.projectId, agent.id, full); },
          } : undefined}
          value={nextMode.permissionMode}
          pending={perms.length > 0}
          offline={offline}
          onApply={async (m) => {
            await actions.setMode(chat.id, m);
          }}
          onClose={() => dismissSheet(() => setSheet('none'))}
        />
      )}
      {sheet === 'title' && (
        <Sheet title={t('chatScreen.chatName')} onClose={() => dismissSheet(() => setSheet('none'))}>
          <p style={{ margin: 0 }}>{chat.title}</p>
          <p class="sheet__note">
            {t('chatScreen.modeLine', { project: projectName, mode: chat.fullAuto ? AUTO_MODES[chat.fullAccess ? 'full' : 'project'].title : modeInfo(chat.permissionMode, chat.agent).title })}
          </p>
        </Sheet>
      )}
    </main>
  );
}
