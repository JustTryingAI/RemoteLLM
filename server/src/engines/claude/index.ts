/**
 * Движок Claude Code — через Claude Agent SDK. Образец для других движков:
 * всё, что знает про Claude, живёт здесь; обёртка (runtime.ts) видит только контракт engine.ts.
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, type UUID } from 'node:crypto';
import { MAIL_SERVER, MAIL_TOOLS } from '../../agentMail.js';
import {
  getSessionInfo,
  getSessionMessages,
  getSubagentMessages,
  listSessions,
  query,
  type CanUseTool,
  type ModelInfo,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type Settings,
} from '@anthropic-ai/claude-agent-sdk';
import {
  EFFORT_LEVELS,
  type AgentAbout,
  PERMISSION_MODES,
  type AskQuestion,
  type ContextDetail,
  type ContextSummary,
  type Engine,
  type EngineContext,
  type EngineSession,
  type ModelView,
  type OutgoingImage,
  type SessionOptions,
  type SessionSummary,
  type TurnResult,
  type UsageLimits,
} from '../../engine.js';
import { HttpError } from '../../errors.js';
import { localized, texts, textsOf, type Key, type Text } from '../../i18n/index.js';
import { HookRuns, hooksOffInFiles, listHooks } from './hooks.js';
import { ClaudeLimits } from './limits.js';
import { AsyncQueue } from '../../queue.js';
import { askQuestions, assistantEntries, historyEntries, permissionDetail, subagentEntries, toolResultEntries } from './convert.js';
import { Letters } from './letters.js';

const PROBE_TIMEOUT_MS = 60_000;
const CONTEXT_EVERY_MS = 5_000;
/** Сколько после итога ждать хода по непрочитанному уточнению. */
const STEER_SETTLE_MS = 1_500;

/** what — что спрашивали: «Контекст», «Список моделей», «Лимиты». */
function withTimeout<T>(p: Promise<T>, ms: number, what: Key): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new HttpError(504, 'engineTimeout', { what: texts(what) })), ms);
    p.then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e) => (clearTimeout(timer), reject(e)),
    );
  });
}

const SCOPE_TEXT: Record<string, Key> = {
  session: 'scopeSession',
  localSettings: 'scopeLocal',
  projectSettings: 'scopeProject',
  userSettings: 'scopeUser',
  cliArg: 'scopeCli',
};

/**
 * Что именно сохранит «Разрешать всегда» — показываем человеку точное правило,
 * как его предложил Claude Code. Если правило описать нельзя, опцию не даём.
 */
function describeAlways(suggestions: PermissionUpdate[] | undefined): { rule: Text; scope: Text } | undefined {
  if (!suggestions?.length) return undefined;
  const rules: Text[] = [];
  const scopes = new Map<string, Text>();
  for (const s of suggestions) {
    if (s.type === 'addRules' && s.behavior === 'allow') {
      for (const r of s.rules) rules.push(r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName);
    } else if (s.type === 'addDirectories') {
      rules.push(texts('alwaysDirs', { dirs: s.directories.join(', ') }));
    } else if (s.type === 'setMode') {
      rules.push(texts('alwaysMode', { mode: s.mode }));
    } else {
      return undefined; // замена/удаление правил — не показываем как «разрешать всегда»
    }
    const key = SCOPE_TEXT[s.destination];
    scopes.set(s.destination, key ? texts(key) : s.destination);
  }
  if (!rules.length) return undefined;
  const join = (list: Text[], sep: string) => textsOf((lang) => list.map((x) => (typeof x === 'string' ? x : x[lang])).join(sep));
  return { rule: join(rules, '\n'), scope: join([...scopes.values()], '; ') };
}

/** Служебные строки SDK вроде «[ede_diagnostic] …» человеку не нужны. */
function visibleErrors(errors: string[] | undefined): string[] {
  return (errors ?? []).filter((e) => e.trim() && !e.startsWith('[ede_diagnostic]'));
}

/**
 * Переменные окружения для Claude Code. Убираем всё, что досталось от
 * родительской сессии Claude (если сервер запущен из неё), — иначе дочерний
 * процесс пойдёт через чужой прокси и чужую сессию. Способы входа, которые
 * ты задаёшь сам, оставляем: ANTHROPIC_API_KEY (оплата по ключу API),
 * CLAUDE_CODE_OAUTH_TOKEN (токен из `claude setup-token`), CLAUDE_CONFIG_DIR.
 */
