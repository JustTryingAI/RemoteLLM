import { chatFilters, type Filter } from '../chatFilters';
import { IndicatorLegend, ProjectIndicator, projectLabel } from './ProjectIndicators';
import { SoundSheet } from './SoundSheet';
import { useEffect, useRef, useState } from 'preact/hooks';
import { relTime } from '../format';
import { byRecentUse } from '../projects';
import { go, href } from '../router';
import { actions, logout, reconnect, useApp } from '../store';
import { setTheme, themeChoice, type ThemeChoice } from '../theme';
import type { Chat, ImageScope, Project, ToolSettings } from '../types';
import { Avatar, ConnIndicator, Empty, Icon, IconButton, navigateFromSheet, OfflineBanner, Sheet, dismissSheet, type SheetNavigation } from './common';
import { PickerField, PickerSheet, type PickerOption } from './Picker';
import { FoldersSheet } from './FoldersSheet';
import { DevicesSheet } from './DevicesSheet';
import { messageKeys, saveMessageKeys, type MessageKeys } from '../messageKeys';
import { Switch } from './Switch';
import { DialSettings } from './UsageLimits';

/** Раз в минуту перерисовать относительное время. */
export function useMinuteTick(): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

function preview(chat: Chat, agentName: string): string {
  if (chat.status === 'waiting') return 'Нужно разрешение';
  if (chat.status === 'working') return `${chatAgent(chat, agentName)} работает…`;
  if (chat.status === 'error') return `Ошибка${chat.lastPreview ? ': ' + chat.lastPreview : ''}`;
  return chat.lastPreview || 'Пока пусто';
}

/** Имя агента чата: старый сервер его не присылает — тогда агент новых чатов. */
const chatAgent = (chat: Chat, fallback: string) => chat.agent?.name ?? fallback;

export function ChatRow({ chat, project, now, active }: { active?: boolean; chat: Chat; project?: Project; now: number }) {
  const agentName = useApp((s) => s.agent.name);
  const waiting = chat.status === 'waiting';
  return (
    <a
      class={`chat-row chat-row--${chat.status}${chat.unread ? ' chat-row--unread' : ''}`}
      href={href({ name: 'chat', id: chat.id })}
      aria-current={active ? 'page' : undefined}
      aria-label={`${chat.title}. ${preview(chat, agentName)}${chat.unread ? '. Непрочитанный ответ' : ''}`}
    >
      <Avatar name={project?.name ?? chat.projectId} status={chat.status} />
      <div class="chat-row__body">
        <span class="chat-row__title">{chat.title}</span>
        <p class="chat-row__preview">{preview(chat, agentName)}</p>
      </div>
      <div class="chat-row__side">
        <span class="chat-row__time">{relTime(chat.updatedAt, now)}</span>
        {waiting ? (
          <span class="counter counter--waiting">{Math.max(1, chat.pendingPermissions.length)}</span>
        ) : (
          chat.unread && <span class="counter counter--dot" />
        )}
      </div>
    </a>
  );
}

const THEMES: { id: ThemeChoice; label: string }[] = [
  { id: 'light', label: 'Светлая' },
  { id: 'dark', label: 'Тёмная' },
  { id: 'system', label: 'Как в системе' },
];

const IMAGE_SCOPES: PickerOption<ImageScope>[] = [
  { value: 'current', label: 'Текущий проект', hint: 'Папка текущего проекта и разрешённые папки изображений.' },
  { value: 'projects', label: 'Все проекты RemoteLLM', hint: 'Все проекты сервера, включая автоматически найденные, и разрешённые папки изображений.' },
  { value: 'all', label: 'Все локальные изображения', hint: 'Копия сохраняется даже из личных папок и доступна всем, у кого есть доступ к чату.' },
];

const INDICATORS_KEY = 'remotellm.projectIndicators';
type SettingsProps = SheetNavigation & {
  indicatorsEnabled: boolean;
  onIndicatorsChange: (enabled: boolean) => void;
};

