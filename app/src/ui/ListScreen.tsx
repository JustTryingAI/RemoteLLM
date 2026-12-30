import { ChatTitle } from './ChatTitle';
import { asksYou, chatFilters, inBackground, type Filter } from '../chatFilters';
import { IndicatorLegend, ProjectIndicator, projectLabel } from './ProjectIndicators';
import { AgentMailSheet } from './AgentMailSheet';
import { SoundSheet } from './SoundSheet';
import { useEffect, useRef, useState } from 'preact/hooks';
import { relTime } from '../format';
import { byRecentUse } from '../projects';
import { go, href } from '../router';
import type { Outgoing } from '../outbox';
import { actions, logout, reconnect, useApp } from '../store';
import { setTheme, themeChoice, type ThemeChoice } from '../theme';
import type { Chat, ImageScope, Project, ToolSettings } from '../types';
import { Avatar, ConnIndicator, Empty, Icon, IconButton, navigateFromSheet, OfflineBanner, Sheet, dismissSheet, type SheetNavigation } from './common';
import { PickerField, PickerSheet, type PickerOption } from './Picker';
import { FoldersSheet } from './FoldersSheet';
import { AgentsSheet } from './AgentsSheet';
import { DevicesSheet } from './DevicesSheet';
import { useWheelStrip } from './wheelStrip';
import { messageKeys, saveMessageKeys, type MessageKeys } from '../messageKeys';
import { chatScroll, saveChatScroll, type ChatScroll } from '../chatScroll';
import { Switch } from './Switch';
import { readSounds } from '../sounds';
import { DialSettings, DialSummary } from './UsageLimits';
import { LANGS, langChoice, setLang, systemLang, t, type LangChoice } from '../i18n';

/** Раз в минуту перерисовать относительное время. */
export function useMinuteTick(): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function preview(chat: Chat, agentName: string, unsent?: Outgoing['state']): string {
  if (unsent === 'failed') return t('list.notSent');
  if (unsent === 'waiting') return t('feed.waiting');
  if (chat.status === 'waiting') return t('list.needsPermission');
  if (chat.status === 'working') return t('list.agentWorking', { agent: chatAgent(chat, agentName) });
  if (chat.status === 'error') return chat.lastPreview ? t('list.errorPreview', { text: chat.lastPreview }) : t('common.error');
  return chat.lastPreview || t('list.empty');
}

/** Имя агента чата: старый сервер его не присылает — тогда агент новых чатов. */
const chatAgent = (chat: Chat, fallback: string) => chat.agent?.name ?? fallback;

export function ChatRow({ chat, project, now, active }: { active?: boolean; chat: Chat; project?: Project; now: number }) {
  const agentName = useApp((s) => s.agent.name);
  const unsent = useApp((s) => s.outbox.find((m) => m.chatId === chat.id && m.state !== 'sending')?.state);
  const waiting = chat.status === 'waiting';
  const asks = asksYou(chat);
  return (
    <a
      class={`chat-row chat-row--${chat.status}${chat.unread ? ' chat-row--unread' : ''}`}
      href={href({ name: 'chat', id: chat.id })}
      aria-current={active ? 'page' : undefined}
      aria-label={`${chat.title}. ${inBackground(chat) ? t('ui.statusBackground') + '. ' : ''}${preview(chat, agentName, unsent)}${chat.unread ? '. ' + t(asks ? 'list.asks' : 'list.unread') : ''}`}
    >
      <Avatar name={project?.name ?? chat.projectId} status={inBackground(chat) ? 'working' : chat.status} />
      <div class="chat-row__body">
        <span class="chat-row__title"><ChatTitle title={chat.title} flush /></span>
        <p class="chat-row__preview">{preview(chat, agentName, unsent)}</p>
      </div>
      <div class="chat-row__side">
        <span class="chat-row__time">{relTime(chat.updatedAt, now)}</span>
        {waiting ? (
          <span class="counter counter--waiting">{Math.max(1, chat.pendingPermissions.length)}</span>
        ) : asks ? (
          <span class="counter counter--waiting">?</span>
        ) : (
          chat.unread && <span class="counter counter--dot" />
        )}
      </div>
    </a>
  );
}