function childEnv(): Record<string, string | undefined> {
  const keep = new Set(['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR']);
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of Object.keys(env)) {
    if (keep.has(key.toUpperCase())) continue;
    if (/^CLAUDE/i.test(key) || key.toUpperCase() === 'ANTHROPIC_BASE_URL') delete env[key];
  }
  return env;
}

/**
 * Настройки только для этой сессии, они важнее файлов на компьютере.
 * Окно автосжатия действует лишь отсюда: на открытой сессии applyFlagSettings его принимает, но не меняет.
 */
export function sessionSettings(opts: Pick<SessionOptions, 'hooksOff' | 'compactWindow'>): { settings?: Settings } {
  if (!opts.hooksOff && !opts.compactWindow) return {};
  return {
    settings: {
      ...(opts.hooksOff ? { disableAllHooks: true } : {}),
      ...(opts.compactWindow ? { autoCompactWindow: opts.compactWindow } : {}),
    },
  };
}

/** Уровня persistent у Claude нет: runtime отклоняет его раньше, здесь это видно и типам. */
function sdkEffort(effort: SessionOptions['effort']) {
  return effort === 'persistent' ? undefined : effort;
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

/** Картинка из блока сообщения Claude ({type:'image', source:{type:'base64', ...}}). */
function imageBlockData(block: unknown): Buffer | undefined {
  const source = (block as { source?: { type?: unknown; data?: unknown } } | null)?.source;
  if (source?.type !== 'base64' || typeof source.data !== 'string') return undefined;
  return Buffer.from(source.data, 'base64');
}

function userMessage(text: string, images: OutgoingImage[]): SDKUserMessage {
  const content = images.length
    ? [
        ...images.map((img) => ({
          type: 'image' as const,
          source: { type: 'base64' as const, media_type: img.type, data: img.data.toString('base64') },
        })),
        ...(text.trim() ? [{ type: 'text' as const, text }] : []),
      ]
    : text;
  return { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null };
}

// --- Сессия ------------------------------------------------------------------

/** Экспорт — для тестов: они подают сюда события SDK. */
export class ClaudeSession implements EngineSession {
  readonly q: Query;
  readonly done: Promise<void>;
  private readonly input = new AsyncQueue<SDKUserMessage>();
  /**
   * total_cost_usd в SDK — нарастающий итог этого query(). После перезапуска процесса он
   * может начаться заново, тогда прибавляем прежний итог чата.
   */
  private costOffset?: number;
  /** Когда последний раз спрашивали про контекст. */
  private contextAskedAt = 0;
  /** Окна моделей по итогам ходов. Заполненность знает только окно автосжатия, оно бывает меньше. */
  private windows: Record<string, number> = {};
  private effort: SessionOptions['effort'];
  private costBefore: number;
  private readonly hookRuns = new HookRuns();
  /** Ход начат (init), итога ещё не было. */
  private inTurn = false;
  /** Агент что-то сделал после прошлого итога. */
  private acted = false;
  /** Сообщение человека отправлено, итога после него ещё не было. */
  private unanswered = false;
  /** Ключ хода: уточнение к уже законченному ходу не примем. */
  steerTarget: string = randomUUID();
  /** Сообщения, которые ждут конца хода. Отдаём по одному: каждому — свой ход. */
  private queue: { message: SDKUserMessage; messageId?: string }[] = [];
  /** Последнее отданное сообщение: его метка для SDK и messageId, если оно от другого агента. */
  private current?: UUID;
  private answering?: string;
  /** Уточнения, которых Claude ещё не прочитал. */
  private steers: UUID[] = [];
  /** Итог хода с уточнениями: ждём, остановится Claude или начнёт по ним новый ход. */
  private ending?: TurnResult;
  private endingTimer?: NodeJS.Timeout;
  /** Сообщения субагентам. */
  private readonly letters = new Letters();

  constructor(
    private readonly opts: SessionOptions,
    private readonly ctx: EngineContext,
    private readonly onClose: () => void,
    private readonly onLimits: (info: unknown) => void = () => {},
  ) {
    this.costBefore = opts.costUsd ?? 0;
    this.effort = opts.effort;
    const canUseTool: CanUseTool = (toolName, toolInput, o) => this.ask(toolName, toolInput, o);
    this.q = query({
      prompt: this.input,
      options: {
        cwd: opts.cwd,
        ...(opts.resume ? { resume: opts.sessionId } : { sessionId: opts.sessionId }),
        permissionMode: opts.permissionMode,
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.effort ? { effort: sdkEffort(opts.effort) } : {}),
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        settingSources: ['user', 'project', 'local'],
        includePartialMessages: true,
        includeHookEvents: true,
        // Без этого SDK присылает только действия субагентов, без их слов.
        forwardSubagentText: true,
        hooks: { PreToolUse: [{ matcher: 'SendMessage', hooks: [async (input) => this.letters.hook(input)] }] },
        ...sessionSettings(opts),
        canUseTool,
        ...(opts.mail ? {
          // Ключ передаём через окружение: настройки MCP видны в командной строке процесса.
          mcpServers: { [MAIL_SERVER]: { type: 'http' as const, url: opts.mail.url, headers: { Authorization: 'Bearer ${REMOTELLM_MAIL_KEY}' } } },
          allowedTools: MAIL_TOOLS.map((tool) => `mcp__${MAIL_SERVER}__${tool}`),
        } : {}),
        env: {
          ...childEnv(), CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1', ...(opts.chatId ? { REMOTELLM_CHAT_ID: opts.chatId } : {}),
          ...(opts.mail ? { REMOTELLM_MAIL_KEY: opts.mail.key } : {}),
        },
        stderr: (data) => {
          const line = data.trim();
          if (line) opts.events.log(line);
        },
      },
    });
    this.done = this.pump().finally(() => {
      this.input.close();
      onClose();
    });
  }

  private get busy(): boolean {
    return this.inTurn || this.unanswered || !!this.ending;
  }

  /** Сообщение, отданное Claude посреди хода, он прочитает в этом же ходе. Поэтому очередь держим сами. */
  send(text: string, images: OutgoingImage[], messageId?: string): void {
    const next = { message: userMessage(text, images), messageId };
    if (this.busy) this.queue.push(next);
    else this.push(next);
  }

  private push({ message, messageId }: { message: SDKUserMessage; messageId?: string }): void {
    this.unanswered = true;
    this.answering = messageId;
    this.current = randomUUID();
    this.input.push({ ...message, uuid: this.current });
  }

  async title(text: string): Promise<string | undefined> {
    // Метода нет в типах SDK. Без него у чата остаются первые слова сообщения.
    const q = this.q as Query & { generateSessionTitle?: (description: string, options: { persist: boolean }) => Promise<string | null> };
    return (await q.generateSessionTitle?.(text, { persist: false })) ?? undefined;
  }

  /** Claude прочитает уточнение после текущего шага (priority: 'next'). */
  async steer(target: string, text: string, images: OutgoingImage[]): Promise<boolean> {
    if (target !== this.steerTarget) return false;
    const message = userMessage(text, images);
    if (this.busy) {
      const uuid = randomUUID();
      this.steers.push(uuid);
      this.input.push({ ...message, uuid, priority: 'next' });
    } else {
      // Ответа ждёт фоновая задача, а сам агент свободен: это обычное сообщение.
      this.push({ message });
    }
    return true;
  }

  relay(message: { relay: string; id: string; title: string; text: string }): string {
    return this.letters.relay(message);
  }

  async stopSubagent(id: string): Promise<void> {
    await this.q.stopTask(id);
  }

  /** Агент закончил, а сообщения субагентам остались у него: он про них уже не вспомнит. */
  private dropRelays(): void {
    for (const { id, relay } of this.letters.drop()) this.opts.events.relayed(id, relay, false);
  }

  /** «Стоп» относится и к непрочитанному: иначе Claude сразу начнёт по нему новый ход. */
  async interrupt(): Promise<void> {
    this.queue = [];
    // Метода нет в типах SDK. Без него Claude ответит на непрочитанные уточнения новым ходом.
    const q = this.q as Query & { cancelAsyncMessage?: (uuid: UUID) => Promise<boolean> };
    for (const uuid of this.steers.splice(0)) void q.cancelAsyncMessage?.(uuid).catch(() => undefined);
    await this.q.interrupt();
  }

  async setPermissionMode(mode: SessionOptions['permissionMode']): Promise<void> {
    await this.q.setPermissionMode(mode);
  }

  async setModel(model: string | undefined): Promise<void> {
    await this.q.setModel(model);
  }

  async setEffort(effort: SessionOptions['effort']): Promise<void> {
    this.effort = effort;
    await this.q.applyFlagSettings({ effortLevel: sdkEffort(effort) ?? null });
  }

  /** Действует только на эту сессию: файлы настроек Claude Code не меняются. */
  async setHooksOff(off: boolean): Promise<void> {
    // null не снимает выключение, с которым сессия началась, а false перебил бы и файлы настроек.
    const value = off || (this.opts.hooksOff && !(await hooksOffInFiles(this.q)) ? false : null);
    await this.q.applyFlagSettings({ disableAllHooks: value });
  }

  async contextUsage(): Promise<ContextDetail> {
    const u = await withTimeout(this.q.getContextUsage({ detail: 'full' }), PROBE_TIMEOUT_MS, 'probeContext');
    return {
      summary: this.summary(u),
      model: u.model,
      categories: u.categories
        .filter((c) => c.tokens > 0)
        .map((c) => ({ id: c.id, name: c.name, tokens: c.tokens, kind: c.kind })),
      memoryFiles: u.memoryFiles.map((f) => ({ path: f.path, type: f.type, tokens: f.tokens })),
      autoCompactThreshold: u.autoCompactThreshold,
      isAutoCompactEnabled: u.isAutoCompactEnabled,
    };
  }

  close(graceMs: number): void {
    this.input.close();
    if (graceMs === 0) {
      this.q.close();
      return;
    }
    const force = setTimeout(() => this.q.close(), graceMs);
    force.unref();
    void this.done.catch(() => undefined).finally(() => clearTimeout(force));
  }

  // ---------------------------------------------------------------------------

  private readonly saveImage = (block: unknown) => {
    const data = imageBlockData(block);
    return data ? this.ctx.saveImage(data) : undefined;
  };

  private async pump(): Promise<void> {
    try {
      for await (const msg of this.q) this.handle(msg);
    } finally {
      this.queue = [];
      this.finish();
      this.dropRelays();
    }
  }

  /** Отдать итог хода; more — следующий ход Claude уже начал сам. */
  private finish(more = false): void {
    const result = this.ending;
    if (!result) return;
    this.ending = undefined;
    clearTimeout(this.endingTimer);
    // Отданное сообщение ещё ждёт своего хода: следующее отдадим после него.
    const waits = more || this.unanswered;
    const next = waits ? undefined : this.queue.shift();
    this.steerTarget = randomUUID();
    if (!waits && !next) this.dropRelays();
    this.opts.events.turnEnd(result, waits || !!next);
    if (next) this.push(next);
  }

  /** Claude остановился и ничего больше не прочитает сам. */
  private settled(): void {
    // SDK успевает сообщить idle между пустым итогом и ходом по сообщению — тот ещё впереди.
    if (this.unanswered) {
      this.inTurn = false;
      return;
    }
    this.steers = [];
    if (this.ending) return this.finish();
    if (!this.inTurn) return;
    // Ход начался, но итога не будет (см. пустой итог ниже).
    this.inTurn = false;
    const next = this.queue.shift();
    if (next) return this.push(next);
    this.dropRelays();
    this.opts.events.turnDropped();
  }

  /** События о работе субагента. Команды и прочие фоновые задачи сюда не относятся. */
  private subagentTask(msg: Extract<SDKMessage, { subtype: 'task_started' | 'task_notification' }>): void {
    const ev = this.opts.events;
    if (msg.subtype === 'task_started') {
      if (msg.task_type !== 'local_agent' || msg.skip_transcript || msg.ambient) return;
      ev.subagent({ id: msg.task_id, status: 'running', title: msg.description, toolUseId: msg.tool_use_id, task: msg.prompt });
      return;
    }
    // Обёртка знает своих субагентов и чужой id пропустит.
    ev.subagent({
      id: msg.task_id,
      status: msg.status === 'completed' ? 'done' : msg.status,
      steps: msg.usage?.tool_uses,
      durationMs: msg.usage?.duration_ms,
    });
  }

  private handle(msg: SDKMessage): void {
    const ev = this.opts.events;
    switch (msg.type) {
      case 'system':
        if (msg.subtype === 'init') {
          this.finish(true);
          ev.started({
            sessionId: msg.session_id,
            model: msg.model,
            apiKeySource: msg.apiKeySource,
            auth: msg.apiKeySource === 'none' ? texts('authSubscription') : texts('authApiKey', { source: msg.apiKeySource }),
          });
          // init приходит в начале каждого хода, в том числе когда агента разбудила фоновая задача.
          this.inTurn = true;
          ev.turnStart();
        } else if (msg.subtype === 'background_tasks_changed') {
          // ambient — служебные наблюдатели, а не работа.
          ev.background(msg.tasks.filter((task) => !task.ambient).length);
        } else if (msg.subtype === 'task_started' || msg.subtype === 'task_notification') {
          this.subagentTask(msg);
        } else if (msg.subtype === 'session_state_changed') {
          if (msg.state === 'idle') this.settled();
        } else if (msg.subtype === 'status') {
          ev.activity(msg.status);
        } else if (msg.subtype === 'compact_boundary') {
          const m = msg.compact_metadata;
          const k = (n: number) => texts('thousands', { n: Math.round(n / 1000) });
          const sizes = m.post_tokens
            ? texts('compactSizes', { from: k(m.pre_tokens), to: k(m.post_tokens) })
            : texts('compactWas', { from: k(m.pre_tokens) });
          ev.entry({ kind: 'system', ...localized({ text: texts(m.trigger === 'auto' ? 'compactedAuto' : 'compacted', { sizes }) }) });
        } else if (msg.subtype === 'hook_started' || msg.subtype === 'hook_response') {
          ev.entry(this.hookRuns.entry(msg));
        }
        return;

      case 'stream_event': {
        if (msg.parent_tool_use_id) return;
        this.acted = true;
        const e = msg.event;
        if (e.type === 'content_block_delta' && e.delta.type === 'text_delta') ev.delta(e.delta.text);
        return;
      }

      case 'assistant': {
        if (msg.parent_tool_use_id) {
          const { narration_block_indexes: narration } = msg as { narration_block_indexes?: number[] };
          if (msg.agent_id) for (const e of subagentEntries(msg.message.content, narration)) ev.subagentEntry(msg.agent_id, e);
          return;
        }
        this.acted = true;
        const model = msg.message.model;
        if (model && model !== '<synthetic>') ev.model(model);
        // Поля narration_block_indexes в типах SDK 0.3.355 нет.
        const { narration_block_indexes: narration } = msg as { narration_block_indexes?: number[] };
        for (const e of assistantEntries(msg.message.content, narration)) ev.entry(e);
        this.refreshContextMidTurn();
        return;
      }

      case 'user': {
        const results = toolResultEntries(msg.message.content, this.saveImage);
        if (msg.parent_tool_use_id) {
          const { agent_id: id } = msg as SDKUserMessage;
          if (id) for (const e of results) ev.subagentEntry(id, e);
          return;
        }
        for (const e of results) {
          ev.entry(e);
          const letter = e.kind === 'tool_result' ? this.letters.sent(e) : undefined;
          if (letter?.relay) ev.relayed(letter.id, letter.relay, letter.ok);
          else if (letter?.ok) ev.subagentEntry(letter.id, { kind: 'user', text: letter.text });
        }
        return;
      }

      case 'result': {
        // Сессию открыли заново, а её фоновую задачу оборвало: сначала приходит пустой итог этого
        // уведомления и только потом ход по сообщению человека. Это не конец хода и не его стоимость.
        const empty = msg.origin?.kind === 'task-notification' && msg.num_turns === 0
          && msg.subtype === 'success' && !msg.is_error && !this.acted;
        if (empty) return;
        this.inTurn = false;
        this.acted = false;
        // Какие сообщения прочитал этот ход, SDK перечисляет сам. Если Claude начал ход без человека (origin)
        // и нашего сообщения не читал, это ещё не ответ на него.
        const read = msg.user_message_uuids;
        const earlier = this.unanswered && (read ? !read.includes(this.current!) : !!msg.origin);
        const messageId = this.unanswered && !earlier ? this.answering : undefined;
        this.unanswered = earlier;
        this.steers = this.steers.filter((uuid) => !read?.includes(uuid));
        this.costOffset ??= msg.total_cost_usd >= this.costBefore ? 0 : this.costBefore;
        const total = this.costOffset + msg.total_cost_usd;
        const errors = msg.subtype !== 'success' ? visibleErrors(msg.errors) : [];
        this.ending = {
          ok: msg.subtype === 'success' && !msg.is_error,
          subtype: msg.subtype,
          costUsd: Math.max(0, total - this.costBefore),
          totalCostUsd: total,
          durationMs: msg.duration_ms,
          numTurns: msg.num_turns,
          ...(errors.length ? { errors } : {}),
          ...(messageId ? { messageId } : {}),
        };
        this.costBefore = total;
        this.windows = Object.fromEntries(Object.entries(msg.modelUsage ?? {}).map(([id, u]) => [id, u.contextWindow]));
        if (!this.steers.length) this.finish();
        else {
          // Ход по непрочитанному уточнению начинается сразу после итога. А idle может задержаться
          // на минуты: SDK ждёт фоновых субагентов, хотя ответ уже готов.
          this.endingTimer = setTimeout(() => {
            this.steers = [];
            this.finish();
          }, STEER_SETTLE_MS);
          this.endingTimer.unref();
        }
        void this.refreshContext();
        return;
      }

      default: {
        // Лимиты аккаунта. Тип события сравниваем как строку: если SDK его уберёт,
        // сборка не сломается, а лимиты просто перестанут обновляться из хода.
        const raw = msg as { type: string; rate_limit_info?: unknown };
        if (raw.type === 'rate_limit_event') this.onLimits(raw.rate_limit_info);
        return;
      }
    }
  }

  private async ask(toolName: string, input: Record<string, unknown>, o: Parameters<CanUseTool>[2]): Promise<PermissionResult> {
    const questions = toolName === 'AskUserQuestion' ? askQuestions(input) : undefined;
    if (questions) return this.askQuestions(input, questions, o);
    const always = o.suppressAlwaysAllowRule ? undefined : describeAlways(o.suggestions);
    const reply = await this.opts.events.ask(
      {
        toolName,
        title: o.title || texts('claudeWantsTool', { tool: o.displayName || toolName }),
        detail: permissionDetail(toolName, input, o.description),
        toolUseId: o.toolUseID,
        ...(o.agentID ? { subagentId: o.agentID } : {}),
        ...(always ? { always } : {}),
      },
      o.signal,
    );
    const result: PermissionResult =
      reply.decision === 'allow'
        ? { behavior: 'allow', ...(reply.always && always && o.suggestions ? { updatedPermissions: o.suggestions } : {}) }
        : {
            behavior: 'deny',
            message: reply.message?.trim() || 'The user denied this action',
            ...(reply.interrupt ? { interrupt: true } : {}),
          };
    return { ...result, toolUseID: o.toolUseID };
  }

  /**
   * Claude спрашивает (AskUserQuestion). Ответы возвращаются через updatedInput.answers:
   * текст вопроса → подпись варианта (несколько — через «, ») или свой ответ.
   * Постоянного разрешения здесь нет, ответ никогда не подставляется сам.
   */
  private async askQuestions(
    input: Record<string, unknown>,
    questions: AskQuestion[],
    o: Parameters<CanUseTool>[2],
  ): Promise<PermissionResult> {
    const reply = await this.opts.events.ask(
      {
        toolName: 'AskUserQuestion',
        title: texts(questions.length > 1 ? 'claudeAsksQuestions' : 'claudeAsksQuestion'),
        detail: questions.map((q) => q.question).join('\n'),
        toolUseId: o.toolUseID,
        ...(o.agentID ? { subagentId: o.agentID } : {}),
        questions,
      },
      o.signal,
    );
    if (reply.decision === 'allow' && reply.answers) {
      return { behavior: 'allow', updatedInput: { ...input, answers: reply.answers }, toolUseID: o.toolUseID };
    }
    return {
      behavior: 'deny',
      message: reply.message?.trim() || 'The user chose not to answer the question. Decide yourself or ask in a regular message.',
      ...(reply.interrupt ? { interrupt: true } : {}),
      toolUseID: o.toolUseID,
    };
  }

  /**
   * Посреди хода узнаём заполненность контекста не чаще, чем раз в CONTEXT_EVERY_MS: ход может
   * длиться часами, и всё это время кольцо в шапке показывало бы прошлое значение или прочерк.
   */
  private refreshContextMidTurn(): void {
    if (Date.now() - this.contextAskedAt >= CONTEXT_EVERY_MS) void this.refreshContext();
  }

  private summary(u: Awaited<ReturnType<Query['getContextUsage']>>): ContextSummary {
    return {
      percentage: u.percentage, totalTokens: u.totalTokens, maxTokens: u.maxTokens, at: new Date().toISOString(),
      model: u.model, effort: this.effort,
      ...(this.windows[u.model] ? { modelWindow: this.windows[u.model] } : {}),
      // Автосжатие можно выключить: тогда порога нет и считать до него нечего.
      ...(u.isAutoCompactEnabled && u.autoCompactThreshold ? { compactAt: u.autoCompactThreshold } : {}),
      compactWindow: this.opts.compactWindow ?? null,
    };
  }

  /** Запоминаем, насколько заполнен контекст (дёшево: без подсчёта по категориям). */
  private async refreshContext(): Promise<void> {
    this.contextAskedAt = Date.now();
    try {
      const u = await withTimeout(this.q.getContextUsage({ detail: 'summary' }), PROBE_TIMEOUT_MS, 'probeContext');
      this.opts.events.context(this.summary(u));
    } catch {
      /* процесс мог закрыться — покажем прошлое значение */
    }
  }
}