function SettingsSheet({ onClose, onBack, indicatorsEnabled, onIndicatorsChange }: SettingsProps) {
  const [showColors, setShowColors] = useState(false);
  const [sounds, setSounds] = useState(false);
  const [scopePicker, setScopePicker] = useState(false);
  const [scopeReturned, setScopeReturned] = useState(false);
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
      setError('Не удалось сохранить настройку. Проверьте соединение.');
    } finally {
      setBusy(false);
    }
  }
  if (sounds) return <SoundSheet onClose={onClose} onBack={() => setSounds(false)} />;
  if (scopePicker && scope) {
    return (
      <PickerSheet title="Откуда сохранять изображения" value={scope} options={IMAGE_SCOPES}
        onPick={(value) => void updatePreviews({ codexImageScope: value })}
        onBack={() => { setScopeReturned(true); setScopePicker(false); }} onClose={onClose} />
    );
  }
  return (
    <Sheet title="Настройки" onClose={onClose} onBack={onBack}>
      <div class="menu">
        <button type="button" class="menu__item" onClick={() => setSounds(true)}>
          <Icon name="bell" />
          <span class="menu__text">Звуковые оповещения</span>
          <Icon name="chevron" />
        </button>
      </div>
      <MessageKeySettings />
      <DialSettings />
      <div class="group">
        <Switch
          label="Индикаторы состояния проектов"
          checked={indicatorsEnabled}
          onChange={onIndicatorsChange}
        />
        <div class="indicator-key">
          <button type="button" aria-expanded={showColors} aria-controls="indicator-legend"
            onClick={() => setShowColors(value => !value)}>
            <span class="color-key" aria-hidden="true" />Что означают цвета <Icon name="down" size={16} />
          </button>
          <div class="indicator-key__panel" id="indicator-legend" aria-hidden={!showColors}>
            <div>
              <IndicatorLegend />
              <p class="sheet__note">Зелёная точка гаснет, когда вы прочитаете все новые результаты в проекте.</p>
            </div>
          </div>
        </div>
      </div>
      <div class="group">
        <span class="group__title">Инструменты · Codex</span>
        <Switch label="Показывать изображения, которые смотрит агент" checked={!!previews}
          hint="Миниатюры в ленте всех чатов и проектов на этом сервере"
          disabled={busy || !online || previews === undefined}
          onChange={value => updatePreviews({ codexImagePreviews: value })} />
        {scope && <div class="field">
          <span class="field__label">Откуда сохранять изображения</span>
          <PickerField label="Откуда сохранять изображения" disabled={!online || busy || !previews}
            value={IMAGE_SCOPES.find((o) => o.value === scope)?.label ?? scope} returned={scopeReturned}
            onOpen={() => setScopePicker(true)} />
          <span class="sheet__note">{!previews
            ? 'Расширенный доступ приостановлен. Старые копии остаются в истории.'
            : scope === 'all'
              ? 'После просмотра агентом в чате сохраняется копия даже из личных папок. Она доступна всем, у кого есть доступ к чату.'
              : scope === 'projects'
                ? 'Все проекты сервера, включая автоматически найденные, и разрешённые папки изображений.'
                : 'Папка текущего проекта и разрешённые папки изображений.'}</span>
        </div>}
        <p class="sheet__note">Скрытие не удаляет файлы из истории. Вложения и результаты генерации остаются видны.</p>
        {previews === undefined && <p class="sheet__note">Настройка недоступна на этом сервере.</p>}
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
  if (devices) return <DevicesSheet onClose={onClose} onBack={() => setDevices(false)} />;
  if (folders) return <FoldersSheet onClose={onClose} onBack={() => setFolders(false)} />;
  if (settings) return <SettingsSheet {...props} onBack={() => setSettings(false)} />;
  return (
    <Sheet title="Ещё" onClose={onClose}>
      <div class="menu">
        <button type="button" class="menu__item" onClick={() => setSettings(true)}>
          <Icon name="gear" />
          <span class="menu__text">Настройки</span>
          <Icon name="chevron" />
        </button>
        <button type="button" class="menu__item" onClick={() => setDevices(true)}>
          <Icon name="qr" />
          <span class="menu__text">
            Устройства
            <span class="menu__hint">Подключить телефон по QR-коду или отключить</span>
          </span>
        </button>
        <button type="button" class="menu__item" onClick={() => setFolders(true)}>
          <Icon name="layers" />
          <span class="menu__text">
            Папки
            <span class="menu__hint">Где можно открывать чаты</span>
          </span>
        </button>
        <button type="button" class="menu__item" onClick={() => { navigateFromSheet({ name: 'archive' }); onClose(); }}>
          <Icon name="archive" /> Архив
        </button>
        <button type="button" class="menu__item" onClick={() => (reconnect(), onClose())}>
          <Icon name="restore" /> Обновить
        </button>
        <div class="menu__label">Тема</div>
        {THEMES.map((t) => (
          <button
            type="button"
            class="menu__item"
            role="menuitemradio"
            aria-checked={theme === t.id}
            onClick={() => (setTheme(t.id), setThemeState(t.id))}
          >
            {theme === t.id ? <Icon name="check" /> : <span style={{ width: 20 }} aria-hidden="true" />} {t.label}
          </button>
        ))}
        <div class="menu__sep" />
        <button
          type="button"
          class="menu__item"
          onClick={() => confirm('Выйти на этом устройстве? Вернуться можно по новому QR-коду или вставив токен.') && logout()}
        >
          <Icon name="link" />
          <span class="menu__text">
            Подключение
            <span class="menu__hint">Сменить токен</span>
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
  const [search, setSearch] = useState<string | null>(null);

  const byId = new Map(projects.map((p) => [p.id, p]));
  // Проект могли убрать из папок — тогда фильтр по нему не держим.
  const project = savedProject && (!loaded || byId.has(savedProject)) ? savedProject : null;
  const { list, counts, indicators, hasChats } = chatFilters(chats, project, search ?? '', filter);

  const newChat = () => go(project ? { name: 'new', projectId: project } : { name: 'new' });
  const title = project ? byId.get(project)?.name : 'Чаты';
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
          <button type="button" class="icon-btn home__menu" aria-label="Ещё" onClick={() => setMore('menu')}>
            <Icon name="more" size={24} />
          </button>
          <button type="button" class="icon-btn rail-toggle" aria-label={compact ? 'Развернуть проекты' : 'Свернуть проекты'}
            aria-expanded={!compact} aria-controls="project-list" onClick={toggleProjects}>
            <Icon name="panel" />
          </button>
        </div>
        <nav id="project-list" class="projects" aria-label="Проекты">
          <button type="button" class="project-dot project-dot--new" aria-label="Новый чат" title="Новый чат" onClick={newChat} disabled={!projects.length}>
            <span class="project-dot__circle">
              <Icon name="plus" size={26} />
            </span>
            <span class="project-dot__name">Новый<span class="rail-suffix"> чат</span></span>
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
          <button type="button" onClick={() => go({ name: 'archive' })} title="Архив"><Icon name="archive" /><span>Архив</span></button>
          <button type="button" onClick={() => setMore('settings')} title="Настройки"><Icon name="gear" /><span>Настройки</span></button>
          <button type="button" onClick={() => setMore('menu')} title="Ещё"><Icon name="more" /><span>Ещё</span></button>
        </div>
      </header>

      <section id="chat-list" aria-label="Чаты" class="home__sheet">
        <div class="list-tools">
          <div class="list-heading">
            <h2>{title}</h2>
            <IconButton icon="plus" label="Создать чат" onClick={newChat} />
          </div>
          <label class="list-search">
            <Icon name="search" size={18} />
            <input type="search" aria-label="Поиск по чатам" value={search ?? ''} placeholder="Поиск по чатам"
              onInput={e => setSearch(e.currentTarget.value || null)} />
          </label>
        </div>
        <div class="chips">
          {chip('all', 'Все')}
          {chip('attention', 'Ждут тебя', counts.attention)}
          {chip('working', 'Работают', counts.working)}
          <span class="chips__search">
            <IconButton
              icon={search === null ? 'search' : 'x'}
              label={search === null ? 'Поиск' : 'Закрыть поиск'}
              onClick={() => setSearch(search === null ? '' : null)}
            />
          </span>
        </div>
        {search !== null && (
          <div class="search">
            <input
              class="input"
              placeholder="Поиск по чатам"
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
                <Icon name="plus" size={18} /> Новый чат
              </button>
            )}
          </div>
          <div class="home__list">
            {list.map((c) => (
              <ChatRow key={c.id} active={activeId === c.id} chat={c} project={byId.get(c.projectId)} now={now} />
            ))}
            {loaded && !hasChats && (
              <Empty title="Здесь начнётся работа" text="Создайте чат или продолжите сессию с компьютера">
                <button class="btn btn--primary" onClick={newChat}>
                  Новый чат
                </button>
                {projects[0] && (
                  <a class="btn" href={href({ name: 'import', projectId: projects[0].id })}>
                    Продолжить сессию
                  </a>
                )}
              </Empty>
            )}
            {loaded && hasChats && list.length === 0 && (
              <Empty title="Ничего не нашлось" text={search?.trim() ? 'Попробуйте другие слова' : 'В этом фильтре чатов нет'} />
            )}
            {!loaded && (
              <Empty title={conn === 'offline' ? 'Для первого подключения нужен доступ к компьютеру' : 'Подключаемся к компьютеру…'} />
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

const MESSAGE_KEYS: { id: MessageKeys; title: string; hint: string }[] = [
  { id: 'classic', title: 'Enter — отправить', hint: 'Shift+Enter — новая строка' },
  { id: 'remotellm', title: 'Enter — новая строка', hint: 'Ctrl+Enter или ⌘+Enter — отправить' },
];

/** Отправка с клавиатуры, отдельно в каждом браузере. Умолчание зависит от устройства (messageKeys.ts). */
function MessageKeySettings() {
  const [scheme, setScheme] = useState(messageKeys);
  return (
    <div class="group">
      <span class="group__title">Отправка сообщений · в этом браузере</span>
      <div class="choice-list" role="radiogroup" aria-label="Отправка сообщений">
        {MESSAGE_KEYS.map((o) => (
          <button key={o.id} type="button" role="radio" aria-checked={scheme === o.id}
            class={`choice choice--compact${scheme === o.id ? ' choice--on' : ''}`}
            onClick={() => { saveMessageKeys(o.id); setScheme(o.id); }}>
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
