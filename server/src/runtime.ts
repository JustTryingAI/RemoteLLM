import { randomUUID } from 'node:crypto';
import {
  getSessionInfo,
  getSessionMessages,
  listSessions,
  query,
  type CanUseTool,
  type ModelInfo,
  type PermissionMode,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { CLIENT_PERMISSION_MODES, type Config, type Project } from './config.js';
import { assistantEntries, historyEntries, permissionDetail, toolResultEntries } from './convert.js';
import { errorText, HttpError } from './errors.js';
import { readImageFile, type ImageFile, type ImageType, type Media } from './media.js';
import { refreshProjects } from './projects.js';
import { AsyncQueue } from './queue.js';
import { EFFORT_LEVELS, type Chat, type EffortLevel, type Store } from './store.js';

/** Модель в списке для телефона. */
export type ModelView = {
  value: string;
  displayName: string;
  description: string;
  resolvedModel?: string;
  effortLevels: EffortLevel[];
};

export type OutgoingImage = { type: ImageType; data: Buffer };

const MODELS_TTL_MS = 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 60_000;

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new HttpError(504, `${what}: Claude Code не ответил`)), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

export type ServerEvent =
  | { type: 'delta'; chatId: string; text: string }
  | { type: 'activity'; chatId: string; status: string | null };

/** Живой процесс Claude Code для одного чата. */
type Live = {
  q: Query;
  input: AsyncQueue<SDKUserMessage>;
  done: Promise<void>;
  idleTimer?: NodeJS.Timeout;
  closing: boolean;
  /** Ты нажал «Стоп» — следующий result этого хода не ошибка, а остановка. */
  interrupted?: boolean;
  /**
   * total_cost_usd в SDK — нарастающий итог этого query(). После перезапуска процесса он
   * может начаться заново, тогда прибавляем прежний итог чата.
   */
  costOffset?: number;
};

type Pending = {
  chatId: string;
  toolUseID: string;
  suggestions?: PermissionUpdate[];
  canAlways: boolean;
  resolve: (r: PermissionResult) => void;
};

export type PendingView = { requestId: string; chatId: string };

const DEFAULT_TITLE = 'Новый чат';

const SCOPE_TEXT: Record<string, string> = {
  session: 'до конца этой сессии',
  localSettings: 'в этом проекте, только на этом ноутбуке',
  projectSettings: 'в этом проекте',
  userSettings: 'во всех проектах',
  cliArg: 'для этого запуска',
};

/**
 * Что именно сохранит «Разрешать всегда» — показываем человеку точное правило,
 * как его предложил Claude Code. Если правило описать нельзя, опцию не даём.
 */
function describeAlways(suggestions: PermissionUpdate[] | undefined): { rule: string; scope: string } | undefined {
  if (!suggestions?.length) return undefined;
  const rules: string[] = [];
  const scopes = new Set<string>();
  for (const s of suggestions) {
    if (s.type === 'addRules' && s.behavior === 'allow') {
      for (const r of s.rules) rules.push(r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName);
    } else if (s.type === 'addDirectories') {
      rules.push(`доступ к папкам: ${s.directories.join(', ')}`);
    } else if (s.type === 'setMode') {
      rules.push(`режим: ${s.mode}`);
    } else {
      return undefined; // замена/удаление правил — не показываем как «разрешать всегда»
    }
    scopes.add(SCOPE_TEXT[s.destination] ?? s.destination);
  }
  if (!rules.length) return undefined;
  return { rule: rules.join('\n'), scope: [...scopes].join('; ') };
}
const IMPORT_HISTORY_LIMIT = 400;

/** Служебные строки SDK вроде «[ede_diagnostic] …» человеку не нужны. */
function visibleErrors(errors: string[] | undefined): string[] {
  return (errors ?? []).filter((e) => e.trim() && !e.startsWith('[ede_diagnostic]'));
}

export class Runtime {
  private live = new Map<string, Live>();
  private pending = new Map<string, Pending>();
  private modelsCache?: { at: number; list: Promise<ModelView[]> };

  constructor(
    private readonly cfg: Config,
    private readonly store: Store,
    private readonly media: Media,
    private readonly emit: (ev: ServerEvent) => void,
  ) {}

  private readonly saveImage = (block: unknown) => this.media.saveBlock(block);

