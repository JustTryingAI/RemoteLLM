/**
 * Общая часть: чаты, запросы разрешений, «Стоп», простой, заголовки, статусы.
 * Не знает, какой агент ведёт чат, — с агентом говорит движок (engine.ts, engines/).
 */
import { randomUUID } from 'node:crypto';
import type { Config, Project } from './config.js';
import {
  EFFORT_LEVELS,
  type ContextDetail,
  type ContextSummary,
  type EffortLevel,
  type Engine,
  type EngineSession,
  type ModelView,
  type OutgoingImage,
  type PermissionAsk,
  type PermissionMode,
  type PermissionReply,
  type SessionEvents,
} from './engine.js';
import { clock, letter, mailAccess, MAIL_LIMIT, reply, type MailChat, type MailHost } from './agentMail.js';
import { agentStatus, type AgentStatus } from './agentStatus.js';
import { ENGINES } from './engines/index.js';
import { errorTexts, HttpError, LocalizedError } from './errors.js';
import { dropL10n, inLang, l10nOf, LANGS, localized, mergeL10n, t, textsOf, type L10n, type Lang, type Texts } from './i18n/index.js';
import { readImageFile, readViewedImage, sniffImage, type ImageFile, type Media } from './media.js';
import { engineCwd, refreshProjects, registerDirSource } from './projects.js';
import { errorEntry, notice, openQuestion, type Chat, type Entry, type ImageScope, type PageQuery, type Peer, type Store, type StoredEntry } from './store.js';
import { subagentFeed, type Subagent } from './subagents.js';

export type { ModelView, OutgoingImage } from './engine.js';

const MODELS_TTL_MS = 60 * 60 * 1000;
const READY_TTL_MS = 10 * 60 * 1000;
const NOT_READY_TTL_MS = 30_000;
const READY_WAIT_MS = 15_000;
const IMPORT_HISTORY_LIMIT = 400;
const CLOSE_GRACE_MS = 10_000;
/** Потолок для сессии с фоновыми задачами: забытая команда (например, dev-сервер) не держит процесс вечно. */
const BACKGROUND_MAX_MINUTES = 12 * 60;
const SEND_WAIT_MS = 2_000;
/** Письмо агента терпит дольше, чем человек: дожидаемся и принудительного закрытия. */
const MAIL_WAIT_MS = CLOSE_GRACE_MS + 5_000;
/** Сообщение другой программы, которое ждало конца хода, Codex берёт за доли секунды. Закрывать сессию можно после этого. */
const REOPEN_DELAY_MS = 1_000;
/** Сообщение ждало связи дольше — в ленте и у агента видно, когда оно написано. */
const LATE_MS = 60_000;
/** Отправка клиента: её номер и сколько она ждала связи. Часы клиента и сервера расходятся, поэтому время не присылают. */
export type Sending = { id: string; waitedMs: number };
/** Заголовок нового чата на любом языке: его заменит начало первого сообщения. */
const isDefaultTitle = (title: string) => LANGS.some((lang) => t(lang, 'newChat') === title);
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
/** Название до ответа агента: начало сообщения, целыми словами. */
const firstWords = (text: string) => {
  const line = oneLine(text);
  return line.length <= 60 ? line : line.slice(0, 60).replace(/\s+\S*$/, '') + '…';
};
/** Чаты, созданные до появления движков, вёл Claude. */
export const LEGACY_ENGINE = 'claude';

export type AgentInfo = {
  id: string; name: string; product: string;
  /** Подписи режимов движка: в полях английский, переводы — в l10n (видят устройства с разными языками). */
  modes?: { id: PermissionMode; title: string; hint: string; l10n?: L10n }[];
  defaultMode?: PermissionMode;
  canImport: boolean;
  canDenyWithMessage?: boolean;
  canShowContext?: boolean;
  /** Окна автосжатия на выбор; нет — выбирать нельзя. */
  compactWindows?: readonly number[];
  canFullAuto?: boolean;
  canFullAccess?: boolean;
  settingsBetweenTurns?: boolean;
  /** Меню «Хуки проекта»: переключатель у каждого хука или один на все; нет — меню не показываем. */
  hooks?: 'each' | 'all';
};

export type ServerEvent =
  | ({ type: 'toolSettings' } & ReturnType<Store['toolSettings']>)
  | { type: 'delta'; chatId: string; text: string; startedAfterSeq?: number }
  | { type: 'activity'; chatId: string; status: string | null }
  | { type: 'subagent'; chatId: string; subagent: Subagent };

/** Открытая сессия движка для одного чата. */
type Live = {
  session: EngineSession;
  /**
   * Сообщения, присланные во время хода движку, который применяет настройки между ходами,
   * но не умеет configureNextTurn: его сессию перезапускаем, поэтому сообщения ждут здесь.
   */
  backlog?: { text: string; images: OutgoingImage[]; messageId?: string }[];
  resumeBacklog?: boolean;
  idleTimer?: NodeJS.Timeout;
  closing: boolean;
  /** Идёт ход самого агента. Его фоновые задачи могут работать и между ходами. */
  turn: boolean;
  /** Сколько фоновых задач идёт. */
  background: number;
  /** Ты нажал «Стоп» — итог этого хода не ошибка, а остановка. */
  interrupted?: boolean;
  /** Режим сменили во время хода. Codex узнаёт его с нашим следующим ходом, а чужой мог бы начаться раньше. */
  reopen?: boolean;
  /** Чаты, агенты которых ждут ответа этого, по messageId письма. */
  letters: Map<string, string>;
  /** Что агент сказал в этом ходе. */
  said: { seq: number; text: string }[];
  /** Человек уточнил задачу в этом ходе. Ответом тогда считаем всё сказанное: последнее может быть только об уточнении. */
  steered?: boolean;
  /** Во время работы сменили то, что агент узнаёт только при запуске сессии (переписка, окно автосжатия). */
  restart?: boolean;
  /** Субагенты, которых остановил человек. */
  stopped: Set<string>;
};

/** Сообщение человека субагенту: его передаёт агент чата. */
type Relay = { relay: string; id: string; title: string };

type Pending = {
  chatId: string;
  resolve: (r: PermissionReply) => void;
  /** Тексты вопросов, если агент спрашивает, а не просит разрешения. */
  questions?: string[];
};

/** Сколько символов можно написать в одном ответе на вопрос агента. */
const ANSWER_MAX = 2000;

export class Runtime implements MailHost {
  private stopping = false;
  /** Сколько раз человек нажимал «Стоп» в чате: письмо, начатое до него, не отправляем. */
  private stops = new Map<string, number>();
  /** Сколько писем агент чата отправил после последнего сообщения человека; told — человеку уже сказано, что предел достигнут. */
  private mailed = new Map<string, { sent: number; told?: boolean }>();
  /** Письма и ответы, которые ждут, пока закроется прежняя сессия чата. */
  private mailing = new Map<string, number>();
  private live = new Map<string, Live>();
  private pending = new Map<string, Pending>();
  private engines = new Map<string, Engine>();
  private statusPending?: Promise<AgentStatus[]>;
  private modelsCache = new Map<string, { at: number; list: Promise<ModelView[]> }>();
  private readyCache = new Map<string, { at: number; value: Promise<boolean> }>();

  constructor(
    private readonly cfg: Config,
    private readonly store: Store,
    private readonly media: Media,
    private readonly emit: (ev: ServerEvent) => void,
  ) {
    const engine = this.engine(cfg.engine); // неизвестный движок в config.json — ошибка при старте
    if (!engine.permissionModes.includes(cfg.defaultPermissionMode)) {
      throw new Error(`defaultPermissionMode "${cfg.defaultPermissionMode}" is not supported by engine ${engine.id}`);
    }
  }