const THEMES: { id: ThemeChoice; label: string }[] = [
  { id: 'light', label: t('list.themeLight') },
  { id: 'dark', label: t('list.themeDark') },
  { id: 'system', label: t('list.themeSystem') },
];

const IMAGE_SCOPES: PickerOption<ImageScope>[] = [
  { value: 'current', label: t('list.scopeCurrent'), hint: t('list.scopeCurrentHint') },
  { value: 'projects', label: t('list.scopeProjects'), hint: t('list.scopeProjectsHint') },
  { value: 'all', label: t('list.scopeAll'), hint: t('list.scopeAllHint') },
];

/** «Как на устройстве» показывает, какой язык это сейчас значит. */
function langOptions(): PickerOption<LangChoice>[] {
  const device = LANGS.find((l) => l.id === systemLang())!.name;
  return [{ value: 'system', label: t('settings.langSystem', { name: device }) }, ...LANGS.map((l) => ({ value: l.id, label: l.name }))];
}

const INDICATORS_KEY = 'remotellm.projectIndicators';
type SettingsProps = SheetNavigation & {
  indicatorsEnabled: boolean;
  onIndicatorsChange: (enabled: boolean) => void;
};

function IndicatorSheet({ onClose, onBack, indicatorsEnabled, onIndicatorsChange }: SettingsProps) {
  const [showColors, setShowColors] = useState(false);
  return (
    <Sheet title={t('list.indicatorMenu')} onClose={onClose} onBack={onBack}>
      <div class="group">
        <Switch
          label={t('list.indicators')}
          checked={indicatorsEnabled}
          onChange={onIndicatorsChange}
        />
        <div class="indicator-key">
          <button type="button" aria-expanded={showColors} aria-controls="indicator-legend"
            onClick={() => setShowColors(value => !value)}>
            <span class="color-key" aria-hidden="true" />{t('list.colorsMeaning')} <Icon name="down" size={16} />
          </button>
          <div class="indicator-key__panel" id="indicator-legend" aria-hidden={!showColors}>
            <div>
              <IndicatorLegend />
              <p class="sheet__note">{t('list.greenDotNote')}</p>
            </div>
          </div>
        </div>
      </div>
      <DialSettings />
    </Sheet>
  );
}