  project(id: string): Project {
    let p = this.cfg.projects.find((x) => x.id === id);
    if (!p) {
      // Может быть, проект появился только что (первая сессия Claude Code в новой папке).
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

  isLive(chatId: string): boolean {
    const live = this.live.get(chatId);
    return !!live && !live.closing;
  }

  pendingFor(chatId: string): string[] {
    return [...this.pending].filter(([, p]) => p.chatId === chatId).map(([id]) => id);
  }

  createChat(projectId: string, title?: string, mode?: PermissionMode): Chat {
    this.project(projectId);
    const permissionMode = mode ?? this.cfg.defaultPermissionMode;
    this.assertMode(permissionMode);
    return this.store.create({ projectId, title: title?.trim() || DEFAULT_TITLE, permissionMode });
  }

  async send(chatId: string, text: string, images: OutgoingImage[] = []): Promise<void> {
    const chat = this.chat(chatId);
    if (chat.archived) throw new HttpError(409, 'Чат в архиве — сначала верни его из архива');

    let live = this.live.get(chatId);
    if (live?.closing) {
      await live.done;
      live = undefined;
    }
    live ??= this.start(chat);
    clearTimeout(live.idleTimer);
    if (chat.status !== 'working' && chat.status !== 'waiting') live.interrupted = false;

    const ids = images.map((img) => this.media.save(img.data, img.type));
    this.store.append(chatId, { kind: 'user', text, ...(ids.length ? { images: ids } : {}) });
    if (chat.title === DEFAULT_TITLE) {
      const title = text.replace(/\s+/g, ' ').trim().slice(0, 60) || (images.length ? 'Картинка' : '');
      this.store.update(chatId, { title: title || DEFAULT_TITLE });
    }
    const content = images.length
      ? [
          ...images.map((img) => ({
            type: 'image' as const,
            source: { type: 'base64' as const, media_type: img.type, data: img.data.toString('base64') },
          })),
          ...(text.trim() ? [{ type: 'text' as const, text }] : []),
        ]
      : text;
    live.input.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null });
    this.store.update(chatId, { status: 'working', unread: false }, true);
  }

  async interrupt(chatId: string): Promise<boolean> {
    this.chat(chatId);
    for (const id of this.pendingFor(chatId)) {
      this.finishPending(id, { behavior: 'deny', message: 'Пользователь остановил выполнение', interrupt: true }, 'deny');
    }
    const live = this.live.get(chatId);
    if (!live || live.closing) return false;
    live.interrupted = true;
    await live.q.interrupt();
    return true;
  }

  answer(chatId: string, requestId: string, decision: 'allow' | 'deny', always: boolean, message?: string): void {
    const p = this.pending.get(requestId);
    if (!p || p.chatId !== chatId) throw new HttpError(404, 'Запрос уже обработан или не найден');
    const result: PermissionResult =
      decision === 'allow'
        ? { behavior: 'allow', ...(always && p.canAlways && p.suggestions ? { updatedPermissions: p.suggestions } : {}) }
        : { behavior: 'deny', message: message?.trim() || 'Пользователь отклонил это действие' };
    this.finishPending(requestId, result, decision);
  }

  async setPermissionMode(chatId: string, mode: PermissionMode): Promise<void> {
    this.assertMode(mode);
    this.chat(chatId);
    this.store.update(chatId, { permissionMode: mode });
    const live = this.live.get(chatId);
    if (live && !live.closing) await live.q.setPermissionMode(mode);
  }

  /** Выбрать модель (значение из models()); undefined — модель по умолчанию. */
  async setModel(chatId: string, model: string | undefined): Promise<void> {
    this.chat(chatId);
    const known = model ? (await this.models()).find((m) => m.value === model) : undefined;
    if (model && !known) throw new HttpError(400, `Модель ${model} недоступна`);
    const live = this.live.get(chatId);
    if (live && !live.closing) await live.q.setModel(model);
    this.store.update(chatId, { modelChoice: model, ...(known?.resolvedModel ? { model: known.resolvedModel } : {}) });
  }

  /** Усилие (effort); undefined — по умолчанию для модели. */
  async setEffort(chatId: string, effort: EffortLevel | undefined): Promise<void> {
    this.chat(chatId);
    if (effort && !EFFORT_LEVELS.includes(effort)) throw new HttpError(400, `Усилие ${effort} не поддерживается`);
    const live = this.live.get(chatId);
    if (live && !live.closing) await live.q.applyFlagSettings({ effortLevel: effort ?? null });
    this.store.update(chatId, { effort });
  }

  /** Модели, доступные этому входу Claude Code. Кешируем на час. */
  models(): Promise<ModelView[]> {
    if (this.modelsCache && Date.now() - this.modelsCache.at < MODELS_TTL_MS) return this.modelsCache.list;
    const live = [...this.live.values()].find((l) => !l.closing);
    const list = (live ? live.q.supportedModels() : this.probe((q) => q.supportedModels()))
      .then((models) => models.map(modelView))
      .catch((err) => {
        this.modelsCache = undefined;
        throw err;
      });
    this.modelsCache = { at: Date.now(), list };
    return list;
  }

