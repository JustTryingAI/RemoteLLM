/**
 * Контракт движка — программы, которая ведёт чат на компьютере (Claude Code, Codex, …).
 *
 * RemoteLLM — обёртка: чаты, история, телефон, разрешения, очередь, «Стоп», простой,
 * картинки — всё это общее (runtime.ts). Движок отвечает только за разговор с агентом:
 * запустить или продолжить его сессию, передать сообщение, прислать обратно события.
 *
 * Как добавить свой движок — server/README.md, раздел «Движки». Образец — engines/claude/.
 */
import type { L10n, Text } from './i18n/index.js';
import type { ImageType } from './media.js';
import type { Entry } from './store.js';
import type { SubagentStatus } from './subagents.js';

/**
 * Режим разрешений. Названия общие для всех движков — так их показывает телефон;
 * движок сам переводит их в свои настройки (и может поддерживать не все — см. permissionModes).
 *
 * - default — спрашивать на всё, что меняет файлы или запускает команды;
 * - acceptEdits — правки файлов без вопросов, команды — с вопросом;
 * - plan — только читать и планировать, ничего не менять;
 * - auto — движок сам решает, что безопасно;
 * - dontAsk — не спрашивать: что не разрешено заранее, то запрещено.
 *
 * Режима «разрешить всё без вопросов» (bypassPermissions) нет намеренно: телефон не должен его включать.
 */
export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'auto' | 'dontAsk';
export const PERMISSION_MODES: readonly PermissionMode[] = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk'];

/** persistent — долгая работа без остановки (Codex). Модель сообщает, поддерживает ли его. */
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'persistent';
export const EFFORT_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max', 'persistent'];

/** Модель в списке для телефона. */
export type ModelView = {
  /** Что передать обратно в setModel. */
  value: string;
  displayName: string;
  description: string;
  /** Точное имя модели, если value — псевдоним ('default' → 'claude-opus-…'). */
  resolvedModel?: string;
  /** Какие уровни усилия поддерживает; [] — выбора усилия нет. */
  effortLevels: EffortLevel[];
  supportsFast?: boolean;
  /** Переводы displayName/description, если их придумал сервер; в ответе подставляются по языку запроса. */
  l10n?: L10n;
};

export type OutgoingImage = { type: ImageType; data: Buffer };

export type ContextSummary = {
  percentage: number; totalTokens: number; maxTokens: number; at: string;
  model?: string; effort?: string; modelWindow?: number; compactAt?: number;
  /** Предел автосжатия, с которым открыта сессия (SessionOptions.compactWindow); null — как настроен агент. */
  compactWindow?: number | null;
};

/** Подробная заполненность контекста (как /context). Всё, кроме summary, необязательно. */
export type ContextDetail = {
  summary: ContextSummary;
  model?: string;
  categories?: { id?: string; name: string; tokens: number; kind?: string }[];
  memoryFiles?: { path: string; type: string; tokens: number }[];
  autoCompactThreshold?: number;
  isAutoCompactEnabled?: boolean;
};

/** Вопрос агента с вариантами ответа (у Claude — инструмент AskUserQuestion). */
export type AskQuestion = {
  question: string;
  /** Короткая метка вопроса, до 12 символов: «Библиотека». */
  header: string;
  options: { label: string; description: string }[];
  /** Можно выбрать несколько вариантов. */
  multiSelect: boolean;
};

/** Запрос разрешения, как его увидит человек. */
export type PermissionAsk = {
  toolName: string;
  /**
   * «Claude хочет выполнить команду». Тексты для людей (Text) — одна строка или своя на каждом
   * языке (texts() из i18n): в записи ленты будет английский, переводы — в l10n.
   */
  title: Text;
  /** Сама команда, путь, diff — что именно будет сделано. */
  detail: Text;
  /**
   * Что сохранит «Разрешать всегда» и где будет действовать. Нет — кнопки «всегда» не будет.
   * Если человек выберет «всегда», в PermissionReply придёт always: true.
   */
  always?: { rule: Text; scope: Text };
  /** Вызов инструмента, о котором запрос: тот же toolUseId, что в записи tool_use. */
  toolUseId?: string;
  /** id субагента, если спрашивает он. */
  subagentId?: string;
  /**
   * Агент не просит разрешения, а спрашивает. Тогда «разрешить» значит ответить:
   * ответы придут в PermissionReply.answers, «запретить» — не отвечать.
   */
  questions?: AskQuestion[];
};