function SettingsSheet(props: SettingsProps) {
  const { onClose, onBack, indicatorsEnabled } = props;
  const [indicators, setIndicators] = useState(false);
  const [sounds, setSounds] = useState(false);
  const [mailOpen, setMailOpen] = useState(false);
  const mail = useApp(s => s.agentMail);
  const [scopePicker, setScopePicker] = useState(false);
  const [scopeReturned, setScopeReturned] = useState(false);
  const [langPicker, setLangPicker] = useState(false);
  const [langReturned, setLangReturned] = useState(false);
  const previews = useApp(s => s.codexImagePreviews);
  const scope = useApp(s => s.codexImageScope);
  const online = useApp(s => s.conn === 'online');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function updatePreviews(settings: Partial<ToolSettings>) {
    setBusy(true);
    setError('');
    try {
      await actions.setToolPreviews(settings);
    } catch {
      setError(t('list.saveSettingFailed'));
    } finally {
      setBusy(false);
    }
  }
  if (indicators) return <IndicatorSheet {...props} onBack={() => setIndicators(false)} />;
  if (sounds) return <SoundSheet onClose={onClose} onBack={() => setSounds(false)} />;
  if (mailOpen) return <AgentMailSheet onClose={onClose} onBack={() => setMailOpen(false)} />;
  if (langPicker) {
    return (
      <PickerSheet title={t('settings.language')} value={langChoice()} options={langOptions()}
        onPick={setLang} onBack={() => { setLangReturned(true); setLangPicker(false); }} onClose={onClose} />
    );
  }
  if (scopePicker && scope) {
    return (
      <PickerSheet title={t('list.imageSource')} value={scope} options={IMAGE_SCOPES}
        onPick={(value) => void updatePreviews({ codexImageScope: value })}
        onBack={() => { setScopeReturned(true); setScopePicker(false); }} onClose={onClose} />
    );
  }
  const stateLabel = (enabled: boolean) => t(enabled ? 'list.on' : 'list.off');
  return (
    <Sheet title={t('list.settings')} onClose={onClose} onBack={onBack}>
      <div class="menu">
        <button type="button" class="menu__item" onClick={() => setSounds(true)}>
          <Icon name="bell" />
          <span class="menu__text">{t('list.soundAlerts')}
            <span class="menu__value">{stateLabel(readSounds().enabled)}</span>
          </span>
          <Icon name="chevron" />
        </button>
        {mail !== undefined && <button type="button" class="menu__item" onClick={() => setMailOpen(true)}>
          <Icon name="talk" />
          <span class="menu__text">{t('mail.title')}
            <span class="menu__value">{stateLabel(mail)}</span>
          </span>
          <Icon name="chevron" />
        </button>}
        <button type="button" class="menu__item" onClick={() => setIndicators(true)}>
          <Icon name="indicators" />
          <span class="menu__text indicator-summary">{t('list.indicatorMenu')}
            <DialSummary state={stateLabel(indicatorsEnabled)} />
          </span>
          <Icon name="chevron" />
        </button>
      </div>
      <div class="group">
        <div class="field">
          <span class="field__label">{t('settings.language')}</span>
          <PickerField label={t('settings.language')} returned={langReturned}
            value={langOptions().find((o) => o.value === langChoice())!.label} onOpen={() => setLangPicker(true)} />
        </div>
      </div>
      <MessageChoice title={t('list.scrollTitle')} label={t('list.scroll')} options={SCROLL_MODES}
        read={chatScroll} save={saveChatScroll} />
      <MessageChoice title={t('list.sendingTitle')} label={t('list.sending')} options={MESSAGE_KEYS}
        read={messageKeys} save={saveMessageKeys} />
      <div class="group">
        <span class="group__title">{t('list.tools')}</span>
        <Switch label={t('list.showAgentImages')} checked={!!previews}
          hint={t('list.showAgentImagesHint')}
          disabled={busy || !online || previews === undefined}
          onChange={value => updatePreviews({ codexImagePreviews: value })} />
        {scope && <div class="field">
          <span class="field__label">{t('list.imageSource')}</span>
          <PickerField label={t('list.imageSource')} disabled={!online || busy || !previews}
            value={IMAGE_SCOPES.find((o) => o.value === scope)?.label ?? scope} returned={scopeReturned}
            onOpen={() => setScopePicker(true)} />
          <span class="sheet__note">{!previews
            ? t('list.scopePaused')
            : scope === 'all'
              ? t('list.scopeAllNote')
              : scope === 'projects'
                ? t('list.scopeProjectsHint')
                : t('list.scopeCurrentHint')}</span>
        </div>}
        <p class="sheet__note">{t('list.hideNote')}</p>
        <p class="sheet__note">{t('list.scopeCodexOnly')}</p>
        {previews === undefined && <p class="sheet__note">{t('list.settingUnavailable')}</p>}
        {error && <p role="alert" class="form-error">{error}</p>}
      </div>
    </Sheet>
  );
}