  /** Движок по id; создаётся при первом обращении. */
  engine(id: string): Engine {
    let engine = this.engines.get(id);
    if (engine) return engine;
    const make = ENGINES[id];
    if (!make) throw new HttpError(500, 'engineMissing', { id, list: Object.keys(ENGINES).join(', ') });
    engine = make({
      anyProjectDir: () => {
        const first = this.cfg.projects[0];
        return first && engineCwd(first, id);
      },
      saveImage: (data) => {
        const type = sniffImage(data);
        return type ? this.media.save(data, type) : undefined;
      },
      saveImageFile: (cwd, file, source) => {
        const settings = this.store.toolSettings();
        const scope = source === 'view' && id === 'codex' && settings.codexImagePreviews
          ? settings.codexImageScope : 'current';
        const roots = [cwd, ...this.cfg.imageRoots];
        if (scope === 'projects') roots.push(...this.cfg.projects.map(p => p.path));
        const image = scope === 'all' ? readViewedImage(file, cwd) : readImageFile(file, cwd, roots);
        return this.media.save(image.data, image.type);
      },
    }, this.cfg);
    this.engines.set(id, engine);
    if (engine.recentDirs) registerDirSource(() => engine.recentDirs!());
    return engine;
  }

  /** Движок, который выбрали для нового чата; без выбора — движок из config.json. */
  private newChatEngine(id = this.cfg.engine): Engine {
    if (!Object.hasOwn(ENGINES, id)) throw new HttpError(400, 'engineMissing', { id, list: Object.keys(ENGINES).join(', ') });
    return this.engine(id);
  }

  /** Режим из config.json выбран для движка по умолчанию. Другой агент начинает с запросов разрешений. */
  private defaultMode(engine: Engine): PermissionMode {
    if (engine.id === this.cfg.engine) return this.cfg.defaultPermissionMode;
    return engine.permissionModes.includes('default') ? 'default' : engine.permissionModes[0];
  }

  /**
   * Агенты для нового чата: первым — движок из config.json, за ним остальные, где выполнен вход.
   * Движок из config.json есть в списке всегда: без него чат создать нельзя.
   */
  async agents(): Promise<AgentInfo[]> {
    const others = Object.keys(ENGINES).filter((id) => id !== this.cfg.engine);
    const ready = await Promise.all(others.map((id) => this.isReady(id)));
    return [this.cfg.engine, ...others.filter((_, i) => ready[i])].map((id) => this.agentInfo(this.engine(id), true));
  }

  /** Проверка запускает процесс агента, поэтому ответ помним. Нет входа — переспрашиваем чаще. */
  private async isReady(id: string): Promise<boolean> {
    const cached = this.readyCache.get(id);
    if (cached && Date.now() - cached.at < ((await cached.value) ? READY_TTL_MS : NOT_READY_TTL_MS)) return cached.value;
    // Агент не установлен или не ответил — для выбора это то же, что нет входа.
    let timer: NodeJS.Timeout | undefined;
    const value = Promise.race([
      Promise.resolve().then(() => this.engine(id).ready?.() ?? true),
      new Promise<boolean>((resolve) => { timer = setTimeout(resolve, READY_WAIT_MS, false); }),
    ]).catch(() => false).finally(() => clearTimeout(timer));
    this.readyCache.set(id, { at: Date.now(), value });
    return value;
  }

  /** Имя агента для приложения: у чата — его движок, без чата — движок новых чатов. */
  agentOf(chat?: Chat): AgentInfo {
    return chat ? this.agentInfo(this.engineOf(chat)) : this.agentInfo(this.engine(this.cfg.engine), true);
  }

  private agentInfo(engine: Engine, newChat = false): AgentInfo {
    return {
      id: engine.id, name: engine.agentName, product: engine.displayName,
      modes: engine.modeDescriptions?.map((m) => ({ id: m.id, ...localized({ title: m.title, hint: m.hint }) })),
      canDenyWithMessage: engine.canDenyWithMessage,
      canShowContext: engine.canShowContext,
      compactWindows: engine.compactWindows,
      defaultMode: newChat ? this.defaultMode(engine) : undefined,
      canImport: !!engine.listSessions && !!engine.loadSession,
      canFullAuto: engine.canFullAuto,
      canFullAccess: engine.canFullAccess,
      settingsBetweenTurns: engine.settingsBetweenTurns,
      hooks: engine.projectHooks && (engine.hooksTogether ? 'all' : 'each'),
    };
  }

  /** Все подключённые движки для окна «Агенты». Первый — из config.json. Одновременные запросы делят один ответ. */
  agentStatus(): Promise<AgentStatus[]> {
    const ids = [this.cfg.engine, ...Object.keys(ENGINES).filter((id) => id !== this.cfg.engine)];
    this.statusPending ??= Promise.all(ids.map((id) => agentStatus(this.engine(id), id === this.cfg.engine)))
      .finally(() => { this.statusPending = undefined; });
    return this.statusPending;
  }

  private engineOf(chat: Chat): Engine {
    return this.engine(chat.engine ?? LEGACY_ENGINE);
  }

  project(id: string): Project {
    let p = this.cfg.projects.find((x) => x.id === id);
    if (!p) {
      // Может быть, проект появился только что (первая сессия в новой папке).
      refreshProjects(this.cfg, true);
      p = this.cfg.projects.find((x) => x.id === id);
    }
    if (!p) throw new HttpError(404, 'projectNotFound', { id });
    return p;
  }

  chat(id: string): Chat {
    const c = this.store.get(id);
    if (!c) throw new HttpError(404, 'chatNotFound');
    return c;
  }

  hookCwd(chat: Chat): string {
    const engine = this.engineOf(chat).id;
    const cwd = engineCwd(this.project(chat.projectId), engine);
    const live = this.live.get(chat.id)?.session.cwd;
    if (engine !== 'codex' || process.platform !== 'win32' || !live || live === cwd) return cwd;
    // Допустимо только другое написание буквы того же диска. Путь из движка
    // не должен давать доступ к настройкам постороннего проекта.
    if (/^[A-Za-z]:[\\/]/.test(cwd) && live[0].toUpperCase() === cwd[0].toUpperCase()
        && live.slice(1) === cwd.slice(1)) return live;
    throw new HttpError(409, 'codexCwdMismatch');
  }

  /** Для движков с hooksTogether. Выбор общий для чатов проекта, открытые сессии узнают о нём сразу. */
  async setHooksOff(chatId: string, off: boolean): Promise<void> {
    const { projectId } = this.chat(chatId);
    const open = [...this.live].filter(([id, live]) => !live.closing && this.store.get(id)?.projectId === projectId);
    await Promise.all(open.map(([, live]) => live.session.setHooksOff?.(off)));
    this.store.setHooksOff(projectId, off);
  }

  setToolPreviews(enabled?: boolean, scope?: ImageScope) {
    const settings = this.store.setToolPreviews(enabled, scope);
    this.emit({ type: 'toolSettings', ...settings });
    return settings;
  }

  isLive(chatId: string): boolean {
    const live = this.live.get(chatId);
    return !!live && !live.closing;
  }

  /** Сколько фоновых задач агента идёт в этом чате. */
  backgroundOf(chatId: string): number {
    const live = this.live.get(chatId);
    return live && !live.closing ? live.background : 0;
  }

  pendingFor(chatId: string): string[] {
    return [...this.pending].filter(([, p]) => p.chatId === chatId).map(([id]) => id);
  }

  /** lang — язык того, кто создаёт чат: на нём заголовок по умолчанию. */
  createChat(projectId: string, title?: string, mode?: PermissionMode, lang: Lang = 'en', engineId?: string): Chat {
    this.project(projectId);
    const engine = this.newChatEngine(engineId);
    const permissionMode = mode ?? this.defaultMode(engine);
    this.assertMode(engine, permissionMode);
    return this.store.create({
      projectId, engine: engine.id, title: title?.trim() || t(lang, 'newChat'), permissionMode, compactWindow: this.lastCompactWindow(engine),
    });
  }