/** Версия Claude Code внутри SDK. import.meta.resolve появился только в Node 20.6, поэтому createRequire. */
export function sdkClaudeVersion(): string | undefined {
  try {
    const file = path.join(path.dirname(createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk')), 'package.json');
    return (JSON.parse(readFileSync(file, 'utf8')) as { claudeCodeVersion?: string }).claudeCodeVersion;
  } catch {
    return undefined;
  }
}

// --- Движок ------------------------------------------------------------------

export class ClaudeEngine implements Engine {
  readonly id = 'claude';
  readonly displayName = 'Claude Code';
  readonly agentName = 'Claude';
  readonly permissionModes = PERMISSION_MODES;
  readonly canSteer = true;
  readonly steerByDefault = true;
  readonly compactWindows = [200_000, 300_000, 400_000, 500_000, 1_000_000];
  private readonly open = new Set<ClaudeSession>();
  private readonly limits = new ClaudeLimits();

  constructor(private readonly ctx: EngineContext) {}

  start(options: SessionOptions): EngineSession {
    const s: ClaudeSession = new ClaudeSession(
      options,
      this.ctx,
      () => this.open.delete(s),
      (info) => this.limits.record(info),
    );
    this.open.add(s);
    return s;
  }

  async skills(cwd: string) {
    const commands = await this.probe(q => q.supportedCommands(), 'probeSkills', cwd);
    const builtin = new Set(commands.filter(c => c.builtin).map(c => c.name));
    return commands.filter(c => !builtin.has(c.name)).map(({ name, description }) => ({ name, description }));
  }

  readonly hooksTogether = true;

  projectHooks(cwd: string) {
    return this.probe(listHooks, 'probeHooks', cwd);
  }

  async models(): Promise<ModelView[]> {
    const live = [...this.open][0];
    const models = await (live ? live.q.supportedModels() : this.probe((q) => q.supportedModels(), 'probeModels'));
    return models.map(modelView);
  }

  async ready(): Promise<boolean> {
    return (await this.about()).signedIn;
  }

  usageLimits(): Promise<UsageLimits | null> {
    return this.limits.read([...this.open][0]?.q, (fn) => this.probe(fn, 'probeLimits'));
  }

  /**
   * Claude Code входит в состав SDK, поэтому отдельной команды обновления нет.
   * tokenSource 'none' — входа нет. Ключ API и внешние провайдеры (Bedrock, Vertex) считаются входом.
   */
  async about(): Promise<AgentAbout> {
    const { tokenSource, apiKeySource, apiProvider, subscriptionType } = await this.probe((q) => q.accountInfo(), 'probeAccount');
    const apiKey = !!apiKeySource && apiKeySource !== 'none';
    const external = apiProvider && apiProvider !== 'firstParty' ? apiProvider : undefined;
    return {
      signedIn: tokenSource !== 'none' || apiKey || !!external,
      account: external ?? subscriptionType ?? (apiKey ? 'API key' : undefined),
      version: sdkClaudeVersion(),
      npmPackage: '@anthropic-ai/claude-code',
      loginCommand: 'claude auth login',
    };
  }

  async listSessions(cwd: string): Promise<SessionSummary[]> {
    const sessions = await listSessions({ dir: cwd, limit: 50 });
    return sessions.map((s) => ({
      sessionId: s.sessionId,
      title: s.customTitle || s.summary || s.firstPrompt || s.sessionId,
      lastModified: s.lastModified,
    }));
  }

  private readonly saveImage = (block: unknown) => {
    const data = imageBlockData(block);
    return data ? this.ctx.saveImage(data) : undefined;
  };

  async loadSubagent(cwd: string, sessionId: string, id: string) {
    const messages = await getSubagentMessages(sessionId, id, { dir: cwd });
    return messages.length ? messages.flatMap((m) => historyEntries(m.type, m.message, this.saveImage)) : null;
  }

  async loadSession(cwd: string, sessionId: string, limit: number) {
    const info = await getSessionInfo(sessionId, { dir: cwd });
    if (!info) return null;
    const messages = await getSessionMessages(sessionId, { dir: cwd });
    const entries = messages
      .filter((m) => !m.parent_tool_use_id)
      .flatMap((m) => historyEntries(m.type, m.message, this.saveImage))
      .slice(-limit);
    return { title: info.customTitle || info.summary || info.firstPrompt || texts('importedChat'), entries };
  }

  /** Папки, где запускали Claude Code: ~/.claude/projects/<папка>/<сессия>.jsonl, поле cwd. */
  recentDirs(): { path: string; at: number }[] {
    const dir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
    if (!existsSync(dir)) return [];
    const out: { path: string; at: number }[] = [];
    for (const name of readdirSync(dir)) {
      if (name.includes('--claude-worktrees')) continue;
      const folder = path.join(dir, name);
      let files: { file: string; at: number }[];
      try {
        files = readdirSync(folder)
          .filter((f) => f.endsWith('.jsonl'))
          .map((f) => ({ file: path.join(folder, f), at: statSync(path.join(folder, f)).mtimeMs }))
          .sort((a, b) => b.at - a.at);
      } catch {
        continue;
      }
      for (const f of files.slice(0, 3)) {
        let cwd: string | undefined;
        try {
          cwd = sessionCwd(f.file);
        } catch {
          cwd = undefined;
        }
        if (cwd) {
          if (!/[\\/]\.claude[\\/]worktrees([\\/]|$)/i.test(cwd)) out.push({ path: cwd, at: files[0].at });
          break;
        }
      }
    }
    return out;
  }

  /** Короткий процесс Claude Code без сообщений — спросить список моделей, навыков или лимиты. */
  private async probe<T>(fn: (q: Query) => Promise<T>, what: Key, cwd = this.ctx.anyProjectDir()): Promise<T> {
    if (!cwd) throw new HttpError(500, 'noProjects');
    const input = new AsyncQueue<SDKUserMessage>();
    // Справочный запрос — не начало работы: SessionStart проекта от него срабатывать не должен.
    const q = query({
      prompt: input,
      options: { cwd, settingSources: ['user', 'project', 'local'], settings: { disableAllHooks: true }, env: childEnv() },
    });
    try {
      return await withTimeout(fn(q), PROBE_TIMEOUT_MS, what);
    } finally {
      input.close();
      q.close();
    }
  }
}

/** Рабочая папка сессии — из первых строк журнала, где есть "cwd". Читаем только начало файла. */
function sessionCwd(file: string): string | undefined {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(256 * 1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.subarray(0, n).toString('utf8').split('\n')) {
      if (!line.includes('"cwd"')) continue;
      try {
        const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd;
        if (typeof cwd === 'string' && cwd) return cwd;
      } catch {
        /* строка обрезана на границе буфера */
      }
    }
  } finally {
    closeSync(fd);
  }
  return undefined;
}