  /**
   * Заполненность контекста. У активного чата — подробно, по категориям, как /context;
   * у закрытого — итог после последнего хода.
   */
  async contextUsage(chatId: string) {
    const chat = this.chat(chatId);
    const live = this.live.get(chatId);
    if (!live || live.closing) return { live: false as const, summary: chat.context ?? null };
    const u = await withTimeout(live.q.getContextUsage({ detail: 'full' }), PROBE_TIMEOUT_MS, 'Контекст');
    const summary = { percentage: u.percentage, totalTokens: u.totalTokens, maxTokens: u.maxTokens, at: new Date().toISOString() };
    this.store.update(chatId, { context: summary });
    return {
      live: true as const,
      summary,
      model: u.model,
      categories: u.categories
        .filter((c) => c.tokens > 0)
        .map((c) => ({ id: c.id, name: c.name, tokens: c.tokens, kind: c.kind })),
      memoryFiles: u.memoryFiles.map((f) => ({ path: f.path, type: f.type, tokens: f.tokens })),
      autoCompactThreshold: u.autoCompactThreshold,
      isAutoCompactEnabled: u.isAutoCompactEnabled,
    };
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

  /** Сессии Claude Code в папке проекта — в том числе созданные в десктопном приложении. */
  async projectSessions(projectId: string) {
    const project = this.project(projectId);
    const sessions = await listSessions({ dir: project.path, limit: 50 });
    return sessions.map((s) => ({
      sessionId: s.sessionId,
      title: s.customTitle || s.summary || s.firstPrompt || s.sessionId,
      lastModified: s.lastModified,
      chatId: this.store.findBySession(s.sessionId)?.id ?? null,
    }));
  }

  async importSession(projectId: string, sessionId: string): Promise<Chat> {
    const project = this.project(projectId);
    const existing = this.store.findBySession(sessionId);
    if (existing) return existing;

    const info = await getSessionInfo(sessionId, { dir: project.path });
    if (!info) throw new HttpError(404, 'Сессия не найдена в этом проекте');

    const chat = this.store.create({
      projectId,
      title: (info.customTitle || info.summary || info.firstPrompt || 'Импортированный чат').slice(0, 80),
      permissionMode: this.cfg.defaultPermissionMode,
      sessionId,
      started: true,
    });
    const messages = await getSessionMessages(sessionId, { dir: project.path });
    const entries = messages
      .filter((m) => !m.parent_tool_use_id)
      .flatMap((m) => historyEntries(m.type, m.message, this.saveImage))
      .slice(-IMPORT_HISTORY_LIMIT);
    for (const e of entries) this.store.append(chat.id, e);
    this.store.append(chat.id, {
      kind: 'system',
      text: 'Импортировано. Не пиши в эту сессию одновременно отсюда и из десктопного приложения.',
    });
    return chat;
  }

  shutdown(): void {
    for (const id of [...this.pending.keys()]) {
      this.finishPending(id, { behavior: 'deny', message: 'Сервер останавливается' }, 'cancelled');
    }
    for (const live of this.live.values()) this.close(live, 0);
  }

  // ---------------------------------------------------------------------------

  private assertMode(mode: PermissionMode): void {
    if (!CLIENT_PERMISSION_MODES.includes(mode)) throw new HttpError(400, `Режим ${mode} недоступен`);
  }

  /**
   * Переменные окружения для Claude Code. Убираем всё, что досталось от
   * родительской сессии Claude (если сервер запущен из неё), — иначе дочерний
   * процесс пойдёт через чужой прокси и чужую сессию. Способы входа, которые
   * ты задаёшь сам, оставляем: ANTHROPIC_API_KEY (оплата по ключу API),
   * CLAUDE_CODE_OAUTH_TOKEN (токен из `claude setup-token`), CLAUDE_CONFIG_DIR.
   */
  private childEnv(): Record<string, string | undefined> {
    const keep = new Set(['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR']);
    const env: Record<string, string | undefined> = { ...process.env };
    for (const key of Object.keys(env)) {
      if (keep.has(key.toUpperCase())) continue;
      if (/^CLAUDE/i.test(key) || key.toUpperCase() === 'ANTHROPIC_BASE_URL') delete env[key];
    }
    return env;
  }

  /** Короткий процесс Claude Code без сообщений — чтобы спросить список моделей. */
  private async probe<T>(fn: (q: Query) => Promise<T>): Promise<T> {
    const project = this.cfg.projects[0];
    if (!project) throw new HttpError(500, 'Нет ни одного проекта в настройках');
    const input = new AsyncQueue<SDKUserMessage>();
    const q = query({
      prompt: input,
      options: { cwd: project.path, settingSources: ['user', 'project', 'local'], env: this.childEnv() },
    });
    try {
      return await withTimeout(fn(q), PROBE_TIMEOUT_MS, 'Список моделей');
    } finally {
      input.close();
      q.close();
    }
  }

  private start(chat: Chat): Live {
    const project = this.project(chat.projectId);
    const input = new AsyncQueue<SDKUserMessage>();
    const canUseTool: CanUseTool = (toolName, toolInput, opts) => this.ask(chat.id, toolName, toolInput, opts);

    const q = query({
      prompt: input,
      options: {
        cwd: project.path,
        ...(chat.started ? { resume: chat.sessionId } : { sessionId: chat.sessionId }),
        permissionMode: chat.permissionMode,
        ...(chat.modelChoice ? { model: chat.modelChoice } : {}),
        ...(chat.effort ? { effort: chat.effort } : {}),
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        settingSources: ['user', 'project', 'local'],
        includePartialMessages: true,
        canUseTool,
        env: this.childEnv(),
        stderr: (data) => {
          const line = data.trim();
          if (line) console.error(`[claude ${chat.id.slice(0, 8)}] ${line}`);
        },
      },
    });

    const live: Live = { q, input, closing: false, done: Promise.resolve() };
    live.done = this.pump(chat.id, live);
    this.live.set(chat.id, live);
    return live;
  }

  private async pump(chatId: string, live: Live): Promise<void> {
    try {
      for await (const msg of live.q) this.handle(chatId, live, msg);
    } catch (err) {
      if (!live.closing) {
        this.store.append(chatId, { kind: 'error', text: errorText(err) });
        this.store.update(chatId, { status: 'error', unread: true });
      }
    } finally {
      clearTimeout(live.idleTimer);
      if (this.live.get(chatId) === live) this.live.delete(chatId);
      for (const id of this.pendingFor(chatId)) {
        this.finishPending(id, { behavior: 'deny', message: 'Сессия завершилась' }, 'cancelled');
      }
      const chat = this.store.get(chatId);
      if (chat && (chat.status === 'working' || chat.status === 'waiting')) {
        if (!live.closing) this.store.append(chatId, { kind: 'system', text: 'Процесс Claude завершился посреди хода.' });
        this.store.update(chatId, { status: 'idle' });
      }
    }
  }

  private handle(chatId: string, live: Live, msg: SDKMessage): void {
    switch (msg.type) {
      case 'system':
        if (msg.subtype === 'init') {
          this.store.update(chatId, {
            sessionId: msg.session_id,
            started: true,
            model: msg.model,
            apiKeySource: msg.apiKeySource,
          });
        } else if (msg.subtype === 'status') {
          this.emit({ type: 'activity', chatId, status: msg.status });
        } else if (msg.subtype === 'compact_boundary') {
          const m = msg.compact_metadata;
          const k = (n: number) => `${Math.round(n / 1000)} тыс.`;
          const sizes = m.post_tokens ? `${k(m.pre_tokens)} → ${k(m.post_tokens)} токенов` : `было ${k(m.pre_tokens)} токенов`;
          this.store.append(chatId, {
            kind: 'system',
            text: `${m.trigger === 'auto' ? 'Контекст сжат автоматически' : 'Контекст сжат'}: ${sizes}.`,
          });
        }
        return;

      case 'stream_event': {
        if (msg.parent_tool_use_id) return;
        const ev = msg.event;
        if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
          this.emit({ type: 'delta', chatId, text: ev.delta.text });
        }
        return;
      }

      case 'assistant': {
        if (msg.parent_tool_use_id) return;
        const model = msg.message.model;
        if (model && model !== '<synthetic>' && model !== this.store.get(chatId)?.model) this.store.update(chatId, { model });
        for (const e of assistantEntries(msg.message.content)) this.store.append(chatId, e);
        return;
      }

      case 'user':
        if (msg.parent_tool_use_id) return;
        for (const e of toolResultEntries(msg.message.content, this.saveImage)) this.store.append(chatId, e);
        return;

      case 'result': {
        const stopped = !!live.interrupted;
        live.interrupted = false;
        const ok = msg.subtype === 'success' && !msg.is_error;
        const before = this.store.get(chatId)?.costUsd ?? 0;
        live.costOffset ??= msg.total_cost_usd >= before ? 0 : before;
        const total = live.costOffset + msg.total_cost_usd;
        const errors = msg.subtype !== 'success' ? visibleErrors(msg.errors) : [];
        this.store.append(chatId, {
          kind: 'result',
          ok: ok || stopped,
          ...(stopped ? { stopped: true } : {}),
          subtype: msg.subtype,
          costUsd: Math.max(0, total - before),
          durationMs: msg.duration_ms,
          numTurns: msg.num_turns,
          ...(errors.length && !stopped ? { errors } : {}),
        });
        this.store.update(chatId, { status: ok || stopped ? 'idle' : 'error', unread: true, costUsd: total });
        this.armIdle(chatId, live);
        void this.refreshContext(chatId, live);
        return;
      }

      default:
        return;
    }
  }