  /** Предел автосжатия, выбранный последним в чатах этого движка: с ним начинаются новые чаты. */
  private lastCompactWindow(engine: Engine): number | undefined {
    const at = (c: Chat) => c.compactWindowAt ?? c.createdAt;
    const [last] = this.store.list(true)
      .filter((c) => (c.engine ?? LEGACY_ENGINE) === engine.id && (c.compactWindow || c.compactWindowAt))
      .sort((a, b) => at(b).localeCompare(at(a)));
    return engine.compactWindows?.find((w) => w === last?.compactWindow);
  }

  steering(chat: Chat) {
    const engine = this.engineOf(chat);
    const steer = chat.messageMode === 'steer' || (!!engine.steerByDefault && !chat.queuePicked);
    return {
      canSteer: !!engine.canSteer,
      messageMode: steer ? 'steer' as const : 'queue' as const,
      steerTarget: this.live.get(chat.id)?.session.steerTarget,
    };
  }

  /** Отправки, которые ещё принимаем: повтор ждёт той же. */
  private sending = new Map<string, Promise<void>>();

  /**
   * Ответ на отправку мог потеряться, и клиент её повторит. Вторым сообщением повтор не станет.
   * lang — язык отправителя: на нём заголовок чата из одной картинки.
   */
  async send(chatId: string, text: string, images: OutgoingImage[] = [], target?: string, lang: Lang = 'en', sending?: Sending): Promise<void> {
    if (!sending) return this.deliver(chatId, text, images, target, lang);
    const key = `${chatId} ${sending.id}`;
    const running = this.sending.get(key);
    if (running) return running;
    if (this.store.wasSent(chatId, sending.id)) return;
    const work = this.deliver(chatId, text, images, target, lang, sending).catch((err) => {
      if (!this.store.wasSent(chatId, sending.id)) throw err;
      // Сообщение уже в ленте, и повтор его не примет: ошибка должна быть видна там же.
      this.store.append(chatId, errorEntry(err));
      this.store.update(chatId, { status: 'error', unread: true });
    }).finally(() => this.sending.delete(key));
    this.sending.set(key, work);
    return work;
  }

  private async deliver(chatId: string, text: string, images: OutgoingImage[], target: string | undefined, lang: Lang, sending?: Sending, relay?: Relay): Promise<void> {
    const written = sending && sending.waitedMs >= LATE_MS ? new Date(Date.now() - sending.waitedMs) : undefined;
    const mark = {
      ...(sending ? { sendId: sending.id } : {}), ...(written ? { sentAt: written.toISOString() } : {}),
      ...(relay ? { to: { id: relay.id, title: relay.title } } : {}),
    };
    // Команду вроде /compact строка о времени испортила бы.
    let words = written && !text.startsWith('/') ? `${text}\n\n[RemoteLLM] The user wrote this message at ${clock(written)}. There was no connection, it was delivered at ${clock(new Date())}.`.trim() : text;
    const chat = this.chat(chatId);
    if (chat.archived) throw new HttpError(409, 'chatArchived');
    // Человек снова в разговоре: счёт писем его агента начинается заново.
    this.mailed.delete(chatId);

    let live = this.live.get(chatId);
    if (target !== undefined) {
      const busy = chat.status === 'working' || chat.status === 'waiting';
      // Не запускать новый ход и не перенаправлять уточнение в очередь при гонке с завершением.
      if (!this.engineOf(chat).canSteer || !live?.session.steer) {
        throw new HttpError(409, 'steerUnavailable');
      }
      if (!busy || live.closing || live.interrupted || live.session.steerTarget !== target) {
        throw new HttpError(409, 'turnChanged');
      }
      const saved = images.map((img) => this.media.save(img.data, img.type));
      if (relay) words = live.session.relay!({ ...relay, text });
      const accepted = await live.session.steer(target, words, images);
      if (!accepted) throw new HttpError(409, 'turnUnavailable');
      live.steered = true;
      if (chat.asked) this.store.update(chatId, { asked: false });
      this.store.append(chatId, { kind: 'user', text, delivery: 'steer', ...mark, ...(saved.length ? { images: saved } : {}) });
      return;
    }
    live = await this.open(chatId);
    if (relay) words = live.session.relay!({ ...relay, text });
    const ids = images.map((img) => this.media.save(img.data, img.type));
    this.hand(live, chat, { kind: 'user', text, ...mark, ...(ids.length ? { images: ids } : {}) }, words, images);
    if (isDefaultTitle(chat.title)) {
      const title = firstWords(text) || (images.length ? t(lang, 'imageTitle') : '');
      if (title) this.store.update(chatId, { title });
      if (oneLine(text)) void this.nameChat(live.session, chatId, title, text);
    }
    this.store.update(chatId, { unread: false }, true);
  }

  // --- Субагенты ---------------------------------------------------------------

  /** Ленты, которые сейчас читаются у движка: новые записи встают после них. */
  private readonly loading = new Map<string, Promise<void>>();

  subagents(chatId: string): Subagent[] {
    const chat = this.chat(chatId);
    const list = this.store.subagents.list(chatId) ?? this.store.subagents.init(chatId, this.earlierSubagents(chat));
    // Процесс агента завершился, а с ним и его субагенты: сервер перезапустили или он упал.
    if (!this.live.has(chatId)) for (const s of list) if (s.status === 'running') this.subagentChanged(chat, { id: s.id, status: 'stopped' });
    return list;
  }

  private subagent(chatId: string, id: string): Subagent {
    const found = this.subagents(chatId).find((s) => s.id === id);
    if (!found) throw new HttpError(404, 'subagentNotFound');
    return found;
  }

  /** Субагенты, которые работали до того, как сервер начал вести ленты: их id остались в ленте чата. */
  private earlierSubagents(chat: Chat): Subagent[] {
    if (!this.engineOf(chat).loadSubagent) return [];
    const calls = new Map<string, Extract<StoredEntry, { kind: 'tool_use' }>>();
    const found = new Map<string, Subagent>();
    for (const e of this.store.entries(chat.id)) {
      if (e.kind === 'tool_use' && (e.name === 'Agent' || e.name === 'Task')) calls.set(e.toolUseId, e);
      const id = e.kind === 'tool_result' && !e.isError && /\bagentId: ([\w-]{1,100})/.exec(e.preview)?.[1];
      const call = id && calls.get(e.toolUseId);
      if (call) found.set(id, { id, title: call.summary, toolUseId: call.toolUseId, status: 'done', startedAt: call.at, old: true });
    }
    return [...found.values()];
  }

  /** Прочитать у движка ленту, которой у нас ещё нет. */
  private loadSubagent(chat: Chat, sub: Subagent): Promise<void> {
    const feed = subagentFeed(chat.id, sub.id);
    let work = this.loading.get(feed);
    if (work) return work;
    work = (async () => {
      const cwd = engineCwd(this.project(chat.projectId), this.engineOf(chat).id);
      const entries = await this.engineOf(chat).loadSubagent?.(cwd, chat.sessionId, sub.id);
      if (!entries) throw new HttpError(404, 'subagentLost');
      // Время записей движок не сообщает, и приложение его не покажет.
      for (const e of entries) this.store.subagents.append(chat.id, sub.id, this.fromChat(chat, e), '');
      this.putSubagent(chat.id, { ...this.subagent(chat.id, sub.id), old: undefined });
    })().finally(() => this.loading.delete(feed));
    this.loading.set(feed, work);
    return work;
  }

  /** В ленте субагента слова user говорит агент чата, а не человек: показываем их как письмо от него. */
  private fromChat(chat: Chat, entry: Entry): Entry {
    return entry.kind === 'user' && !entry.relay ? { ...entry, peer: { chatId: chat.id, title: chat.title, agent: this.engineOf(chat).agentName } } : entry;
  }

  private putSubagent(chatId: string, subagent: Subagent): void {
    this.store.subagents.put(chatId, subagent);
    this.emit({ type: 'subagent', chatId, subagent });
  }

  private subagentEntry(chat: Chat, id: string, entry: Entry): void {
    const sub = this.subagents(chat.id).find((s) => s.id === id);
    if (!sub) return;
    const add = () => void this.store.subagents.append(chat.id, id, this.fromChat(chat, entry));
    const loading = this.loading.get(subagentFeed(chat.id, id));
    if (loading) void loading.then(add, add);
    else add();
    if (entry.kind === 'tool_use' && sub.status === 'running') {
      this.putSubagent(chat.id, { ...sub, last: { name: entry.name, summary: entry.summary } });
    }
  }