export type PermissionReply = {
  decision: 'allow' | 'deny';
  always: boolean;
  message?: string;
  /** Человек нажал «Стоп»: отказ, и ход останавливается целиком (следом придёт interrupt()). */
  interrupt?: boolean;
  /** Ответы на questions: текст вопроса → выбранные варианты через «, » или свой ответ. */
  answers?: Record<string, string>;
};

/** Итог хода. */
export type TurnResult = {
  ok: boolean;
  /** Подтип от движка, для отладки ('success', 'error_max_turns', …). */
  subtype: string;
  /** Стоимость хода в USD, если движок её сообщил. */
  costUsd?: number;
  /** Нарастающий итог по чату, если движок его знает. */
  totalCostUsd?: number;
  durationMs: number;
  /** Сколько шагов (обращений к модели) занял ход. */
  numTurns: number;
  /** Ошибки для человека, если ход не удался. */
  errors?: Text[];
  /** На какое сообщение отвечал ход: messageId из send. */
  messageId?: string;
};

/**
 * Куда движок сообщает о происходящем в сессии. Реализует обёртка (runtime.ts).
 * Порядок за один ход: delta…/entry… (сколько угодно, вперемешку с ask) → turnEnd.
 */
export interface SessionEvents {
  /** Сессия запущена: её id (для продолжения после перезапуска) и что известно сразу. */
  started(info: {
    sessionId: string;
    model?: string;
    /** Как движок вошёл — для людей: «аккаунт Claude (подписка)», «ключ API». */
    auth?: Text;
    /** Сырое значение входа от движка (для отладки). */
    apiKeySource?: string;
  }): void;
  /** Запись в ленту: ответ, вызов инструмента, его результат, системное сообщение. */
  entry(entry: Entry): void;
  /**
   * Агент взялся за сообщение из send внутри уже идущего хода. Сказанное в этом ходе раньше — ответ не на него.
   */
  messageRead?(): void;
  /** Кусок ответа, пока он пишется (в ленту не сохраняется, итог придёт как entry assistant). */
  delta(text: string): void;
  /** Чем движок занят помимо ответа ('compacting', …); null — ничем. */
  activity(status: string | null): void;
  /** Ответ пришёл от другой модели, чем думали. */
  model(model: string): void;
  /** Нужен ответ человека. signal — движок сам отменил запрос (ответ тогда не нужен). */
  ask(request: PermissionAsk, signal?: AbortSignal): Promise<PermissionReply>;
  /**
   * Агент начал ход. Для хода по сообщению необязательно; нужно, когда агент начал сам —
   * например, досчитала его фоновая задача.
   */
  turnStart(): void;
  /** Ход закончен. queued — движок сразу начинает следующий: сообщением из очереди или непрочитанным уточнением. */
  turnEnd(result: TurnResult, queued?: boolean): void;
  /** Начатый ход оказался пустым: итога не будет, агент снова ждёт. */
  turnDropped(): void;
  /** Сколько фоновых задач (субсессий, команд) сейчас идёт. Пока они есть, сессию не закрываем по простою. */
  background(count: number): void;
  /**
   * Субагент начал работу (снова, если его продолжили) или закончил. title и toolUseId нужны при запуске,
   * task — задание, с которым его запустили, steps и durationMs — итог работы.
   */
  subagent(change: {
    id: string; status: SubagentStatus; title?: string; toolUseId?: string; task?: string; steps?: number; durationMs?: number;
  }): void;
  /** Запись в ленту субагента. Запись user — слова агента чата: он пишет субагенту сам. */
  subagentEntry(id: string, entry: Entry): void;
  /** Что стало с сообщением человека для субагента (EngineSession.relay). */
  relayed(id: string, relay: string, ok: boolean): void;
  /** Заполненность контекста после хода (необязательно). */
  context(summary: ContextSummary | undefined): void;
  /** Строка из stderr движка — для журнала сервера. */
  log(line: string): void;
}

/** Почта агента (agentMail.ts): MCP-сервер по HTTP с заголовком Authorization: Bearer <key>. */
export type AgentMailAccess = { url: string; key: string };

/** Что нужно движку, чтобы открыть сессию чата. */
export type SessionOptions = {
  /** Чат RemoteLLM: агент получает его в REMOTELLM_CHAT_ID (npm run restart пишет туда итог). */
  chatId?: string;
  /** Переписка с агентами других чатов включена: подключить её инструменты без запросов разрешения. */
  mail?: AgentMailAccess;
  fullAuto?: boolean;
  fullAccess?: boolean;
  /** Папка проекта — рабочая папка агента. */
  cwd: string;
  /** Сессия движка: новая (resume: false) или уже существующая на диске (resume: true). */
  sessionId: string;
  resume: boolean;
  permissionMode: PermissionMode;
  model?: string;
  effort?: EffortLevel;
  fast?: boolean;
  /** Не запускать хуки в этой сессии (только при hooksTogether). */
  hooksOff?: boolean;
  /** Окно автосжатия в токенах, одно из Engine.compactWindows; нет — как настроен сам агент. */
  compactWindow?: number;
  /** Сколько уже потрачено в этом чате (USD) — если движку нужно считать итог. */
  costUsd?: number;
  events: SessionEvents;
};

