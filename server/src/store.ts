import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AskQuestion, ContextSummary, EffortLevel, PermissionMode } from './engine.js';
import { errorTexts } from './errors.js';
import { dropL10n, l10nOf, localized, mergeL10n, t, texts, textsOf, type Key, type L10n, type Params } from './i18n/index.js';
import { Subagents } from './subagents.js';

/** idle — ждёт тебя, working — агент работает, waiting — нужен ответ на запрос разрешения. */
export type ChatStatus = 'idle' | 'working' | 'waiting' | 'error';

export type ImageScope = 'current' | 'projects' | 'all';
export function isImageScope(value: unknown): value is ImageScope {
  return value === 'current' || value === 'projects' || value === 'all';
}

export type Chat = {
  nextSettings?: {
    mode?: { permissionMode: PermissionMode; fullAuto: boolean; fullAccess: boolean };
    model?: string | null;
    effort?: EffortLevel | null;
    fast?: boolean;
  };
  messageMode?: 'queue' | 'steer';
  /** Очередь выбрана в меню. Без отметки 'queue' значит «не выбирали»: режим по умолчанию задаёт движок. */
  queuePicked?: boolean;
  confirmations?: { double: boolean; scroll: boolean };
  /** Не запускать хуки в чатах Claude этого проекта. */
  hooksOff?: boolean;
  /** Окно автосжатия этого чата в токенах; нет — как настроен агент на компьютере. */
  compactWindow?: number;
  /** Когда предел выбрали в этом чате сами; нет — достался при создании чата. */
  compactWindowAt?: string;
  id: string;
  projectId: string;
  /** Какой движок ведёт чат ('claude', 'codex'); нет — чат старый, его вёл Claude. */
  engine?: string;
  title: string;
  /** Сессия движка, которую продолжает этот чат. */
  sessionId: string;
  /** Сессия уже создана на диске (был хотя бы один ход) — тогда её продолжаем через resume. */
  started: boolean;
  permissionMode: PermissionMode;
  fullAuto?: boolean;
  fullAccess?: boolean;
  /** Модель, на которой агент отвечает сейчас (по данным движка). */
  model?: string;
  /** Модель, которую ты выбрал (значение из списка моделей); нет — модель по умолчанию. */
  modelChoice?: string;
  fast?: boolean;
  /** Усилие (effort); нет — по умолчанию для модели. */
  effort?: EffortLevel;
  /** Заполненность контекста после последнего хода. */
  context?: ContextSummary;
  /** Как движок вошёл — для людей: «аккаунт Claude (подписка)». */
  auth?: string;
  /** Сырое значение входа от движка (у Claude: 'none' — вход claude.ai, 'ANTHROPIC_API_KEY' — ключ API). */
  apiKeySource?: string;
  archived: boolean;
  status: ChatStatus;
  /** Есть ответ или вопрос, который ты ещё не видел. */
  unread: boolean;
  /** Последнее слово за агентом, и это вопрос тебе (обычным текстом, не карточкой). */
  asks?: boolean;
  /** Вопрос человеку, на который он ещё не ответил. asks меняет и ход по письму другого агента, отсюда его возвращаем. */
  asked?: boolean;
  createdAt: string;
  updatedAt: string;
  /** Оценка стоимости сессии в USD по ценам API (при подписке это не счёт). */
  costUsd?: number;
  lastPreview?: string;
  lastSeq: number;
  /** Переводы lastPreview и auth: в полях английский, здесь остальные языки (i18n). */
  l10n?: L10n;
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

/**
 * Переписка агентов. У записи user — кто написал этому чату, у assistant — кому написал его агент.
 * reply — это ответ на сообщение отсюда, project — имя проекта, если он другой.
 * Названия сохраняем: чат могут переименовать, а проект убрать.
 */
export type Peer = { chatId: string; title: string; agent: string; project?: string; reply?: boolean };

type EntryBody =
  | { kind: 'hook'; runId: string; event: string; title: string; status: 'running' | 'completed' | 'failed' | 'blocked' | 'stopped'; durationMs?: number; details?: HookDetails }
  /** sendId — номер отправки у клиента: повтор с ним не станет вторым сообщением. sentAt — когда написано, если связь пропадала и сообщение пришло позже. */
  | { kind: 'user'; text: string; images?: string[]; delivery?: 'queue' | 'steer'; peer?: Peer; sendId?: string; sentAt?: string;
      /** Сообщение для субагента: передаёт его агент этого чата. */
      to?: { id: string; title: string };
      /** То же сообщение в ленте субагента. Дошло ли оно, скажет запись relayed с этим номером. */
      relay?: string }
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
      /** Что сохранит «Разрешать всегда»: точное правило и где оно будет действовать. */
      always?: { rule: string; scope: string };
      /** Вызов инструмента, о котором запрос (toolUseId записи tool_use). В старых записях нет. */
      toolUseId?: string;
      /** Спрашивает субагент, а не сам агент чата. */
      subagent?: { id: string; title: string };
      /** Это не разрешение, а вопросы агента с вариантами ответа. */
      questions?: AskQuestion[];
    }
  | {
      kind: 'permission_answer';
      requestId: string;
      outcome: 'allow' | 'deny' | 'cancelled';
      /** Что ты ответил на вопросы: текст вопроса → ответ. */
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
  /** Ответы с номерами seqs доставлены агенту другого чата: приложение покажет их его собеседнику, а не человеку. */
  | { kind: 'replied'; seqs: number[]; peer: Peer }
  | { kind: 'error'; text: string }
  /** code 'interrupted' — ход оборвался (перезапуск сервера, процесс агента упал): приложение предложит «Продолжить». */
  | { kind: 'system'; text: string; code?: 'interrupted' };

/**
 * Запись ленты. Тексты для людей, которые пишет сам сервер, хранятся на всех языках:
 * в поле — английский, в l10n.<язык>.<поле> — остальные ('title', 'always.scope', 'errors.0').
 */
export type Entry = EntryBody & { l10n?: L10n };

export type StoredEntry = Entry & { seq: number; at: string };

/** Служебное сообщение в чате на всех языках. */
export function notice(key: Key, params?: Params, code?: 'interrupted'): Entry {
  return { kind: 'system', ...localized({ text: texts(key, params) }), ...(code ? { code } : {}) };
}

/** Отметка в списке чатов, когда ход оборвался: вопрос человеку, заданный раньше, всё ещё ждёт. */
export const openQuestion = (chat: Chat) => (chat.asked ? { asks: true, unread: true } : { asks: false });

/** Ошибка в чате на всех языках. */
export function errorEntry(err: unknown): Entry {
  return { kind: 'error', ...localized({ text: errorTexts(err) }) };
}

type Listeners = {
  onChat: (chat: Chat) => void;
  onEntry: (chatId: string, entry: StoredEntry) => void;
};

const PREVIEW_LEN = 140;

/** Превью для списка чатов: markdown без разметки, в одну строку. */
function plainText(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/\*\*|`/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Агент закончил вопросом: «?» в последнем абзаце. После вопроса часто идёт пояснение
 * («Выложить сейчас? Вместе с ним уйдёт и остальное»), поэтому смотрим не только на последний знак.
 * Код не считается, а в ссылках (page?id=1) после «?» нет пробела.
 */
export function endsWithQuestion(md: string): boolean {
  const prose = md.replace(/```[\s\S]*?(```|$)/g, '').replace(/`[^`\n]*`/g, '');
  const last = prose.trim().split(/\n\s*\n/).pop()!;
  return /[?？؟][!?？)\]»”"'’*_~]*(?=\s|$)/.test(last);
}

export class Store {
  private readonly toolsFile: string;
  private previews = true;
  private imageScope: ImageScope = 'current';
  private agentMail = false;
  private chats = new Map<string, Chat>();
  // Все чаты проекта, включая архивные, сохраняются вместе в chats.json.
  private readonly steerProjects = new Set<string>();
  private readonly chatsFile: string;
  private readonly entriesDir: string;
  readonly subagents: Subagents;

  constructor(dataDir: string, private readonly listeners: Listeners) {
    this.toolsFile = path.join(dataDir, 'tool-settings.json');
    if (existsSync(this.toolsFile)) {
      try {
        const settings = JSON.parse(readFileSync(this.toolsFile, 'utf8'));
        this.previews = settings?.codexImagePreviews !== false;
        if (isImageScope(settings?.codexImageScope)) this.imageScope = settings.codexImageScope;
        this.agentMail = settings?.agentMail === true;
      } catch (err) {
        // Испорченный файл настроек не должен мешать запуску — берём значения по умолчанию.
        console.warn(`tool-settings.json is unreadable, using defaults: ${(err as Error).message}`);
      }
    }
    this.chatsFile = path.join(dataDir, 'chats.json');
    this.entriesDir = path.join(dataDir, 'entries');
    mkdirSync(this.entriesDir, { recursive: true });
    this.subagents = new Subagents(path.join(dataDir, 'subagents'), listeners.onEntry);
    if (existsSync(this.chatsFile)) {
      const list = JSON.parse(readFileSync(this.chatsFile, 'utf8')) as Chat[];
      // В старых данных выбор делался по чатам. При разногласиях оставляем очередь.
      for (const chat of list) if (chat.messageMode === 'steer') this.steerProjects.add(chat.projectId);
      for (const chat of list) if (chat.messageMode !== 'steer') this.steerProjects.delete(chat.projectId);
      for (const chat of list) {
        chat.messageMode = this.steerProjects.has(chat.projectId) ? 'steer' : 'queue';
        this.chats.set(chat.id, chat);
      }
    }
  }

  /** После перезапуска сервера ни один ход не продолжается. */
  recoverAfterRestart(): void {
    for (const chat of this.chats.values()) {
      if (chat.status === 'working' || chat.status === 'waiting') {
        this.append(chat.id, notice('serverRestarted', undefined, 'interrupted'));
        if (chat.nextSettings) this.append(chat.id, notice('queuedCancelledRestart'));
        this.update(chat.id, { status: 'idle', nextSettings: undefined, ...openQuestion(chat) });
      }
    }
  }

  toolSettings() { return { codexImagePreviews: this.previews, codexImageScope: this.imageScope, agentMail: this.agentMail }; }

  setToolPreviews(enabled = this.previews, scope = this.imageScope) {
    writeAtomic(this.toolsFile, JSON.stringify({ ...this.toolSettings(), codexImagePreviews: enabled, codexImageScope: scope }));
    this.previews = enabled;
    this.imageScope = scope;
    return this.toolSettings();
  }

  setAgentMail(enabled: boolean) {
    writeAtomic(this.toolsFile, JSON.stringify({ ...this.toolSettings(), agentMail: enabled }));
    this.agentMail = enabled;
    return this.toolSettings();
  }

  list(includeArchived: boolean): Chat[] {
    return [...this.chats.values()]
      .filter((c) => includeArchived || !c.archived)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(id: string): Chat | undefined {
    return this.chats.get(id);
  }

  setProjectMessageMode(projectId: string, mode: 'queue' | 'steer'): void {
    const chats = [...this.chats.values()].filter(c => c.projectId === projectId);
    if (!chats.length) return;
    if (mode === 'steer') this.steerProjects.add(projectId);
    else this.steerProjects.delete(projectId);
    for (const chat of chats) {
      chat.messageMode = mode;
      chat.queuePicked = mode === 'queue' || undefined;
    }
    this.persist();
    for (const chat of chats) this.listeners.onChat(chat);
  }

  setConfirmations(projectId: string, value: NonNullable<Chat['confirmations']>): void {
    const chats = [...this.chats.values()].filter(c => c.projectId === projectId);
    for (const chat of chats) chat.confirmations = value;
    this.persist();
    for (const chat of chats) this.listeners.onChat(chat);
  }

  setHooksOff(projectId: string, off: boolean): void {
    const chats = [...this.chats.values()].filter(c => c.projectId === projectId);
    for (const chat of chats) chat.hooksOff = off || undefined;
    this.persist();
    for (const chat of chats) this.listeners.onChat(chat);
  }

  findBySession(sessionId: string): Chat | undefined {
    for (const chat of this.chats.values()) if (chat.sessionId === sessionId) return chat;
    return undefined;
  }

  create(input: {
    projectId: string;
    engine: string;
    title: string;
    permissionMode: PermissionMode;
    sessionId?: string;
    started?: boolean;
    compactWindow?: number;
  }): Chat {
    const now = new Date().toISOString();
    const chat: Chat = {
      id: randomUUID(),
      projectId: input.projectId,
      messageMode: this.steerProjects.has(input.projectId) ? 'steer' : 'queue',
      queuePicked: [...this.chats.values()].find(c => c.projectId === input.projectId)?.queuePicked,
      confirmations: [...this.chats.values()].find(c => c.projectId === input.projectId)?.confirmations,
      hooksOff: [...this.chats.values()].find(c => c.projectId === input.projectId)?.hooksOff,
      compactWindow: input.compactWindow,
      engine: input.engine,
      title: input.title,
      sessionId: input.sessionId ?? randomUUID(),
      started: input.started ?? false,
      permissionMode: input.permissionMode,
      archived: false,
      status: 'idle',
      unread: false,
      createdAt: now,
      updatedAt: now,
      lastSeq: 0,
    };
    this.chats.set(chat.id, chat);
    this.persist();
    this.listeners.onChat(chat);
    return chat;
  }

  update(id: string, patch: Partial<Omit<Chat, 'id' | 'lastSeq'>>, touch = false): Chat {
    const chat = this.chats.get(id);
    if (!chat) throw new Error(`chat ${id} not found`);
    Object.assign(chat, patch);
    if (touch) chat.updatedAt = new Date().toISOString();
    this.persist();
    this.listeners.onChat(chat);
    return chat;
  }

  private sent = new Map<string, Set<string>>();

  /** Чат уже принял эту отправку. Номера лежат в ленте, поэтому известны и после перезапуска. */
  wasSent(chatId: string, sendId: string): boolean {
    let ids = this.sent.get(chatId);
    if (!ids) this.sent.set(chatId, ids = new Set(this.entries(chatId).flatMap((e) => (e.kind === 'user' && e.sendId ? [e.sendId] : []))));
    return ids.has(sendId);
  }

  append(chatId: string, entry: Entry): StoredEntry {
    const chat = this.chats.get(chatId);
    if (!chat) throw new Error(`chat ${chatId} not found`);
    const stored = { ...entry, seq: ++chat.lastSeq, at: new Date().toISOString() } as StoredEntry;
    appendFileSync(this.entriesFile(chatId), JSON.stringify(stored) + '\n', 'utf8');
    if (entry.kind === 'user' && entry.sendId) this.sent.get(chatId)?.add(entry.sendId);
    chat.updatedAt = stored.at;
    if (entry.kind === 'user' || entry.kind === 'assistant') {
      const preview = textsOf((lang) => {
        const source = entry.l10n?.[lang]?.text ?? entry.text;
        const text = (plainText(source) || (entry.kind === 'user' && entry.images?.length ? t(lang, 'previewImage') : '')).slice(0, PREVIEW_LEN);
        if (entry.kind === 'user' && entry.peer) return `${entry.peer.agent}: ${text}`;
        return entry.kind === 'user' ? t(lang, 'previewYou', { text }) : text;
      });
      chat.lastPreview = preview.en;
      chat.l10n = mergeL10n(dropL10n(chat.l10n, ['lastPreview']), l10nOf({ lastPreview: preview }));
    }
    // Вызов инструмента после вопроса — агент не ждал ответа и пошёл дальше.
    if (entry.kind === 'assistant' && !entry.peer) chat.asks = endsWithQuestion(entry.text);
    else if ((entry.kind === 'user' && !entry.peer) || entry.kind === 'tool_use') chat.asks = false;
    this.persist();
    this.listeners.onEntry(chatId, stored);
    return stored;
  }

  entries(chatId: string, afterSeq = 0): StoredEntry[] {
    return readEntries(this.entriesFile(chatId), afterSeq);
  }

  page(chatId: string, query: PageQuery): StoredEntry[] {
    return readPage(this.entriesFile(chatId), query);
  }

  private entriesFile(chatId: string): string {
    return path.join(this.entriesDir, `${chatId}.jsonl`);
  }

  private persist(): void {
    writeAtomic(this.chatsFile, JSON.stringify([...this.chats.values()], null, 1));
  }
}

export function readEntries(file: string, afterSeq = 0): StoredEntry[] {
  if (!existsSync(file)) return [];
  const out: StoredEntry[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line) as StoredEntry;
    if (entry.seq > afterSeq) out.push(entry);
  }
  return out;
}

export type PageQuery = { after?: number; before?: number; limit: number; keep?: readonly string[] };

/**
 * Порция ленты с конца: последние limit записей с seq в (after, before). Файл идёт по seq,
 * поэтому разбираем его с хвоста и останавливаемся, как только набрали нужное.
 * Окно расширяется назад, пока в него не попадут все записи-запросы из keep:
 * карточка ожидающего разрешения должна найтись, даже если запрос был давно.
 */
export function readPage(file: string, { after = 0, before = Infinity, limit, keep = [] }: PageQuery): StoredEntry[] {
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, 'utf8').split('\n');
  const missing = new Set(keep);
  const out: StoredEntry[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue;
    const entry = JSON.parse(lines[i]) as StoredEntry;
    if (entry.seq >= before) continue;
    if (entry.seq <= after || (out.length >= limit && !missing.size)) break;
    out.push(entry);
    if (entry.kind === 'permission') missing.delete(entry.requestId);
  }
  return out.reverse();
}

export function writeAtomic(file: string, json: string): void {
  const tmp = file + '.tmp';
  try {
    writeFileSync(tmp, json, 'utf8');
    renameSync(tmp, file);
  } catch {
    // На Windows rename иногда мешает антивирус — пишем напрямую.
    writeFileSync(file, json, 'utf8');
  }
}