  private subagentChanged(chat: Chat, change: Parameters<SessionEvents['subagent']>[0]): void {
    const { id, status } = change;
    const list = this.store.subagents.list(chat.id) ?? this.subagents(chat.id);
    const known = list.find((s) => s.id === id);
    const now = new Date().toISOString();
    if (status === 'running') {
      if (known?.old) void this.loadSubagent(chat, known).catch(() => undefined);
      this.putSubagent(chat.id, {
        id, status, startedAt: now, title: known?.title ?? change.title ?? '', toolUseId: known?.toolUseId ?? change.toolUseId,
        ...(known?.old ? { old: true } : {}),
      });
      if (!known && change.task) this.subagentEntry(chat, id, { kind: 'user', text: change.task });
      return;
    }
    // Команда или другая фоновая задача, либо о конце работы уже сказано.
    if (known?.status !== 'running') return;
    const locked = status === 'stopped' && !!this.live.get(chat.id)?.stopped.delete(id);
    this.putSubagent(chat.id, { ...known, status, endedAt: now, last: undefined, fresh: true, ...(locked ? { locked } : {}) });
    this.subagentEntry(chat, id, status === 'stopped' && !locked ? notice('subagentEnded') : {
      kind: 'result', ok: status !== 'failed', ...(locked ? { stopped: true } : {}), subtype: status,
      durationMs: change.durationMs ?? Date.parse(now) - Date.parse(known.startedAt), numTurns: change.steps ?? 0,
    });
  }

  async subagentPage(chatId: string, id: string, query: PageQuery): Promise<StoredEntry[]> {
    const sub = this.subagent(chatId, id);
    if (sub.old) await this.loadSubagent(this.chat(chatId), sub);
    return this.store.subagents.page(chatId, id, query);
  }

  /** Человек открыл список: о закончивших он теперь знает. */
  subagentsSeen(chatId: string): void {
    for (const s of this.subagents(chatId)) if (s.fresh) this.putSubagent(chatId, { ...s, fresh: undefined });
  }

  /** Написать субагенту. Передаёт сообщение агент чата; если он занят, прочитает его после текущего шага. */
  async tellSubagent(chatId: string, id: string, text: string, lang: Lang = 'en'): Promise<void> {
    const chat = this.chat(chatId);
    const { title, locked } = this.subagent(chatId, id);
    if (locked) throw new HttpError(409, 'subagentLocked');
    if (!this.engineOf(chat).loadSubagent) throw new HttpError(409, 'subagentUnsupported');
    const relay: Relay = { relay: randomUUID(), id, title };
    const live = this.live.get(chatId);
    const busy = chat.status === 'working' || chat.status === 'waiting';
    const target = busy && live && !live.closing && !live.interrupted ? live.session.steerTarget : undefined;
    const send = (steer?: string) => this.deliver(chatId, text, [], steer, lang, undefined, relay);
    // Ход мог закончиться, пока сообщение шло: тогда оно начнёт новый.
    await send(target).catch((err) => {
      if (target && err instanceof HttpError && err.status === 409) return send();
      throw err;
    });
    this.subagentEntry(chat, id, { kind: 'user', text, relay: relay.relay });
  }

  async stopSubagent(chatId: string, id: string): Promise<void> {
    const live = this.live.get(chatId);
    if (this.subagent(chatId, id).status !== 'running' || !live || live.closing || !live.session.stopSubagent) {
      throw new HttpError(409, 'subagentNotRunning');
    }
    live.stopped.add(id);
    try {
      await live.session.stopSubagent(id);
    } catch (err) {
      live.stopped.delete(id);
      throw err;
    }
  }

  /** Живая сессия чата: прежняя, а если её нет — новая. */
  private async open(chatId: string, waitMs = SEND_WAIT_MS, check?: () => void): Promise<Live> {
    let live = this.live.get(chatId);
    if (live?.closing) {
      // Не оставляем отправку в фоне после отказа. До этой точки ни текст,
      // ни вложения ещё не записаны.
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          live.session.done.catch(() => undefined),
          new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      live = this.live.get(chatId);
      if (live?.closing) throw new HttpError(503, 'sessionClosing'); // временно: приложение повторит само
      if (this.chat(chatId).archived) throw new HttpError(409, 'chatArchived');
    }
    if (this.stopping) throw new LocalizedError('sessionClosed');
    check?.();
    return live ?? this.start(this.chat(chatId));
  }

  /** Запись в ленту и сообщение агенту: своим ходом сейчас или после текущего. */
  private hand(live: Live, chat: Chat, entry: Extract<Entry, { kind: 'user' }>, text: string, images: OutgoingImage[] = [], messageId?: string): void {
    clearTimeout(live.idleTimer);
    const busy = chat.status === 'working' || chat.status === 'waiting';
    if (!live.turn) live.interrupted = false; // и при запросе фоновой задачи: прежний «Стоп» не об этом ходе
    live.turn = true;
    const asked = !!entry.peer && (busy ? chat.asked : chat.asks);
    this.store.append(chat.id, busy ? { ...entry, delivery: 'queue' } : entry);
    if (busy && this.restartsForSettings(chat, live)) (live.backlog ??= []).push({ text, images, messageId });
    else live.session.send(text, images, messageId);
    // Новое сообщение не отвечает на открытый запрос разрешения: агент всё ещё ждёт тебя.
    this.store.update(chat.id, { status: this.pendingFor(chat.id).length ? 'waiting' : 'working', asked }, true);
  }

  /** Включить или выключить переписку агентов. Инструменты даёт запуск сессии, поэтому свободные переоткроем сразу, занятые — после работы. */
  setAgentMail(enabled: boolean) {
    const changed = enabled !== this.store.toolSettings().agentMail;
    const settings = this.store.setAgentMail(enabled);
    this.emit({ type: 'toolSettings', ...settings });
    if (changed) for (const live of this.live.values()) this.reopen(live);
    return settings;
  }

  /** Применить то, что агент узнаёт при запуске: свободную сессию закрываем сразу, занятую — после работы. */
  private reopen(live: Live): void {
    if (live.closing) return;
    live.restart = true;
    if (!live.turn && !live.background) this.close(live);
  }

  private mailChat(chat: Chat, ownProject = chat.projectId): MailChat {
    const live = this.live.get(chat.id);
    return {
      id: chat.id, title: chat.title, agent: this.engineOf(chat).agentName, last_active: chat.updatedAt,
      // Остановка занимает время. Увидев working, отправитель решил бы, что агент ещё работает над письмом.
      status: live?.turn && live.interrupted ? 'stopping' : chat.status,
      project: this.cfg.projects.find((p) => p.id === chat.projectId)?.name ?? chat.projectId, same_project: chat.projectId === ownProject,
    };
  }

  /** Сессия для письма. Пока ждём, человек мог выключить переписку, и тогда ничего не запускаем. */
  private async openForMail(chatId: string, check?: () => void): Promise<Live> {
    this.mailing.set(chatId, this.mailWaiting(chatId) + 1);
    try {
      return await this.open(chatId, MAIL_WAIT_MS, () => {
        if (!this.mailOn) throw new Error('the user has switched off messages between agents');
        check?.();
      });
    } finally {
      const left = this.mailWaiting(chatId) - 1;
      if (left) this.mailing.set(chatId, left);
      else this.mailing.delete(chatId);
    }
  }

  /** Сколько писем ждёт этот чат. Перезапуск сервера оборвал бы и их. */
  mailWaiting(chatId: string): number {
    return this.mailing.get(chatId) ?? 0;
  }

  get mailOn(): boolean {
    return this.store.toolSettings().agentMail;
  }

