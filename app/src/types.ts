// Те же формы, что отдаёт server/ (см. server/README.md).

export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'auto' | 'dontAsk';
export type ChatStatus = 'idle' | 'working' | 'waiting' | 'error';

export type Project = { id: string; name: string; path: string };
export type ImageScope = 'current' | 'projects' | 'all';
export type ToolSettings = { codexImagePreviews: boolean; codexImageScope?: ImageScope; agentMail?: boolean };

/** Агент (движок на компьютере): name — для фраз («Claude работает…»), product — продукт («Claude Code»). */
export type Agent = {
  id: string; name: string; product: string;
  /** Режимы движка (Codex). Переводы title/hint — в l10n; store подставляет язык интерфейса. */
  modes?: { id: PermissionMode; title: string; hint: string; l10n?: L10n }[];
  defaultMode?: PermissionMode;
  canImport?: boolean;
  canDenyWithMessage?: boolean;
  canShowContext?: boolean;
  /** Окна автосжатия (токены), из которых можно выбрать; нет — выбора нет. */
  compactWindows?: number[];
  canFullAuto?: boolean;
  canFullAccess?: boolean;
  /** Движок применяет режим, модель и усилие только между ходами (Codex). */
  settingsBetweenTurns?: boolean;
  /** «Хуки проекта»: переключатель у каждого хука (Codex) или один на все (Claude). */
  hooks?: 'each' | 'all';
};

export type Chat = {
  nextSettings?: {
    mode?: { permissionMode: PermissionMode; fullAuto: boolean; fullAccess: boolean };
    model?: string | null;
    effort?: EffortLevel | null;
    fast?: boolean;
  };
  messageMode?: 'queue' | 'steer';
  canSteer?: boolean;
  steerTarget?: string;
  confirmations?: { double: boolean; scroll: boolean };
  id: string;
  projectId: string;
  title: string;
  sessionId: string;
  started: boolean;
  permissionMode: PermissionMode;
  fullAuto?: boolean;
  fullAccess?: boolean;
  /** Модель, на которой агент отвечает сейчас. */
  model?: string;
  /** Модель, которую выбрал ты (значение из списка); нет — по умолчанию. */
  modelChoice?: string;
  fast?: boolean;
  effort?: EffortLevel;
  /** Окно автосжатия, которое выбрал ты; нет — как настроен агент на компьютере. */
  compactWindow?: number;
  context?: ContextSummary;
  apiKeySource?: string;
  /** Как движок вошёл — для людей: «аккаунт Claude (подписка)». */
  auth?: string;
  /** Движок чата; старый сервер его не присылает. */
  agent?: Agent;
  archived: boolean;
  status: ChatStatus;
  unread: boolean;
  /** Агент закончил вопросом обычным текстом; старый сервер поле не присылает. */
  asks?: boolean;
  createdAt: string;
  updatedAt: string;
  costUsd?: number;
  lastPreview?: string;
  lastSeq: number;
  live: boolean;
  /** Сколько фоновых задач агента идёт; старый сервер поле не присылает. */
  background?: number;
  pendingPermissions: string[];
  /** Переводы lastPreview и auth; store подставляет язык интерфейса, когда чат приходит с сервера. */
  l10n?: L10n;
};

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'persistent';

export type ContextSummary = {
  percentage: number; totalTokens: number; maxTokens: number; at: string;
  model?: string; effort?: string; modelWindow?: number; compactAt?: number;
  /** Предел автосжатия, с которым работала сессия; null — как на компьютере, нет поля — прежний сервер. */
  compactWindow?: number | null;
};

/** Окно лимита аккаунта: израсходовано в процентах, сброс — секунды Unix. */
export type LimitWindow = { usedPercent: number; resetsAt: number };
/** Лимиты аккаунта; окна, о которых движок не сообщил, отсутствуют. at — когда получены (мс). */
export type UsageLimits = { fiveHour?: LimitWindow; week?: LimitWindow; at: number };

export type ModelInfo = {
  value: string;
  displayName: string;
  description: string;
  resolvedModel?: string;
  effortLevels: EffortLevel[];
  supportsFast?: boolean;
};

export type ContextUsage =
  | { live: false; summary: ContextSummary | null }
  | {
      live: true;
      summary: ContextSummary;
      model: string;
      categories: { id?: string; name: string; tokens: number; kind: 'used' | 'free' | 'buffer' | 'deferred' }[];
      memoryFiles: { path: string; type: string; tokens: number }[];
      autoCompactThreshold?: number;
      isAutoCompactEnabled: boolean;
    };

export type FoldersInfo = {
  configFile: string;
  roots: string[];
  projects: { name: string; path: string; auto: boolean }[];
};

/** Подключённые устройства: у каждого свой ключ, основной токен из config.json — отдельно. */
export type DeviceInfo = { id: string; name: string; createdAt: string; lastSeenAt?: string; online: boolean; current: boolean };
/** Строка окна «Агенты»: что запускает сервер и выполнен ли вход. */
export type AgentStatus = {
  id: string; name: string; product: string; isDefault: boolean;
  state: 'ready' | 'signedOut' | 'unavailable';
  account?: string; version?: string; latest?: string; outdated?: boolean;
  updateCommand?: string; loginCommand?: string;
};

export type DevicesInfo = { owner: { current: boolean }; devices: DeviceInfo[] };
/** Одноразовый код для QR-ссылки. id — открытое имя приглашения: по нему его отменяют и узнают о входе. */
export type DeviceInvite = { id: string; code: string; expiresIn: number };

