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
import { ENGINES } from './engines/index.js';
import { errorText, HttpError } from './errors.js';
import { readImageFile, readViewedImage, sniffImage, type ImageFile, type Media } from './media.js';
import { engineCwd, refreshProjects, registerDirSource } from './projects.js';
import type { Chat, ImageScope, Store } from './store.js';

export type { ModelView, OutgoingImage } from './engine.js';

const MODELS_TTL_MS = 60 * 60 * 1000;
const IMPORT_HISTORY_LIMIT = 400;
const CLOSE_GRACE_MS = 10_000;
const SEND_WAIT_MS = 2_000;
const DEFAULT_TITLE = 'Новый чат';
/** Чаты, созданные до появления движков, вёл Claude. */
export const LEGACY_ENGINE = 'claude';

export type AgentInfo = {
  id: string; name: string; product: string;
  modes?: Engine['modeDescriptions'];
  defaultMode?: PermissionMode;
  canImport: boolean;
  canDenyWithMessage?: boolean;
  canShowContext?: boolean;
  canFullAuto?: boolean;
  canFullAccess?: boolean;
  settingsBetweenTurns?: boolean;
};

export type ServerEvent =
  | ({ type: 'toolSettings' } & ReturnType<Store['toolSettings']>)
  | { type: 'delta'; chatId: string; text: string; startedAfterSeq?: number }
  | { type: 'activity'; chatId: string; status: string | null };

/** Открытая сессия движка для одного чата. */
type Live = {
  session: EngineSession;
  /**
   * Сообщения, присланные во время хода движку, который применяет настройки между ходами,
   * но не умеет configureNextTurn: его сессию перезапускаем, поэтому сообщения ждут здесь.
   */
  backlog?: { text: string; images: OutgoingImage[] }[];
  resumeBacklog?: boolean;
  idleTimer?: NodeJS.Timeout;
  closing: boolean;
  /** Ты нажал «Стоп» — итог этого хода не ошибка, а остановка. */
  interrupted?: boolean;
};

type Pending = {
  chatId: string;
  resolve: (r: PermissionReply) => void;
  /** Тексты вопросов, если агент спрашивает, а не просит разрешения. */
  questions?: string[];
};

/** Сколько символов можно написать в одном ответе на вопрос агента. */
const ANSWER_MAX = 2000;

export class Runtime {
  private live = new Map<string, Live>();
  private pending = new Map<string, Pending>();
  private engines = new Map<string, Engine>();
  private modelsCache = new Map<string, { at: number; list: Promise<ModelView[]> }>();

  constructor(
    private readonly cfg: Config,
    private readonly store: Store,
    private readonly media: Media,
    private readonly emit: (ev: ServerEvent) => void,
  ) {
    const engine = this.engine(cfg.engine); // неизвестный движок в config.json — ошибка при старте
    if (!engine.permissionModes.includes(cfg.defaultPermissionMode)) {
      throw new Error(`defaultPermissionMode "${cfg.defaultPermissionMode}" не поддерживается движком ${engine.id}`);
    }
  }