  mailChats(chatId: string): MailChat[] {
    const { projectId } = this.chat(chatId);
    // Список уже отсортирован по времени, сортировка сохраняет этот порядок внутри проекта.
    return this.store.list(false).filter((c) => c.id !== chatId).map((c) => this.mailChat(c, projectId))
      .sort((a, b) => Number(b.same_project) - Number(a.same_project));
  }

  /** Собеседник, каким его видит человек в чате seenIn. */
  private peer(chat: Chat, seenIn: Chat): Peer {
    const { title, agent, project, same_project } = this.mailChat(chat, seenIn.projectId);
    return { chatId: chat.id, title, agent, ...(same_project ? {} : { project }) };
  }

  /** Агент чата from пишет агенту чата to. Права у каждого свои, согласие человека сообщение не заменяет. */
  async mailSend(from: string, to: string, text: string): Promise<void> {
    const [sender, chat] = [this.chat(from), this.chat(to)];
    if (chat.archived) throw new HttpError(409, 'chatArchived');
    const mailed = this.mailed.get(from) ?? { sent: 0 };
    this.mailed.set(from, mailed);
    if (mailed.sent >= MAIL_LIMIT) {
      if (!mailed.told) this.store.append(from, notice('mailLimit', { count: MAIL_LIMIT }));
      mailed.told = true;
      throw new Error(`the limit of ${MAIL_LIMIT} messages to other agents without a word from the user is reached. Tell the user what is left to do: the count starts again when the user writes in this chat`);
    }
    // Считаем до доставки: несколько писем сразу не обойдут предел. Недоставленное в счёт не идёт.
    mailed.sent++;
    try {
      const at = new Date();
      const stops = this.stops.get(from);
      const live = await this.openForMail(to, () => {
        if (this.stops.get(from) !== stops || this.live.get(from)?.interrupted || sender.archived) throw new Error('the user stopped this chat');
      });
      const id = randomUUID();
      live.letters.set(id, from);
      this.hand(live, chat, { kind: 'user', text, peer: this.peer(sender, chat) }, letter(this.mailChat(sender), text, at), [], id);
      this.store.append(from, { kind: 'assistant', text, peer: this.peer(chat, sender) });
    } catch (err) {
      mailed.sent--;
      throw err;
    }
  }

  /**
   * Вернуть отправителю ответ. На ответ ответа не ждём, поэтому обмен заканчивается сам.
   * В чатах видно только то, что письмо или ответ ушли и пришли: если ответа не будет, не говорим никому.
   */
  private async mailReply(to: string, from: string, answer: { text: string; seqs: number[] }): Promise<void> {
    if (this.stopping || !this.mailOn) return;
    const at = new Date();
    const [chat, sender] = [this.store.get(to), this.store.get(from)];
    if (!chat || chat.archived || !sender) return;
    try {
      const who = this.mailChat(sender);
      const live = await this.openForMail(to);
      this.hand(live, chat, { kind: 'user', text: answer.text, peer: { ...this.peer(sender, chat), reply: true } }, reply(who, answer.text, at));
      // Человек в чате ответившего видит, что ушло и кому.
      this.store.append(from, { kind: 'replied', seqs: answer.seqs, peer: this.peer(chat, sender) });
    } catch (err) {
      console.error(`[mail] reply not delivered: ${inLang(errorTexts(err), 'en')}`);
    }
  }

  async interrupt(chatId: string): Promise<boolean> {
    this.chat(chatId);
    for (const id of this.pendingFor(chatId)) {
      this.finishPending(id, { decision: 'deny', always: false, message: 'The user stopped the run', interrupt: true }, 'deny');
    }
    const live = this.live.get(chatId);
    if (!live) return false;
    live.backlog = [];
    if (live.closing) return false;
    live.interrupted = true;
    this.stops.set(chatId, (this.stops.get(chatId) ?? 0) + 1);
    // Ответы, которых ждал остановленный агент, снова запустили бы его.
    for (const other of this.live.values()) for (const [id, from] of other.letters) if (from === chatId) other.letters.delete(id);
    // Остановленный на письма уже не ответит.
    live.letters.clear();
    await live.session.interrupt();
    return true;
  }

  answer(
    chatId: string,
    requestId: string,
    decision: 'allow' | 'deny',
    always: boolean,
    message?: string,
    answers?: Record<string, string>,
  ): void {
    const p = this.pending.get(requestId);
    if (!p || p.chatId !== chatId) throw new HttpError(404, 'requestNotFound');
    if (p.questions && decision === 'allow') {
      // Ответить — значит ответить на каждый вопрос, и только на них.
      const given = answers ?? {};
      const extra = Object.keys(given).filter((q) => !p.questions!.includes(q));
      if (extra.length) throw new HttpError(400, 'answerUnknownQuestion');
      for (const q of p.questions) {
        const a = given[q]?.trim();
        if (!a) throw new HttpError(400, 'answerMissing', { q });
        if (a.length > ANSWER_MAX) throw new HttpError(400, 'answerTooLong', { max: ANSWER_MAX });
      }
      const clean = Object.fromEntries(p.questions.map((q) => [q, given[q].trim()]));
      this.finishPending(requestId, { decision, always: false, answers: clean }, decision);
      return;
    }
    // «Всегда» к вопросам не относится: следующий вопрос будет другим.
    this.finishPending(requestId, { decision, always: decision === 'allow' && always && !p.questions, message }, decision);
  }

  /** Что меняется, на каждом языке; пустые строки — ничего. */
  private describeSettings(chat: Chat, next: NonNullable<Chat['nextSettings']>): Texts {
    const labels = {
      default: 'modeNameDefault', plan: 'modeNamePlan', acceptEdits: 'modeNameAcceptEdits', auto: 'modeNameAuto', dontAsk: 'modeNameDontAsk',
    } as const;
    return textsOf((lang) => {
      const parts: string[] = [];
      if (next.mode) {
        const m = next.mode;
        // У движка свои названия режимов (у Codex «Чтение с запросами» и т. п.) — те же, что в меню.
        const own = this.engineOf(chat).modeDescriptions?.find((d) => d.id === m.permissionMode)?.title;
        const name = m.fullAccess ? t(lang, 'modeAutoFull') : m.fullAuto ? t(lang, 'modeAutoProject')
          : own !== undefined ? inLang(own, lang) : t(lang, labels[m.permissionMode]);
        parts.push(t(lang, 'settingMode', { name }));
      }
      if (next.model !== undefined) parts.push(t(lang, 'settingModel', { model: next.model ?? t(lang, 'settingDefault') }));
      if (next.fast !== undefined) parts.push(t(lang, next.fast ? 'settingFast' : 'settingNormalSpeed'));
      if (next.effort !== undefined) parts.push(t(lang, 'settingEffort', { effort: next.effort ?? t(lang, 'settingDefault') }));
      return parts.join(' · ');
    });
  }

  /** Отложенные настройки применяются перезапуском сессии (нет configureNextTurn). */
  private restartsForSettings(chat: Chat, live: Live): boolean {
    return !!this.engineOf(chat).settingsBetweenTurns && !live.session.configureNextTurn;
  }

  /**
   * Во время хода откладываем смену режима, модели и усилия — но только у движков,
   * которые применяют настройки между ходами (settingsBetweenTurns, Codex).
   * Claude меняет их прямо в работающей сессии, у него всё применяется сразу.
   */
  private defer(chat: Chat, change: NonNullable<Chat['nextSettings']>): boolean {
    if (chat.status !== 'working' && chat.status !== 'waiting') return false;
    if (!this.engineOf(chat).settingsBetweenTurns) return false;
    const next = { ...chat.nextSettings, ...change };
    if (next.mode && next.mode.permissionMode === chat.permissionMode &&
        next.mode.fullAuto === !!chat.fullAuto && next.mode.fullAccess === !!chat.fullAccess) delete next.mode;
    if (next.model === (chat.modelChoice ?? null)) delete next.model;
    if (next.fast === chat.fast) delete next.fast;
    if (next.effort === (chat.effort ?? null)) delete next.effort;
    const text = this.describeSettings(chat, next);
    if (JSON.stringify(next) === JSON.stringify(chat.nextSettings ?? {})) return true;
    this.store.update(chat.id, { nextSettings: text.en ? next : undefined });
    const live = this.live.get(chat.id);
    if (live?.session.opening) {
      this.applyDeferred(chat, live);
      return true;
    }
    this.store.append(chat.id, text.en ? notice('queuedSettings', { settings: text }) : notice('queuedCancelled'));
    if (change.mode) {
      const { permissionMode, fullAuto, fullAccess } = { ...chat, ...next.mode };
      live?.session.nextRights?.({ permissionMode, fullAuto, fullAccess });
    }
    return true;
  }