export type ConnectInfo = {
  tailscale: { state: 'missing' | 'stopped' | 'running'; dnsName?: string; serveUrl?: string };
};

/** Картинка к сообщению: base64 без префикса data:. */
export type ImageUpload = { mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; data: string };

/** Вопрос агента с вариантами (у Claude — AskUserQuestion). */
export type AskQuestion = {
  question: string;
  /** Короткая метка, до 12 символов. */
  header: string;
  options: { label: string; description: string }[];
  multiSelect: boolean;
};

export type HookDetails = {
  handler?: 'command' | 'mcpTool' | 'prompt' | 'agent';
  mode?: 'sync' | 'async';
  scope?: 'thread' | 'turn';
  source?: 'system' | 'user' | 'project' | 'mdm' | 'sessionFlags' | 'plugin' | 'cloudRequirements'
    | 'cloudManagedConfig' | 'legacyManagedConfigFile' | 'legacyManagedConfigMdm' | 'unknown';
  startedAt?: number;
  completedAt?: number;
  counts?: Partial<Record<'warning' | 'stop' | 'feedback' | 'context' | 'error' | 'other', number>>;
};

/** Переписка агентов: у записи user — кто написал этому чату, у assistant — кому написал его агент. reply — ответ на сообщение отсюда, project — имя проекта, если он другой. */
export type Peer = { chatId: string; title: string; agent: string; project?: string; reply?: boolean };

/** Субагент чата: помощник, которого запустил его агент. Лента у него своя. */
export type Subagent = {
  id: string;
  title: string;
  /** Вызов инструмента, которым его запустили. */
  toolUseId?: string;
  status: 'running' | 'done' | 'failed' | 'stopped';
  startedAt: string;
  endedAt?: string;
  /** Что делает сейчас. */
  last?: { name: string; summary: string };
  /** Остановлен человеком: сообщения больше не получает. */
  locked?: boolean;
  /** Закончил, а список после этого ещё не открывали. */
  fresh?: boolean;
  /** Работал до появления лент: сколько он работал, неизвестно. */
  old?: boolean;
};

export type Entry =
  | { kind: 'hook'; runId: string; event: string; title: string; status: 'running' | 'completed' | 'failed' | 'blocked' | 'stopped'; durationMs?: number; details?: HookDetails }
  /** sendId — номер отправки этого клиента, sentAt — когда написано, если связь пропадала. */
  | { kind: 'user'; text: string; images?: string[]; delivery?: 'queue' | 'steer'; peer?: Peer; sendId?: string; sentAt?: string;
      /** Сообщение для субагента: его передаёт агент чата. */
      to?: { id: string; title: string };
      /** То же сообщение в ленте субагента. */
      relay?: string }
  /** Передано ли субагенту сообщение relay. */
  | { kind: 'relayed'; relay: string; ok: boolean }
  | { kind: 'assistant'; text: string; startedAfterSeq?: number; peer?: Peer }
  | { kind: 'tool_use'; toolUseId: string; name: string; summary: string }
  | { kind: 'tool_result'; toolUseId: string; isError: boolean; preview: string; images?: string[] }
  | {
      kind: 'permission';
      requestId: string;
      toolName: string;
      title: string;
      detail: string;
      canAlways: boolean;
      always?: { rule: string; scope: string };
      /** Вызов инструмента, о котором запрос. В старых записях нет. */
      toolUseId?: string;
      /** Спрашивает субагент. */
      subagent?: { id: string; title: string };
      /** Не разрешение, а вопросы агента: ответить или не отвечать. */
      questions?: AskQuestion[];
    }
  | {
      kind: 'permission_answer';
      requestId: string;
      outcome: 'allow' | 'deny' | 'cancelled';
      /** Твои ответы на вопросы: текст вопроса → ответ. */
      answers?: Record<string, string>;
    }
  | {
      kind: 'result';
      ok: boolean;
      /** Ход остановлен тобой («Стоп»), а не упал. */
      stopped?: boolean;
      subtype: string;
      costUsd?: number;
      durationMs: number;
      numTurns: number;
      errors?: string[];
    }
  /** Ответы с номерами seqs доставлены агенту другого чата. */
  | { kind: 'replied'; seqs: number[]; peer: Peer }
  | { kind: 'error'; text: string }
  /** code 'interrupted' — the turn was cut off (server restart, agent process died): offer «Continue». */
  | { kind: 'system'; text: string; code?: 'interrupted' };

/**
 * Server-made text in other languages: l10n.ru.title is the Russian for the entry's English title.
 * Entries are shared by devices with different languages, so the server stores every language.
 * Read with loc(entry, 'title', entry.title) from i18n. Older entries have no l10n.
 */
export type L10n = Partial<Record<string, Record<string, string>>>;

export type StoredEntry = Entry & { seq: number; at: string; l10n?: L10n };

export type SessionInfo = { sessionId: string; title: string; lastModified: number; chatId: string | null };

export type ServerEvent =
  | ({ type: 'toolSettings' } & ToolSettings)
  | { type: 'hello'; serverTime: string }
  | { type: 'chat'; chat: Chat }
  | { type: 'entry'; chatId: string; entry: StoredEntry }
  | { type: 'delta'; chatId: string; text: string; startedAfterSeq?: number }
  | { type: 'activity'; chatId: string; status: string | null }
  | { type: 'subagent'; chatId: string; subagent: Subagent }
  | { type: 'devices'; paired?: { invite: string; name: string } };