  /** Движок по id; создаётся при первом обращении. */
  engine(id: string): Engine {
    let engine = this.engines.get(id);
    if (engine) return engine;
    const make = ENGINES[id];
    if (!make) throw new HttpError(500, `Движок "${id}" не подключён (есть: ${Object.keys(ENGINES).join(', ')})`);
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

  /** Имя агента для приложения: у чата — его движок, без чата — движок новых чатов. */
  agentOf(chat?: Chat): AgentInfo {
    const engine = chat ? this.engineOf(chat) : this.engine(this.cfg.engine);
    return {
      id: engine.id, name: engine.agentName, product: engine.displayName,
      modes: engine.modeDescriptions,
      canDenyWithMessage: engine.canDenyWithMessage,
      canShowContext: engine.canShowContext,
      defaultMode: chat ? undefined : this.cfg.defaultPermissionMode,
      canImport: !!engine.listSessions && !!engine.loadSession,
      canFullAuto: engine.canFullAuto,
      canFullAccess: engine.canFullAccess,
      settingsBetweenTurns: engine.settingsBetweenTurns,
    };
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
    if (!p) throw new HttpError(404, `Проект ${id} не найден`);
    return p;
  }

  chat(id: string): Chat {
    const c = this.store.get(id);
    if (!c) throw new HttpError(404, 'Чат не найден');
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
    throw new HttpError(409, 'Каталог сессии Codex отличается от проекта. Проверьте путь проекта.');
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

  pendingFor(chatId: string): string[] {
    return [...this.pending].filter(([, p]) => p.chatId === chatId).map(([id]) => id);
  }

  createChat(projectId: string, title?: string, mode?: PermissionMode): Chat {
    this.project(projectId);
    const engine = this.engine(this.cfg.engine);
    const permissionMode = mode ?? this.cfg.defaultPermissionMode;
    this.assertMode(engine, permissionMode);
    return this.store.create({ projectId, engine: engine.id, title: title?.trim() || DEFAULT_TITLE, permissionMode });
  }

  steering(chat: Chat) {
    return {
      canSteer: !!this.engineOf(chat).canSteer,
      steerTarget: this.live.get(chat.id)?.session.steerTarget,
    };
  }

  async send(chatId: string, text: string, images: OutgoingImage[] = [], target?: string): Promise<void> {
    const chat = this.chat(chatId);
    if (chat.archived) throw new HttpError(409, 'Чат в архиве — сначала верни его из архива');

    let live = this.live.get(chatId);
    if (target !== undefined) {
      const busy = chat.status === 'working' || chat.status === 'waiting';
      // Не запускать новый ход и не перенаправлять уточнение в очередь при гонке с завершением.
      if (!this.engineOf(chat).canSteer || !live?.session.steer) {
        throw new HttpError(409, 'Уточнение недоступно. Проверьте ход или выберите очередь');
      }
      if (!busy || live.closing || live.interrupted || live.session.steerTarget !== target) {
        throw new HttpError(409, 'Ход уже сменился. Отправьте сообщение отдельно');
      }
      const saved = images.map((img) => this.media.save(img.data, img.type));
      const accepted = await live.session.steer(target, text, images);
      if (!accepted) throw new HttpError(409, 'Ход недоступен. Повторите позже или выберите очередь');
      this.store.append(chatId, { kind: 'user', text, delivery: 'steer', ...(saved.length ? { images: saved } : {}) });
      return;
    }
    if (live?.closing) {
      // Не оставляем отправку в фоне после отказа. До этой точки ни текст,
      // ни вложения ещё не записаны.
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          live.session.done.catch(() => undefined),
          new Promise<void>(resolve => { timer = setTimeout(resolve, SEND_WAIT_MS); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      live = this.live.get(chatId);
      if (live?.closing) throw new HttpError(409, 'Предыдущая сессия ещё закрывается. Повторите отправку позже');
      if (this.chat(chatId).archived) throw new HttpError(409, 'Чат в архиве — сначала верни его из архива');
    }
    live ??= this.start(chat);
    clearTimeout(live.idleTimer);
    const busy = chat.status === 'working' || chat.status === 'waiting';
    if (!busy) live.interrupted = false;

    const ids = images.map((img) => this.media.save(img.data, img.type));
    this.store.append(chatId, {
      kind: 'user', text, ...(busy ? { delivery: 'queue' as const } : {}), ...(ids.length ? { images: ids } : {}),
    });
    if (chat.title === DEFAULT_TITLE) {
      const title = text.replace(/\s+/g, ' ').trim().slice(0, 60) || (images.length ? 'Картинка' : '');
      this.store.update(chatId, { title: title || DEFAULT_TITLE });
    }
    if ((chat.status === 'working' || chat.status === 'waiting') && this.restartsForSettings(chat, live)) {
      (live.backlog ??= []).push({ text, images });
    } else {
      live.session.send(text, images);
    }
    // Новое сообщение не отвечает на открытый запрос разрешения: агент всё ещё ждёт тебя.
    const status = this.pendingFor(chatId).length ? 'waiting' : 'working';
    this.store.update(chatId, { status, unread: false }, true);
  }

  async interrupt(chatId: string): Promise<boolean> {
    this.chat(chatId);
    for (const id of this.pendingFor(chatId)) {
      this.finishPending(id, { decision: 'deny', always: false, message: 'Пользователь остановил выполнение', interrupt: true }, 'deny');
    }
    const live = this.live.get(chatId);
    if (!live) return false;
    live.backlog = [];
    if (live.closing) return false;
    live.interrupted = true;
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
    if (!p || p.chatId !== chatId) throw new HttpError(404, 'Запрос уже обработан или не найден');
    if (p.questions && decision === 'allow') {
      // Ответить — значит ответить на каждый вопрос, и только на них.
      const given = answers ?? {};
      const extra = Object.keys(given).filter((q) => !p.questions!.includes(q));
      if (extra.length) throw new HttpError(400, 'Ответ на вопрос, которого агент не задавал');
      for (const q of p.questions) {
        const a = given[q]?.trim();
        if (!a) throw new HttpError(400, `Нет ответа на вопрос «${q}»`);
        if (a.length > ANSWER_MAX) throw new HttpError(400, `Ответ длиннее ${ANSWER_MAX} символов`);
      }
      const clean = Object.fromEntries(p.questions.map((q) => [q, given[q].trim()]));
      this.finishPending(requestId, { decision, always: false, answers: clean }, decision);
      return;
    }
    // «Всегда» к вопросам не относится: следующий вопрос будет другим.
    this.finishPending(requestId, { decision, always: decision === 'allow' && always && !p.questions, message }, decision);
  }

  private describeSettings(chat: Chat, next: NonNullable<Chat['nextSettings']>): string {
    const labels: Record<PermissionMode, string> = {
      default: 'обычный', plan: 'план', acceptEdits: 'правки без вопросов', auto: 'автопроверка', dontAsk: 'без запросов',
    };
    const parts: string[] = [];
    if (next.mode) {
      const m = next.mode;
      // У движка свои названия режимов (у Codex «Чтение с запросами» и т. п.) — те же, что в меню.
      const name = m.fullAccess ? 'Авто (полный доступ)' : m.fullAuto ? 'Авто в проекте'
        : this.engineOf(chat).modeDescriptions?.find((d) => d.id === m.permissionMode)?.title ?? labels[m.permissionMode];
      parts.push('режим «' + name + '»');
    }
    if (next.model !== undefined) parts.push('модель ' + (next.model ?? 'по умолчанию'));
    if (next.fast !== undefined) parts.push(next.fast ? 'скорость Fast' : 'обычная скорость');
    if (next.effort !== undefined) parts.push('усилие ' + (next.effort ?? 'по умолчанию'));
    return parts.join(' · ');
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
    this.store.update(chat.id, { nextSettings: text ? next : undefined });
    this.store.append(chat.id, { kind: 'system', text: text ? 'В очереди: ' + text : 'Изменения в очереди отменены.' });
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
    } else {
      live.resumeBacklog = !!live.backlog?.length;
      this.close(live);
    }
    this.store.update(chat.id, { ...patch, nextSettings: undefined });
    this.store.append(chat.id, { kind: 'system', text: 'Применено для следующего хода: ' + this.describeSettings(chat, next) });
  }

  private checkAutoChange(chat: Chat): void {
    const live = this.live.get(chat.id);
    if (live && !live.closing) this.close(live);
  }

  enableFullAuto(chatId: string, projectId: string, engineId: string, fullAccess = false): Chat {
    const chat = this.chat(chatId);
    const engine = this.engineOf(chat);
    if (chat.archived || chat.projectId !== projectId || engine.id !== engineId || !engine.canFullAuto) {
      throw new HttpError(409, 'Режим «Авто» недоступен для этого чата');
    }
    if (fullAccess && !engine.canFullAccess) throw new HttpError(409, 'Движок не поддерживает полный доступ');
    if (this.defer(chat, { mode: { permissionMode: chat.permissionMode, fullAuto: true, fullAccess } })) return chat;
    if (chat.fullAuto && !!chat.fullAccess === fullAccess) return chat;
    this.checkAutoChange(chat);
    const text = fullAccess
      ? 'Включён режим «Авто» с полным доступом к файлам и сети.'
      : 'Включён режим «Авто в проекте».';
    this.store.append(chat.id, { kind: 'system', text });
    return this.store.update(chat.id, { fullAuto: true, fullAccess });
  }

  async setPermissionMode(chatId: string, mode: PermissionMode): Promise<void> {
    const chat = this.chat(chatId);
    this.assertMode(this.engineOf(chat), mode);
    if (this.defer(chat, { mode: { permissionMode: mode, fullAuto: false, fullAccess: false } })) return;
    if (chat.fullAuto) {
      this.checkAutoChange(chat);
      this.store.append(chat.id, { kind: 'system', text: 'Режим «Авто» выключен.' });
    }
    this.store.update(chatId, { permissionMode: mode, fullAuto: false, fullAccess: false });
    const live = this.live.get(chatId);
    if (live && !live.closing) await live.session.setPermissionMode(mode);
  }

  /** Выбрать модель (значение из models()); undefined — модель по умолчанию. */
  async setModel(chatId: string, model: string | undefined, fast?: boolean): Promise<void> {
    const chat = this.chat(chatId);
    const engine = this.engineOf(chat);
    if (fast !== undefined && engine.id !== 'codex') throw new HttpError(400, 'Fast доступен только в Codex');
    const known = model || fast
      ? (await this.modelsOf(engine)).find(m => m.value === (model ?? 'default'))
      : undefined;
    if (model && !known) throw new HttpError(400, `Модель ${model} недоступна`);
    if (fast && !known?.supportsFast) throw new HttpError(400, 'Модель не поддерживает Fast');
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
    this.chat(chatId);
    if (effort && !EFFORT_LEVELS.includes(effort)) throw new HttpError(400, `Усилие ${effort} не поддерживается`);
    if (this.defer(this.chat(chatId), { effort: effort ?? null })) return;
    const live = this.live.get(chatId);
    if (live && !live.closing) await live.session.setEffort(effort);
    this.store.update(chatId, { effort });
  }

  /** В истории могут быть чаты разных движков. */
  models(chatId?: string): Promise<ModelView[]> {
    return this.modelsOf(chatId ? this.engineOf(this.chat(chatId)) : this.engine(this.cfg.engine));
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

  /** Сессии в папке проекта, начатые на компьютере (движком новых чатов). */
  async projectSessions(projectId: string) {
    const project = this.project(projectId);
    const engine = this.engine(this.cfg.engine);
    if (!engine.listSessions) return [];
    const sessions = await engine.listSessions(engineCwd(project, engine.id));
    return sessions.map((s) => ({ ...s, chatId: this.store.findBySession(s.sessionId)?.id ?? null }));
  }

  async importSession(projectId: string, sessionId: string): Promise<Chat> {
    const project = this.project(projectId);
    const existing = this.store.findBySession(sessionId);
    if (existing) return existing;

    const engine = this.engine(this.cfg.engine);
    if (!engine.loadSession) throw new HttpError(501, `${engine.displayName} не умеет продолжать сессии с компьютера`);
    const session = await engine.loadSession(engineCwd(project, engine.id), sessionId, IMPORT_HISTORY_LIMIT);
    if (!session) throw new HttpError(404, 'Сессия не найдена в этом проекте');
    // Пока грузилась история, эту же сессию мог импортировать другой запрос (двойное нажатие,
    // второе устройство). Хранилище синхронное, так что после этой проверки чат создаст только один.
    const imported = this.store.findBySession(sessionId);
    if (imported) return imported;

    const chat = this.store.create({
      projectId,
      engine: engine.id,
      title: session.title.slice(0, 80),
      permissionMode: this.cfg.defaultPermissionMode,
      sessionId,
      started: true,
    });
    for (const e of session.entries) this.store.append(chat.id, e);
    this.store.append(chat.id, {
      kind: 'system',
      text: 'Импортировано. Не пиши в эту сессию одновременно отсюда и с компьютера.',
    });
    return chat;
  }

  shutdown(): void {
    for (const id of [...this.pending.keys()]) {
      this.finishPending(id, { decision: 'deny', always: false, message: 'Сервер останавливается' }, 'cancelled');
    }
    for (const live of this.live.values()) this.close(live, 0);
  }

  // ---------------------------------------------------------------------------

  private assertMode(engine: Engine, mode: PermissionMode): void {
    if (!engine.permissionModes.includes(mode)) throw new HttpError(400, `Режим ${mode} недоступен для ${engine.displayName}`);
  }

  private start(chat: Chat): Live {
    const project = this.project(chat.projectId);
    const engine = this.engineOf(chat);
    if (chat.fullAuto && !engine.canFullAuto) throw new HttpError(409, 'Выберите обычный режим разрешений');
    if (chat.fullAccess && (!chat.fullAuto || !engine.canFullAccess)) throw new HttpError(409, 'Перепроверьте режим доступа');
    const chatId = chat.id;
    const live: Live = { closing: false } as Live;

    // seq задаёт порядок записи в журнал, ответ начинается раньше, при первой дельте.
    let startedAfterSeq: number | undefined;
    const events: SessionEvents = {
      started: (info) =>
        this.store.update(chatId, {
          sessionId: info.sessionId,
          started: true,
          ...(info.model ? { model: info.model } : {}),
          ...(info.apiKeySource ? { apiKeySource: info.apiKeySource } : {}),
          ...(info.auth ? { auth: info.auth } : {}),
        }),
      entry: (entry) => {
        if (entry.kind === 'assistant' && startedAfterSeq !== undefined) {
          this.store.append(chatId, { ...entry, startedAfterSeq });
        } else this.store.append(chatId, entry);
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
        this.store.append(chatId, { kind: 'system', text: 'Действие требует дополнительных прав и отклонено.' });
        return Promise.resolve({ decision: 'deny', always: false });
      },
      turnEnd: (r, queued) => {
        startedAfterSeq = undefined;
        if (this.live.get(chatId) !== live) return;
        const stopped = !!live.interrupted;
        live.interrupted = false;
        const ok = r.ok || stopped;
        const prior = this.store.get(chatId)?.costUsd;
        const total = r.totalCostUsd ?? (r.costUsd === undefined ? prior : (prior ?? 0) + r.costUsd);
        this.applyDeferred(chat, live);
        this.store.append(chatId, {
          kind: 'result',
          ok,
          ...(stopped ? { stopped: true } : {}),
          subtype: r.subtype,
          costUsd: r.costUsd,
          durationMs: r.durationMs,
          numTurns: r.numTurns,
          ...(r.errors?.length && !stopped ? { errors: r.errors } : {}),
        });
        const more = queued || !!live.backlog?.length;
        this.store.update(chatId, { status: more ? 'working' : ok ? 'idle' : 'error', unread: !more, costUsd: total });
        if (!more && !live.closing) this.armIdle(live);
        if (!live.closing && live.backlog?.length) {
          const next = live.backlog.shift()!;
          live.session.send(next.text, next.images);
        }
      },
      context: (summary) => {
        if (this.store.get(chatId)) this.store.update(chatId, { context: summary });
      },
      log: (line) => console.error(`[${engine.id} ${chatId.slice(0, 8)}] ${line}`),
    };

    live.session = engine.start({
      cwd: engineCwd(project, engine.id),
      sessionId: chat.sessionId,
      resume: chat.started,
      permissionMode: chat.permissionMode,
      fullAuto: chat.fullAuto,
      fullAccess: chat.fullAuto === true && chat.fullAccess === true,
      ...(chat.modelChoice ? { model: chat.modelChoice } : {}),
      ...(chat.effort ? { effort: chat.effort } : {}),
      ...(chat.fast !== undefined ? { fast: chat.fast } : {}),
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
    if (this.store.get(chatId)?.nextSettings) {
      this.store.update(chatId, { nextSettings: undefined });
      this.store.append(chatId, { kind: 'system', text: 'Сессия закрылась до применения настроек. Изменения отменены.' });
    }
    if (err !== undefined && !live.closing) {
      this.store.append(chatId, { kind: 'error', text: errorText(err) });
      this.store.update(chatId, { status: 'error', unread: true });
    }
    for (const id of this.pendingFor(chatId)) {
      this.finishPending(id, { decision: 'deny', always: false, message: 'Сессия завершилась' }, 'cancelled');
    }
    const chat = this.store.get(chatId);
    if (chat && !chat.archived && live.resumeBacklog && live.backlog?.length) {
      try {
        const next = live.backlog.shift()!;
        const replacement = this.start(chat);
        replacement.backlog = live.backlog;
        replacement.session.send(next.text, next.images);
        return;
      } catch (error) {
        this.store.append(chatId, { kind: 'error', text: errorText(error) });
        this.store.update(chatId, { status: 'error', unread: true });
        return;
      }
    }
    if (chat && (chat.status === 'working' || chat.status === 'waiting')) {
      if (!live.closing) this.store.append(chatId, { kind: 'system', text: 'Процесс агента завершился посреди хода.' });
      this.store.update(chatId, { status: 'idle' });
    }
  }

  private ask(chatId: string, request: PermissionAsk, signal?: AbortSignal): Promise<PermissionReply> {
    return new Promise((resolve) => {
      const requestId = randomUUID();
      const questions = request.questions?.length ? request.questions : undefined;
      this.pending.set(requestId, { chatId, resolve, ...(questions ? { questions: questions.map((q) => q.question) } : {}) });
      this.store.append(chatId, {
        kind: 'permission',
        requestId,
        toolName: request.toolName,
        title: request.title,
        detail: request.detail,
        canAlways: !!request.always && !questions,
        ...(request.always && !questions ? { always: request.always } : {}),
        ...(request.toolUseId ? { toolUseId: request.toolUseId } : {}),
        ...(questions ? { questions } : {}),
      });
      this.store.update(chatId, { status: 'waiting', unread: true });
      signal?.addEventListener(
        'abort',
        () => this.finishPending(requestId, { decision: 'deny', always: false, message: 'Запрос отменён' }, 'cancelled'),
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
      this.store.update(p.chatId, { status: 'working' });
    }
    p.resolve(reply);
  }

  private armIdle(live: Live): void {
    clearTimeout(live.idleTimer);
    live.idleTimer = setTimeout(() => this.close(live), this.cfg.idleCloseMinutes * 60_000);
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