  private applyDeferred(chat: Chat, live: Live): void {
    const next = chat.nextSettings;
    if (!next) return;
    const patch = {
      ...next.mode,
      ...(next.model !== undefined ? { modelChoice: next.model ?? undefined } : {}),
      ...(next.fast !== undefined ? { fast: next.fast } : {}),
      ...(next.effort !== undefined ? { effort: next.effort ?? undefined } : {}),
    };
    const selected = { ...chat, ...patch };
    if (live.session.configureNextTurn) {
      live.session.configureNextTurn({
        permissionMode: selected.permissionMode, fullAuto: selected.fullAuto, fullAccess: selected.fullAccess,
        model: selected.modelChoice, effort: selected.effort, fast: selected.fast,
      });
      if (next.mode) live.reopen = true;
    } else {
      live.resumeBacklog = !!live.backlog?.length;
      this.close(live);
    }
    this.store.update(chat.id, { ...patch, nextSettings: undefined });
    this.store.append(chat.id, notice('appliedSettings', { settings: this.describeSettings(chat, next) }));
  }

  private checkAutoChange(chat: Chat): void {
    const live = this.live.get(chat.id);
    if (live && !live.closing) this.close(live);
  }

  enableFullAuto(chatId: string, projectId: string, engineId: string, fullAccess = false): Chat {
    const chat = this.chat(chatId);
    const engine = this.engineOf(chat);
    if (chat.archived || chat.projectId !== projectId || engine.id !== engineId || !engine.canFullAuto) {
      throw new HttpError(409, 'autoUnavailable');
    }
    if (fullAccess && !engine.canFullAccess) throw new HttpError(409, 'fullAccessUnsupported');
    if (this.defer(chat, { mode: { permissionMode: chat.permissionMode, fullAuto: true, fullAccess } })) return chat;
    if (chat.fullAuto && !!chat.fullAccess === fullAccess) return chat;
    this.checkAutoChange(chat);
    this.store.append(chat.id, notice(fullAccess ? 'autoFullOn' : 'autoProjectOn'));
    return this.store.update(chat.id, { fullAuto: true, fullAccess });
  }

  async setPermissionMode(chatId: string, mode: PermissionMode): Promise<void> {
    const chat = this.chat(chatId);
    this.assertMode(this.engineOf(chat), mode);
    if (this.defer(chat, { mode: { permissionMode: mode, fullAuto: false, fullAccess: false } })) return;
    if (chat.fullAuto) {
      this.checkAutoChange(chat);
      this.store.append(chat.id, notice('autoOff'));
    }
    const previous = chat.permissionMode;
    this.store.update(chatId, { permissionMode: mode, fullAuto: false, fullAccess: false });
    const live = this.live.get(chatId);
    if (!live || live.closing) return;
    // Codex узнаёт новый режим с нашим следующим ходом. Чужой (codex queue) может начаться раньше
    // и пошёл бы со старыми правами, поэтому свободную сессию закрываем: она откроется уже с новыми.
    if (this.engineOf(chat).settingsBetweenTurns && mode !== previous) this.close(live);
    else await live.session.setPermissionMode(mode);
  }

  /** Выбрать модель (значение из models()); undefined — модель по умолчанию. */
  async setModel(chatId: string, model: string | undefined, fast?: boolean): Promise<void> {
    const chat = this.chat(chatId);
    const engine = this.engineOf(chat);
    if (fast !== undefined && engine.id !== 'codex') throw new HttpError(400, 'fastCodexOnly');
    const known = model || fast
      ? (await this.modelsOf(engine)).find(m => m.value === (model ?? 'default'))
      : undefined;
    if (model && !known) throw new HttpError(400, 'modelUnavailable', { model });
    if (fast && !known?.supportsFast) throw new HttpError(400, 'modelNoFast');
    // Старый клиент при смене модели не должен переносить Fast на другую модель.
    const previous = chat.nextSettings?.fast ?? chat.fast;
    const selected = chat.nextSettings?.model === undefined ? chat.modelChoice : chat.nextSettings.model ?? undefined;
    const speed = fast ?? (previous && model !== selected ? false : previous);
    const patch = speed === undefined ? {} : { fast: speed };
    if (this.defer(chat, { model: model ?? null, ...patch })) return;
    const live = this.live.get(chatId);
    if (live && !live.closing) await live.session.setModel(model, speed);
    this.store.update(chatId, { modelChoice: model, ...patch, ...(model && known?.resolvedModel ? { model: known.resolvedModel } : {}) });
  }

  /** Усилие (effort); undefined — по умолчанию для модели. */
  async setEffort(chatId: string, effort: EffortLevel | undefined): Promise<void> {
    const engine = this.engineOf(this.chat(chatId));
    if (effort && (!EFFORT_LEVELS.includes(effort) || (effort === 'persistent' && engine.id !== 'codex'))) {
      throw new HttpError(400, 'effortUnsupported', { effort });
    }
    if (this.defer(this.chat(chatId), { effort: effort ?? null })) return;
    const live = this.live.get(chatId);
    if (live && !live.closing) await live.session.setEffort(effort);
    this.store.update(chatId, { effort });
  }

  /** Окно автосжатия (одно из compactWindows движка); undefined — как настроен агент на компьютере. */
  setCompactWindow(chatId: string, window: number | undefined): void {
    const chat = this.chat(chatId);
    if (window !== undefined && !this.engineOf(chat).compactWindows?.includes(window)) throw new HttpError(400, 'compactWindowUnavailable');
    const same = window === chat.compactWindow;
    this.store.update(chatId, { compactWindow: window, compactWindowAt: new Date().toISOString() });
    if (same) return;
    const live = this.live.get(chatId);
    if (live) this.reopen(live);
  }