function MoreSheet(props: SettingsProps) {
  const { onClose } = props;
  const [settings, setSettings] = useState(false);
  const [theme, setThemeState] = useState(themeChoice());
  const [devices, setDevices] = useState(false);
  const [folders, setFolders] = useState(false);
  const [agents, setAgents] = useState(false);
  if (devices) return <DevicesSheet onClose={onClose} onBack={() => setDevices(false)} />;
  if (agents) return <AgentsSheet onClose={onClose} onBack={() => setAgents(false)} />;
  if (folders) return <FoldersSheet onClose={onClose} onBack={() => setFolders(false)} />;
  if (settings) return <SettingsSheet {...props} onBack={() => setSettings(false)} />;
  return (
    <Sheet title={t('list.more')} onClose={onClose}>
      <div class="menu">
        <button type="button" class="menu__item" onClick={() => setSettings(true)}>
          <Icon name="gear" />
          <span class="menu__text">{t('list.settings')}</span>
          <Icon name="chevron" />
        </button>
        <button type="button" class="menu__item" onClick={() => setDevices(true)}>
          <Icon name="qr" />
          <span class="menu__text">
            {t('list.devices')}
            <span class="menu__hint">{t('list.devicesHint')}</span>
          </span>
        </button>
        <button type="button" class="menu__item" onClick={() => setAgents(true)}>
          <Icon name="terminal" />
          <span class="menu__text">
            {t('agents.title')}
            <span class="menu__hint">{t('agents.hint')}</span>
          </span>
        </button>
        <button type="button" class="menu__item" onClick={() => setFolders(true)}>
          <Icon name="layers" />
          <span class="menu__text">
            {t('list.folders')}
            <span class="menu__hint">{t('list.foldersHint')}</span>
          </span>
        </button>
        <button type="button" class="menu__item" onClick={() => { navigateFromSheet({ name: 'archive' }); onClose(); }}>
          <Icon name="archive" /> {t('list.archive')}
        </button>
        <button type="button" class="menu__item" onClick={() => (reconnect(), onClose())}>
          <Icon name="restore" /> {t('list.refresh')}
        </button>
        <div class="menu__label">{t('list.theme')}</div>
        {THEMES.map((option) => (
          <button
            type="button"
            class="menu__item"
            role="menuitemradio"
            aria-checked={theme === option.id}
            onClick={() => (setTheme(option.id), setThemeState(option.id))}
          >
            {theme === option.id ? <Icon name="check" /> : <span style={{ width: 20 }} aria-hidden="true" />} {option.label}
          </button>
        ))}
        <div class="menu__sep" />
        <button
          type="button"
          class="menu__item"
          onClick={() => confirm(t('list.logoutConfirm')) && logout()}
        >
          <Icon name="link" />
          <span class="menu__text">
            {t('list.connection')}
            <span class="menu__hint">{t('list.changeToken')}</span>
          </span>
        </button>
      </div>
    </Sheet>
  );
}

// Фильтры главной переживают переход в чат и обратно (экран пересоздаётся),
// но не перезапуск приложения — поэтому sessionStorage.
const FILTER_KEY = 'remotellm.home.filter';
const PROJECT_KEY = 'remotellm.home.project';
function useSessionState<T extends string | null>(key: string, initial: T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => (sessionStorage.getItem(key) as T | null) ?? initial);
  return [
    value,
    (v: T) => {
      if (v === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, v);
      setValue(v);
    },
  ];
}

type NavigationProps = {
  activeId?: string;
  compact: boolean;
  toggleProjects: () => void;
  revealList: () => void;
};