  private ask(
    chatId: string,
    toolName: string,
    input: Record<string, unknown>,
    opts: Parameters<CanUseTool>[2],
  ): Promise<PermissionResult> {
    return new Promise((resolve) => {
      const requestId = randomUUID();
      const always = opts.suppressAlwaysAllowRule ? undefined : describeAlways(opts.suggestions);
      const canAlways = !!always;
      this.pending.set(requestId, {
        chatId,
        toolUseID: opts.toolUseID,
        suggestions: opts.suggestions,
        canAlways,
        resolve,
      });
      this.store.append(chatId, {
        kind: 'permission',
        requestId,
        toolName,
        title: opts.title || `Claude хочет использовать ${opts.displayName || toolName}`,
        detail: permissionDetail(toolName, input, opts.description),
        canAlways,
        ...(always ? { always } : {}),
      });
      this.store.update(chatId, { status: 'waiting', unread: true });
      opts.signal.addEventListener(
        'abort',
        () => this.finishPending(requestId, { behavior: 'deny', message: 'Запрос отменён' }, 'cancelled'),
        { once: true },
      );
    });
  }

  private finishPending(
    requestId: string,
    result: PermissionResult,
    outcome: 'allow' | 'deny' | 'cancelled',
  ): void {
    const p = this.pending.get(requestId);
    if (!p) return;
    this.pending.delete(requestId);
    this.store.append(p.chatId, { kind: 'permission_answer', requestId, outcome });
    const chat = this.store.get(p.chatId);
    if (chat?.status === 'waiting' && this.pendingFor(p.chatId).length === 0 && this.live.has(p.chatId)) {
      this.store.update(p.chatId, { status: 'working' });
    }
    p.resolve({ ...result, toolUseID: p.toolUseID });
  }