/**
 * Живая сессия одного чата. Обёртка открывает её на первом сообщении и закрывает
 * после простоя (idleCloseMinutes) — следующее сообщение откроет её снова с resume: true.
 */
export interface EngineSession {
  /** Рабочий каталог, подтверждённый движком для текущей сессии. */
  readonly cwd?: string;
  /** Сессия ещё открывается, ход не начат: configureNextTurn подействует уже на первый. */
  readonly opening?: boolean;
  /** Синхронно обновить параметры между завершением хода и отправкой следующего. */
  configureNextTurn?(settings: Pick<SessionOptions, 'permissionMode' | 'fullAuto' | 'fullAccess' | 'model' | 'effort' | 'fast'>): void;
  /**
   * Права сменили во время хода. Идущий ход они не меняют, но следующий может начать не RemoteLLM,
   * и configureNextTurn на него не подействует: движок передаёт их агенту заранее.
   */
  nextRights?(rights: Pick<SessionOptions, 'permissionMode' | 'fullAuto' | 'fullAccess'>): void;
  /** Ключ меняется при смене хода. true означает, что движок принял уточнение именно для target. */
  readonly steerTarget?: string;
  steer?(target: string, text: string, images: OutgoingImage[]): Promise<boolean>;
  /** Отправить сообщение. Ответ придёт через SessionEvents, messageId вернётся в итоге хода. */
  send(text: string, images: OutgoingImage[], messageId?: string): void;
  /** Остановить текущий ход. Движок всё равно должен прислать turnEnd. */
  interrupt(): Promise<void>;
  setPermissionMode(mode: PermissionMode): Promise<void>;
  /** undefined — модель по умолчанию. */
  setModel(model: string | undefined, fast?: boolean): Promise<void>;
  /** undefined — усилие по умолчанию. */
  setEffort(effort: EffortLevel | undefined): Promise<void>;
  /** Перестать запускать хуки или запускать снова — сразу, в том числе посреди хода. */
  setHooksOff?(off: boolean): Promise<void>;
  /** Короткое название чата по первому сообщению. Идёт отдельно от хода; undefined — придумать не из чего. */
  title?(text: string): Promise<string | undefined>;
  /** Подробная заполненность контекста (необязательно). */
  contextUsage?(): Promise<ContextDetail>;
  /**
   * Сообщение человека субагенту передаёт агент чата. Возвращает текст, который обёртка отправит агенту
   * обычным сообщением; чем кончилось, движок скажет через relayed. Нет метода — писать субагентам нельзя.
   */
  relay?(message: { relay: string; id: string; title: string; text: string }): string;
  /** Остановить одного субагента; конец его работы придёт через subagent. */
  stopSubagent?(id: string): Promise<void>;
  /**
   * Закрыть сессию: graceMs — сколько дать на аккуратный выход, 0 — сразу.
   * История на диске остаётся, её продолжит следующий start с resume: true.
   */
  close(graceMs: number): void;
  /** Завершается, когда процесс движка вышел; отклоняется, если он упал. */
  readonly done: Promise<void>;
}

/** Окно лимита аккаунта: израсходовано в процентах, сброс — секунды Unix. */
export type LimitWindow = { usedPercent: number; resetsAt: number };
/** Лимиты аккаунта: окна, которые движок знает; at — когда получены (мс). */
export type UsageLimits = { fiveHour?: LimitWindow; week?: LimitWindow; at: number };

/** Сведения для окна «Агенты». Почты здесь нет намеренно: окно видно на всех подключённых устройствах. */
export type AgentAbout = {
  signedIn: boolean;
  /** Подписка или способ входа: «Claude Team», «ChatGPT Pro», «API key». */
  account?: string;
  /** Версия той программы, которую запускает сервер, а не любой установленной рядом. */
  version?: string;
  /** Пакет npm, по которому узнаём свежую версию. */
  npmPackage?: string;
  /** Нет — агент обновляется вместе с RemoteLLM. */
  updateCommand?: string;
  loginCommand: string;
};