export function ListScreen({ activeId, compact, toggleProjects, revealList }: NavigationProps) {
  const conn = useApp((s) => s.conn);
  const chats = useApp((s) => s.chats);
  const projects = useApp((s) => s.projects);
  const loaded = useApp((s) => s.loaded);
  const now = useMinuteTick();
  const [indicatorsEnabled, setIndicatorsEnabled] = useState(() => localStorage.getItem(INDICATORS_KEY) !== 'off');
  const [more, setMore] = useState<'menu' | 'settings' | null>(null);
  const Menu = more === 'settings' ? SettingsSheet : MoreSheet;
  const [filter, setFilter] = useSessionState<Filter>(FILTER_KEY, 'all');
  const [savedProject, setProject] = useSessionState<string | null>(PROJECT_KEY, null);
  const listRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLElement>(null);
  useWheelStrip(stripRef);
  const [search, setSearch] = useState<string | null>(null);

  const byId = new Map(projects.map((p) => [p.id, p]));
  // Проект могли убрать из папок — тогда фильтр по нему не держим.
  const project = savedProject && (!loaded || byId.has(savedProject)) ? savedProject : null;
  const { list, counts, indicators, hasChats } = chatFilters(chats, project, search ?? '', filter);

  const newChat = () => go(project ? { name: 'new', projectId: project } : { name: 'new' });
  const title = project ? byId.get(project)?.name : t('list.chats');
  function selectProject(id: string) {
    const next = project === id ? null : id;
    setProject(next);
    setFilter('all');
    revealList();
    // Only an explicit desktop selection opens a chat. Incoming events must not steal it.
    if (!matchMedia('(min-width: 1200px)').matches) return;
    setSearch(null);
    listRef.current?.scrollTo(0, 0);
    if (!next) return; // Снятие выбора меняет только список, оставляя правую область на месте.
    const first = chatFilters(chats, next, '', 'all').list[0];
    if (!first) go({ name: 'list' });
    else if (first.id !== activeId) go({ name: 'chat', id: first.id });
  }

  const chip = (id: Filter, label: string, count?: number) => (
    <button
      type="button"
      class={`chip${filter === id ? ' chip--on' : ''}`}
      aria-pressed={filter === id}
      onClick={() => setFilter(id)}
    >
      {label}
      {!!count && <span class="chip__count">{count}</span>}
    </button>
  );

  return (
    <div class="screen navigation">
      <header class="home__header">
        <div class="home__top">
          <div>
            <h1 class="home__title">RemoteLLM</h1>
            <ConnIndicator conn={conn} />
          </div>
          <button type="button" class="icon-btn home__menu" aria-label={t('list.more')} onClick={() => setMore('menu')}>
            <Icon name="more" size={24} />
          </button>
          <button type="button" class="icon-btn rail-toggle" aria-label={compact ? t('list.expandProjects') : t('list.collapseProjects')}
            aria-expanded={!compact} aria-controls="project-list" onClick={toggleProjects}>
            <Icon name="panel" />
          </button>
        </div>
        <nav id="project-list" ref={stripRef} class="projects" aria-label={t('list.projects')}>
          <button type="button" class="project-dot project-dot--new" aria-label={t('list.newChat')} title={t('list.newChat')} onClick={newChat} disabled={!projects.length}>
            <span class="project-dot__circle">
              <Icon name="plus" size={26} />
            </span>
            <span class="project-dot__name">{t('list.railNew')}<span class="rail-suffix">{t('list.railNewSuffix')}</span></span>
          </button>
          {byRecentUse(projects, chats).map((p) => {
            const states = indicatorsEnabled ? indicators.get(p.id) : undefined;
            return (
              <button
                key={p.id}
                title={p.name}
                type="button"
                class={`project-dot${project === p.id ? ' project-dot--on' : ''}`}
                aria-pressed={project === p.id}
                aria-label={projectLabel(p.name, states)}
                onClick={() => selectProject(p.id)}
              >
                <span class="project-dot__circle">
                  {p.name.trim()[0]?.toUpperCase()}
                  {states && Array.from(states, state => <ProjectIndicator key={state} state={state} />)}
                </span>
                <span class="project-dot__name">{p.name}</span>
              </button>
            );
          })}
        </nav>
        <div class="rail-tools">
          <button type="button" onClick={() => go({ name: 'archive' })} title={t('list.archive')}><Icon name="archive" /><span>{t('list.archive')}</span></button>
          <button type="button" onClick={() => setMore('settings')} title={t('list.settings')}><Icon name="gear" /><span>{t('list.settings')}</span></button>
          <button type="button" onClick={() => setMore('menu')} title={t('list.more')}><Icon name="more" /><span>{t('list.more')}</span></button>
        </div>
      </header>

      <section id="chat-list" aria-label={t('list.chats')} class="home__sheet">
        <div class="list-tools">
          <div class="list-heading">
            <h2 title={title}><ChatTitle title={title ?? ''} /></h2>
            <IconButton icon="plus" label={t('list.createChat')} onClick={newChat} />
          </div>
          <label class="list-search">
            <Icon name="search" size={18} />
            <input type="search" aria-label={t('list.searchChats')} value={search ?? ''} placeholder={t('list.searchChats')}
              onInput={e => setSearch(e.currentTarget.value || null)} />
          </label>
        </div>
        <div class="chips">
          {chip('all', t('list.filterAll'))}
          {chip('attention', t('list.filterAttention'), counts.attention)}
          {chip('working', t('list.filterWorking'), counts.working)}
          <span class="chips__search">
            <IconButton
              icon={search === null ? 'search' : 'x'}
              label={search === null ? t('list.search') : t('list.closeSearch')}
              onClick={() => setSearch(search === null ? '' : null)}
            />
          </span>
        </div>
        {search !== null && (
          <div class="search">
            <input
              class="input"
              placeholder={t('list.searchChats')}
              value={search}
              autoFocus
              onInput={(e) => setSearch((e.target as HTMLInputElement).value)}
            />
          </div>
        )}
        <OfflineBanner conn={conn} onRetry={reconnect} />
        <div class="scroll" ref={listRef}>
          <div class="home__hrow">
            <h2 class="home__h">{title}</h2>
            {project && (
              <button type="button" class="btn btn--small" onClick={() => go({ name: 'new', projectId: project })}>
                <Icon name="plus" size={18} /> {t('list.newChat')}
              </button>
            )}
          </div>
          <div class="home__list">
            {list.map((c) => (
              <ChatRow key={c.id} active={activeId === c.id} chat={c} project={byId.get(c.projectId)} now={now} />
            ))}
            {loaded && !hasChats && (
              <Empty title={t('list.emptyTitle')} text={t('list.emptyText')}>
                <button class="btn btn--primary" onClick={newChat}>
                  {t('list.newChat')}
                </button>
                {projects[0] && (
                  <a class="btn" href={href({ name: 'import', projectId: projects[0].id })}>
                    {t('list.continueSession')}
                  </a>
                )}
              </Empty>
            )}
            {loaded && hasChats && list.length === 0 && (
              <Empty title={t('list.nothingFound')} text={search?.trim() ? t('list.tryOtherWords') : t('list.noChatsInFilter')} />
            )}
            {!loaded && (
              <Empty title={conn === 'offline' ? t('list.firstConnectOffline') : t('list.connecting')} />
            )}
          </div>
        </div>
      </section>
      {more && (
        <Menu
          onClose={() => dismissSheet(() => setMore(null))}
          indicatorsEnabled={indicatorsEnabled}
          onIndicatorsChange={enabled => {
            localStorage.setItem(INDICATORS_KEY, enabled ? 'on' : 'off');
            setIndicatorsEnabled(enabled);
          }}
        />
      )}
    </div>
  );
}