  /** После хода запоминаем, насколько заполнен контекст (дёшево: без подсчёта по категориям). */
  private async refreshContext(chatId: string, live: Live): Promise<void> {
    try {
      const u = await withTimeout(live.q.getContextUsage({ detail: 'summary' }), PROBE_TIMEOUT_MS, 'Контекст');
      if (!this.store.get(chatId)) return;
      this.store.update(chatId, {
        context: { percentage: u.percentage, totalTokens: u.totalTokens, maxTokens: u.maxTokens, at: new Date().toISOString() },
      });
    } catch {
      /* процесс мог закрыться — покажем прошлое значение */
    }
  }

  private armIdle(chatId: string, live: Live): void {
    clearTimeout(live.idleTimer);
    live.idleTimer = setTimeout(() => this.close(live), this.cfg.idleCloseMinutes * 60_000);
    live.idleTimer.unref();
  }

  /** Закрыть процесс Claude. История и сессия остаются — следующий ход продолжит её. */
  private close(live: Live, graceMs = 10_000): void {
    if (live.closing) return;
    live.closing = true;
    clearTimeout(live.idleTimer);
    live.input.close();
    if (graceMs === 0) {
      live.q.close();
      return;
    }
    // Запись остаётся в this.live, пока процесс не выйдет (её убирает pump),
    // чтобы новое сообщение дождалось выхода и не запустило второй процесс на ту же сессию.
    const force = setTimeout(() => live.q.close(), graceMs);
    force.unref();
    void live.done.finally(() => clearTimeout(force));
  }
}

function modelView(m: ModelInfo): ModelView {
  return {
    value: m.value,
    displayName: m.displayName,
    description: m.description,
    ...(m.resolvedModel ? { resolvedModel: m.resolvedModel } : {}),
    effortLevels: m.supportsEffort ? (m.supportedEffortLevels ?? []).filter((e) => EFFORT_LEVELS.includes(e)) : [],
  };
}