/** Сессия движка на компьютере — для «Продолжить сессию с компьютера». */
export type SessionSummary = { sessionId: string; title: string; lastModified: number };

/** Хук в меню «Хуки проекта». */
export type ProjectHook = {
  key: string; hash: string; title: string; event: string; command: string; matcher?: string;
  enabled: boolean; trusted: boolean; source?: string; manifest?: Record<string, unknown>;
};

export interface Engine {
  readonly canSteer?: boolean;
  /** Пока режим сообщений для проекта не выбран: true — «Скорректировать», иначе очередь. */
  readonly steerByDefault?: boolean;
  projectHooks?(cwd: string, change?: { key: string; hash: string; enabled: boolean }): Promise<ProjectHook[]>;
  /**
   * Агент сам запускает все хуки и не умеет выключать их по одному (Claude). Тогда change не приходит,
   * а выбор «не запускать» обёртка хранит для проекта и передаёт в SessionOptions.hooksOff.
   */
  readonly hooksTogether?: boolean;
  /** Как движок записан в config.json и в чате: 'claude', 'codex'. */
  readonly id: string;
  /** Имя продукта для людей: 'Claude Code'. */
  readonly displayName: string;
  /** Короткое имя агента для фраз в приложении: «Claude работает…», «Комментарий для Codex». */
  readonly agentName: string;
  /** Автономная работа в песочнице проекта без выдачи дополнительных прав. */
  readonly canFullAuto?: boolean;
  readonly canFullAccess?: boolean;
  /**
   * Режим, модель и усилие применяются только между ходами (Codex передаёт их в turn/start).
   * Тогда смена во время хода откладывается до его конца. Claude меняет их сразу — флага нет.
   */
  readonly settingsBetweenTurns?: boolean;
  /** Какие режимы разрешений движок поддерживает. */
  readonly permissionModes: readonly PermissionMode[];
  readonly canDenyWithMessage?: boolean;
  readonly canShowContext?: boolean;
  /**
   * Окна автосжатия (токены), из которых можно выбрать для чата. Агент узнаёт окно при запуске сессии,
   * поэтому после смены обёртка открывает её заново.
   */
  readonly compactWindows?: readonly number[];
  /** Собственные подписи, когда смысл режимов отличается от стандартного. */
  readonly modeDescriptions?: readonly { id: PermissionMode; title: Text; hint: Text }[];

  /** Запустить или продолжить сессию чата. */
  start(options: SessionOptions): EngineSession;
  /**
   * Выполнен ли на компьютере вход для этого агента. Без сообщений и расхода лимитов.
   * Нужен выбору агента в новом чате; нет метода — считаем, что вход не требуется.
   */
  ready?(): Promise<boolean>;
  /** Модели, доступные этому входу. Обёртка кеширует список на час. */
  models(): Promise<ModelView[]>;

  /** Доступные команды проекта без путей к файлам навыков. */
  skills?(cwd: string): Promise<{ name: string; description: string }[]>;
  /**
   * Расход лимитов аккаунта (общий для всех чатов движка). null — данных нет.
   * Не бросает: источники лимитов экспериментальные и могут пропасть.
   */
  usageLimits?(): Promise<UsageLimits | null>;

  /** Версия и вход для окна «Агенты». Ошибка значит, что программы нет или она не отвечает. */
  about?(): Promise<AgentAbout>;
  /** Сессии движка в папке проекта — в том числе начатые на компьютере (необязательно). */
  listSessions?(cwd: string): Promise<SessionSummary[]>;
  /** История сессии для импорта: заголовок и записи ленты; null — нет такой сессии. */
  loadSession?(cwd: string, sessionId: string, limit: number): Promise<{ title: Text; entries: Entry[] } | null>;
  /** Лента субагента, который работал раньше: у таких обёртка знает только id. null — записи не сохранились. */
  loadSubagent?(cwd: string, sessionId: string, id: string): Promise<Entry[] | null>;
  /**
   * Папки, где этим движком уже работали на компьютере, — для автопоиска проектов
   * (autoProjectRoots). at — когда последний раз, мс. Необязательно.
   */
  recentDirs?(): { path: string; at: number }[];
}

/** Что движку дают при создании. */
export type EngineContext = {
  /** Первая разрешённая папка — например, чтобы спросить список моделей без чата. */
  anyProjectDir: () => string | undefined;
  /** Сохранить картинку из ответа агента в медиатеку; вернёт id для записи в ленте. */
  saveImage: (data: Buffer) => string | undefined;
  saveImageFile?: (cwd: string, file: string, source: 'view' | 'generated') => string | undefined;
};