  /** Навыки зависят и от движка чата, и от папки проекта. */
  async skills(chatId: string) {
    const chat = this.chat(chatId);
    const engine = this.engineOf(chat);
    const cwd = engineCwd(this.project(chat.projectId), engine.id);
    const skills = await engine.skills?.(cwd) ?? [];
    const seen = new Set<string>();
    return skills.filter(({ name }) => {
      if (!/^[\p{L}\p{N}_.:-]+$/u.test(name) || seen.has(name)) return false;
      seen.add(name);
      return true;
    }).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** В истории могут быть чаты разных движков. */
  models(chatId?: string, engineId?: string): Promise<ModelView[]> {
    return this.modelsOf(chatId ? this.engineOf(this.chat(chatId)) : this.newChatEngine(engineId));
  }

  /** Кешируем на час: список моделей спрашивать дорого (может понадобиться запуск процесса). */
  private modelsOf(engine: Engine): Promise<ModelView[]> {
    const cached = this.modelsCache.get(engine.id);
    if (cached && Date.now() - cached.at < MODELS_TTL_MS) return cached.list;
    const list = engine.models().catch((err) => {
      this.modelsCache.delete(engine.id);
      throw err;
    });
    this.modelsCache.set(engine.id, { at: Date.now(), list });
    return list;
  }

  /**
   * Заполненность контекста. У активного чата — подробно (если движок умеет);
   * у закрытого — итог после последнего хода.
   */
  async contextUsage(chatId: string): Promise<({ live: true } & Omit<ContextDetail, 'summary'> & { summary: ContextSummary }) | { live: false; summary: ContextSummary | null }> {
    const chat = this.chat(chatId);
    const live = this.live.get(chatId);
    if (!live || live.closing || !live.session.contextUsage) return { live: false, summary: chat.context ?? null };
    const detail = await live.session.contextUsage();
    this.store.update(chatId, { context: detail.summary });
    return { live: true, ...detail };
  }

  /** Картинка с диска для показа в чате: путь — абсолютный или от папки проекта. */
  imageFile(chatId: string, requested: string): ImageFile {
    const project = this.project(this.chat(chatId).projectId);
    const roots = [...this.cfg.projects.map((p) => p.path), ...this.cfg.imageRoots];
    return readImageFile(requested, project.path, roots);
  }

  async archive(chatId: string, archived: boolean): Promise<void> {
    this.chat(chatId);
    if (archived) {
      const live = this.live.get(chatId);
      if (live) this.close(live);
    }
    this.store.update(chatId, { archived });
  }

  /** Сессии в папке проекта, начатые на компьютере (выбранным движком). */
  async projectSessions(projectId: string, engineId?: string) {
    const project = this.project(projectId);
    const engine = this.newChatEngine(engineId);
    if (!engine.listSessions) return [];
    const sessions = await engine.listSessions(engineCwd(project, engine.id));
    return sessions.map((s) => ({ ...s, chatId: this.store.findBySession(s.sessionId)?.id ?? null }));
  }

  /** lang — язык того, кто импортирует: на нём заголовок, если у сессии своего нет. */
  async importSession(projectId: string, sessionId: string, lang: Lang = 'en', engineId?: string): Promise<Chat> {
    const project = this.project(projectId);
    const existing = this.store.findBySession(sessionId);
    if (existing) return existing;

    const engine = this.newChatEngine(engineId);
    if (!engine.loadSession) throw new HttpError(501, 'importUnsupported', { engine: engine.displayName });
    const session = await engine.loadSession(engineCwd(project, engine.id), sessionId, IMPORT_HISTORY_LIMIT);
    if (!session) throw new HttpError(404, 'sessionNotFound');
    // Пока грузилась история, эту же сессию мог импортировать другой запрос (двойное нажатие,
    // второе устройство). Хранилище синхронное, так что после этой проверки чат создаст только один.
    const imported = this.store.findBySession(sessionId);
    if (imported) return imported;

    const chat = this.store.create({
      projectId,
      engine: engine.id,
      title: inLang(session.title, lang).slice(0, 80),
      permissionMode: this.defaultMode(engine),
      sessionId,
      started: true,
    });
    for (const e of session.entries) this.store.append(chat.id, e);
    this.store.append(chat.id, notice('imported'));
    return chat;
  }

  shutdown(): void {
    this.stopping = true;
    for (const id of [...this.pending.keys()]) {
      this.finishPending(id, { decision: 'deny', always: false, message: 'The server is stopping' }, 'cancelled');
    }
    for (const live of this.live.values()) this.close(live, 0);
  }

  // ---------------------------------------------------------------------------

  private assertMode(engine: Engine, mode: PermissionMode): void {
    if (!engine.permissionModes.includes(mode)) throw new HttpError(400, 'modeUnavailable', { mode, engine: engine.displayName });
  }

  /** Название по смыслу придумывает сам агент, пока отвечает. Не вышло — остаются первые слова. */
  private async nameChat(session: EngineSession, chatId: string, before: string, text: string): Promise<void> {
    const answer: unknown = await session.title?.(text.slice(0, 4000)).catch(() => undefined);
    // Модель может ответить не строкой, особенно своя модель в Codex.
    const title = typeof answer === 'string' ? oneLine(answer) : '';
    // Пока агент думал, человек мог назвать чат сам.
    if (title && this.store.get(chatId)?.title === before) this.store.update(chatId, { title });
  }

  private start(chat: Chat): Live {
    const project = this.project(chat.projectId);
    const engine = this.engineOf(chat);
    if (chat.fullAuto && !engine.canFullAuto) throw new HttpError(409, 'chooseRegularMode');
    if (chat.fullAccess && (!chat.fullAuto || !engine.canFullAccess)) throw new HttpError(409, 'recheckAccessMode');
    const chatId = chat.id;
    // Сервер мог упасть вместе с субагентами: пока процесса нет, видно, что они уже не работают.
    if (this.store.subagents.list(chatId)) this.subagents(chatId);
    const live = { closing: false, turn: false, background: 0, letters: new Map(), said: [], stopped: new Set() } as unknown as Live;

    // seq задаёт порядок записи в журнал, ответ начинается раньше, при первой дельте.
    let startedAfterSeq: number | undefined;
    const events: SessionEvents = {
      started: (info) =>
        this.store.update(chatId, {
          sessionId: info.sessionId,
          started: true,
          ...(info.model ? { model: info.model } : {}),
          ...(info.apiKeySource ? { apiKeySource: info.apiKeySource } : {}),
          ...(info.auth ? {
            auth: inLang(info.auth, 'en'),
            l10n: mergeL10n(dropL10n(this.store.get(chatId)?.l10n, ['auth']), l10nOf({ auth: info.auth })),
          } : {}),
        }),
      entry: (entry) => {
        const { seq } = this.store.append(chatId, entry.kind === 'assistant' && startedAfterSeq !== undefined ? { ...entry, startedAfterSeq } : entry);
        if (entry.kind === 'assistant') live.said.push({ seq, text: entry.text });
        if (entry.kind === 'assistant' || entry.kind === 'error' || entry.kind === 'result') startedAfterSeq = undefined;
      },
      delta: (text) => {
        if (!text) return;
        startedAfterSeq ??= chat.lastSeq;
        this.emit({ type: 'delta', chatId, text, startedAfterSeq });
      },
      activity: (status) => this.emit({ type: 'activity', chatId, status }),
      model: (model) => {
        if (model !== this.store.get(chatId)?.model) this.store.update(chatId, { model });
      },
      ask: (request, signal) => {
        if (!chat.fullAuto) return this.ask(chatId, request, signal);
        this.store.append(chatId, notice('autoDenied'));
        return Promise.resolve({ decision: 'deny', always: false });
      },
      turnStart: () => {
        if (this.live.get(chatId) !== live || live.closing) return;
        clearTimeout(live.idleTimer);
        if (!live.turn) live.interrupted = false;
        live.turn = true;
        const status = this.store.get(chatId)?.status;
        if (status === 'idle' || status === 'error') this.store.update(chatId, { status: 'working' });
      },
      messageRead: () => {
        live.said = [];
      },
      turnDropped: () => {
        if (this.live.get(chatId) !== live || live.closing) return;
        live.turn = false;
        if (this.store.get(chatId)?.status === 'working') this.store.update(chatId, { status: 'idle' });
        this.armIdle(live);
      },
      background: (count) => {
        if (this.live.get(chatId) !== live || live.closing || live.background === count) return;
        live.background = count;
        this.store.update(chatId, {}); // приложение показывает фоновую работу
        if (!live.turn) this.armIdle(live);
      },
      subagent: (change) => this.subagentChanged(chat, change),
      subagentEntry: (id, entry) => this.subagentEntry(chat, id, entry),
      relayed: (id, relay, ok) => this.subagentEntry(chat, id, { kind: 'relayed', relay, ok }),
      turnEnd: (r, queued) => {
        startedAfterSeq = undefined;
        if (this.live.get(chatId) !== live) return;
        const stopped = !!live.interrupted;
        live.interrupted = false;
        const { steered, said } = live;
        const last = steered ? said : said.slice(-1);
        const answer = last.map((e) => e.text).join('\n\n').trim();
        live.said = [];
        live.steered = false;
        const ok = r.ok || stopped;
        const prior = this.store.get(chatId)?.costUsd;
        const total = r.totalCostUsd ?? (r.costUsd === undefined ? prior : (prior ?? 0) + r.costUsd);
        this.applyDeferred(chat, live);
        const errors = r.errors?.length && !stopped ? r.errors : undefined;
        const l10n = errors && l10nOf(Object.fromEntries(errors.map((e, i) => [`errors.${i}`, e])));
        this.store.append(chatId, {
          kind: 'result',
          ok,
          ...(stopped ? { stopped: true } : {}),
          subtype: r.subtype,
          costUsd: r.costUsd,
          durationMs: r.durationMs,
          numTurns: r.numTurns,
          ...(errors ? { errors: errors.map((e) => inLang(e, 'en')) } : {}),
          ...(l10n ? { l10n } : {}),
        });
        const more = queued || !!live.backlog?.length;
        live.turn = more;
        // Вопрос в конце ответа на письмо обращён к агенту, если человек в разговор не вступал. Его самого ждёт тот, что был до письма.
        const { asks, asked: open } = this.store.get(chatId) ?? {};
        const question = r.messageId && !steered ? { asks: !!open } : { asked: asks };
        // Фоновая субсессия могла спросить разрешение: её запрос переживает конец хода.
        const rest = !ok ? 'error' : this.pendingFor(chatId).length ? 'waiting' : 'idle';
        this.store.update(chatId, { status: more ? 'working' : rest, unread: !more, costUsd: total, ...question });
        if (!more && !live.closing) this.armIdle(live);
        if (!live.closing && live.backlog?.length) {
          const next = live.backlog.shift()!;
          live.session.send(next.text, next.images, next.messageId);
        }
        const asker = r.messageId && live.letters.get(r.messageId);
        if (!asker) return;
        live.letters.delete(r.messageId!);
        if (!stopped && r.ok && answer) void this.mailReply(asker, chatId, { text: answer, seqs: last.map((e) => e.seq) });
      },
      context: (summary) => {
        if (this.store.get(chatId)) this.store.update(chatId, { context: summary });
      },
      log: (line) => console.error(`[${engine.id} ${chatId.slice(0, 8)}] ${line}`),
    };

    live.session = engine.start({
      chatId,
      ...(this.store.toolSettings().agentMail ? { mail: mailAccess(this.cfg, chatId) } : {}),
      cwd: engineCwd(project, engine.id),
      sessionId: chat.sessionId,
      resume: chat.started,
      permissionMode: chat.permissionMode,
      fullAuto: chat.fullAuto,
      fullAccess: chat.fullAuto === true && chat.fullAccess === true,
      ...(chat.modelChoice ? { model: chat.modelChoice } : {}),
      ...(chat.effort ? { effort: chat.effort } : {}),
      ...(chat.fast !== undefined ? { fast: chat.fast } : {}),
      ...(chat.hooksOff && engine.hooksTogether ? { hooksOff: true } : {}),
      ...(chat.compactWindow ? { compactWindow: chat.compactWindow } : {}),
      ...(chat.costUsd ? { costUsd: chat.costUsd } : {}),
      events,
    });
    this.live.set(chatId, live);
    void live.session.done.then(
      () => this.ended(chatId, live),
      (err) => this.ended(chatId, live, err),
    );
    return live;
  }

  /** Процесс движка вышел — сам, после close() или упав. */
  private ended(chatId: string, live: Live, err?: unknown): void {
    clearTimeout(live.idleTimer);
    if (this.live.get(chatId) !== live) return;
    this.live.delete(chatId);
    if (!this.store.get(chatId)) return;
    if (this.store.subagents.list(chatId)) this.subagents(chatId); // его субагенты остановились вместе с ним
    if (this.store.get(chatId)?.nextSettings) {
      this.store.update(chatId, { nextSettings: undefined });
      this.store.append(chatId, notice('sessionClosedSettings'));
    }
    if (err !== undefined && !live.closing) {
      this.store.append(chatId, errorEntry(err));
      this.store.update(chatId, { status: 'error', ...openQuestion(this.store.get(chatId)!), unread: true });
    }
    for (const id of this.pendingFor(chatId)) {
      this.finishPending(id, { decision: 'deny', always: false, message: 'The session ended' }, 'cancelled');
    }
    const chat = this.store.get(chatId);
    if (chat && !chat.archived && live.resumeBacklog && live.backlog?.length) {
      try {
        const next = live.backlog.shift()!;
        const replacement = this.start(chat);
        replacement.backlog = live.backlog;
        replacement.letters = live.letters;
        replacement.turn = true;
        replacement.session.send(next.text, next.images, next.messageId);
        return;
      } catch (error) {
        this.store.append(chatId, errorEntry(error));
        this.store.update(chatId, { status: 'error', unread: true });
        return;
      }
    }
    if (chat && (chat.status === 'working' || chat.status === 'waiting')) {
      if (!live.closing) this.store.append(chatId, notice('agentDiedMidTurn', undefined, 'interrupted'));
      this.store.update(chatId, { status: 'idle', ...openQuestion(chat) });
    }
  }

  private ask(chatId: string, request: PermissionAsk, signal?: AbortSignal): Promise<PermissionReply> {
    return new Promise((resolve) => {
      const requestId = randomUUID();
      const questions = request.questions?.length ? request.questions : undefined;
      this.pending.set(requestId, { chatId, resolve, ...(questions ? { questions: questions.map((q) => q.question) } : {}) });
      const always = request.always && !questions ? request.always : undefined;
      const asker = request.subagentId ? this.subagents(chatId).find((s) => s.id === request.subagentId) : undefined;
      const l10n = l10nOf({
        title: request.title, detail: request.detail, 'always.rule': always?.rule, 'always.scope': always?.scope,
      });
      this.store.append(chatId, {
        kind: 'permission',
        requestId,
        toolName: request.toolName,
        title: inLang(request.title, 'en'),
        detail: inLang(request.detail, 'en'),
        canAlways: !!always,
        ...(always ? { always: { rule: inLang(always.rule, 'en'), scope: inLang(always.scope, 'en') } } : {}),
        ...(request.toolUseId ? { toolUseId: request.toolUseId } : {}),
        ...(asker ? { subagent: { id: asker.id, title: asker.title } } : {}),
        ...(questions ? { questions } : {}),
        ...(l10n ? { l10n } : {}),
      });
      this.store.update(chatId, { status: 'waiting', unread: true });
      signal?.addEventListener(
        'abort',
        () => this.finishPending(requestId, { decision: 'deny', always: false, message: 'The request was cancelled' }, 'cancelled'),
        { once: true },
      );
    });
  }

  private finishPending(requestId: string, reply: PermissionReply, outcome: 'allow' | 'deny' | 'cancelled'): void {
    const p = this.pending.get(requestId);
    if (!p) return;
    this.pending.delete(requestId);
    this.store.append(p.chatId, { kind: 'permission_answer', requestId, outcome, ...(reply.answers ? { answers: reply.answers } : {}) });
    const chat = this.store.get(p.chatId);
    if (chat?.status === 'waiting' && this.pendingFor(p.chatId).length === 0 && this.live.has(p.chatId)) {
      // Между ходами спрашивала фоновая задача: сам агент по-прежнему ждёт.
      this.store.update(p.chatId, { status: this.live.get(p.chatId)!.turn ? 'working' : 'idle' });
    }
    p.resolve(reply);
  }

  private armIdle(live: Live): void {
    clearTimeout(live.idleTimer);
    // Вместе с сессией оборвались бы и её фоновые задачи.
    const minutes = live.background ? Math.max(BACKGROUND_MAX_MINUTES, this.cfg.idleCloseMinutes) : this.cfg.idleCloseMinutes;
    live.idleTimer = setTimeout(() => this.close(live), (live.reopen || live.restart) && !live.background ? REOPEN_DELAY_MS : minutes * 60_000);
    live.idleTimer.unref();
  }

  /**
   * Закрыть сессию движка. История и сессия остаются — следующий ход продолжит её.
   * Запись остаётся в this.live, пока процесс не выйдет (её убирает ended),
   * чтобы новое сообщение дождалось выхода и не запустило второй процесс на ту же сессию.
   */
  private close(live: Live, graceMs = CLOSE_GRACE_MS): void {
    if (live.closing) return;
    live.closing = true;
    clearTimeout(live.idleTimer);
    live.session.close(graceMs);
  }
}