type Choice<T> = { id: T; title: string; hint: string };

const SCROLL_MODES: Choice<ChatScroll>[] = [
  { id: 'latest', title: t('list.scrollLatest'), hint: t('list.scrollLatestHint') },
  { id: 'stay', title: t('list.scrollStay'), hint: t('list.scrollStayHint') },
];

const MESSAGE_KEYS: Choice<MessageKeys>[] = [
  { id: 'classic', title: t('list.keysClassic'), hint: t('list.keysClassicHint') },
  { id: 'remotellm', title: t('list.keysRemote'), hint: t('list.keysRemoteHint') },
];

/** Настройки отправки действуют во всех чатах этого браузера. */
function MessageChoice<T extends string>({ title, label, options, read, save }: {
  title: string; label: string; options: Choice<T>[]; read: () => T; save: (value: T) => void;
}) {
  const [scheme, setScheme] = useState<T>(read);
  return (
    <div class="group">
      <span class="group__title">{title}</span>
      <div class="choice-list" role="radiogroup" aria-label={label}>
        {options.map((o) => (
          <button key={o.id} type="button" role="radio" aria-checked={scheme === o.id}
            class={`choice choice--compact${scheme === o.id ? ' choice--on' : ''}`}
            onClick={() => { save(o.id); setScheme(o.id); }}>
            <span class="choice__radio" aria-hidden="true" />
            <span class="choice__body">
              <span class="choice__title">{o.title}</span>
              <span class="choice__hint">{o.hint}</span>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
