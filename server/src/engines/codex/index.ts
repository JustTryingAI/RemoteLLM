import { randomUUID } from 'node:crypto';
import { MAIL_SERVER } from '../../agentMail.js';
import { LimitsReader } from './limits.js';
import type { AgentAbout, EffortLevel, Engine, EngineContext, EngineSession, ModelView, OutgoingImage, PermissionMode, SessionOptions } from '../../engine.js';
import { errorTexts, LocalizedError } from '../../errors.js';
import { localized, texts, textsOf, type Text } from '../../i18n/index.js';
import { Items, modelView, modes, policy, type Item, type Model } from './convert.js';
import { launch, Rpc, type Id, type Launch, type Message } from './rpc.js';
import { hookDetails } from './hookDetails.js';
import { hookConfigVersion, projectHooks, type HookChange } from './hooks.js';
import { compactAt, windowModels, type WindowConfig } from './window.js';

type CodexOptions = SessionOptions & { fullAuto?: boolean; fullAccess?: boolean };

type Prompt = { key: string; text: string; images: OutgoingImage[]; messageId?: string };
type Turn = { id: string; status: string; error?: { message?: string } };
type Active = {
  key: string; id?: string; messageId?: string; model: string; effort?: string; started: number; items: Items; stopping: boolean;
  /** Codex уже прислал событие этого хода: только теперь он примет turn/interrupt. */
  running?: boolean;
  interruptSent?: boolean;
};
type Thread = { thread: { id: string; cwd?: string }; cwd?: string; model: string; reasoningEffort?: string };

function turnInput(text: string, images: OutgoingImage[]) {
  return [
    ...(text ? [{ type: 'text', text }] : []),
    ...images.map((image) => ({ type: 'image', url: `data:${image.type};base64,${image.data.toString('base64')}` })),
  ];
}

class CodexSession implements EngineSession {
  private catalog: Awaited<ReturnType<typeof windowModels>> = [];
  private windowConfig?: WindowConfig;
  private rpc: Rpc;
  private hooksVersion: string;
  private thread?: Thread;
  get cwd(): string {
    return this.thread?.cwd ?? this.thread?.thread.cwd ?? this.opts.cwd;
  }
  private earlyHooks: Message[] = [];
  private hookRuns = new Map<string, string[]>();
  private queue: Prompt[] = [];
  private active?: Active;
  private announced = false;
  private requests = new Map<Id, AbortController>();
  private closing = false;
  private stopTimer?: NodeJS.Timeout;
  readonly done: Promise<void>;

  constructor(private opts: CodexOptions, run: Launch, private context: EngineContext) {
    this.hooksVersion = hookConfigVersion(opts.cwd);
    const { chatId, mail } = opts;
    const env = { ...(chatId ? { REMOTELLM_CHAT_ID: chatId } : {}), ...(mail ? { REMOTELLM_MAIL_KEY: mail.key } : {}) };
    // Ключ передаём через окружение: командную строку процесса видно всем. Без approve вызов в режиме «Авто» отклоняется.
    const config = mail && [
      `url=${JSON.stringify(mail.url)}`, 'bearer_token_env_var="REMOTELLM_MAIL_KEY"', 'default_tools_approval_mode="approve"',
    ].map((line) => `mcp_servers.${MAIL_SERVER}.${line}`);
    this.rpc = new Rpc(run(opts.cwd, Object.keys(env).length ? env : undefined, config), (msg) => this.receive(msg));
    this.done = this.rpc.done.finally(() => this.cleanup());
    void this.open().catch((err) => this.rpc.fail(err));
  }

  private async open(): Promise<void> {
    await this.rpc.initialize();
    if (this.closing) return;
    const { sandbox, approvalPolicy, approvalsReviewer } = policy(this.opts.permissionMode, this.opts.fullAuto, this.opts.fullAccess);
    const { resume, sessionId, cwd } = this.opts;
    const [catalog, settings] = await Promise.all([
      windowModels(),
      this.rpc.call<{ config: WindowConfig }>('config/read', { cwd }).catch(() => undefined),
    ]);
    this.catalog = catalog;
    if (settings?.config) {
      const { model_context_window, model_auto_compact_token_limit, model_auto_compact_token_limit_scope } = settings.config;
      this.windowConfig = { model_context_window, model_auto_compact_token_limit, model_auto_compact_token_limit_scope };
    }
    if (this.closing) return;
    this.thread = await this.rpc.call<Thread>(resume ? 'thread/resume' : 'thread/start', {
      ...(resume ? { threadId: sessionId, excludeTurns: true } : {}), cwd, sandbox, approvalPolicy, approvalsReviewer,
    });
    if (this.closing) return;
    const id = this.thread.thread.id;
    if (!id || (resume && id !== sessionId)) throw new LocalizedError('codexBadThreadId');
    for (const msg of this.earlyHooks.splice(0)) this.receive(msg);
    this.pump();
  }

  send(text: string, images: OutgoingImage[], messageId?: string): void {
    this.queue.push({ key: randomUUID(), text, images, messageId });
    this.pump();
  }

  // Клиент видит ключ ещё до ответа turn/start. У каждого хода свой ключ.
  get steerTarget(): string | undefined {
    return this.active?.key ?? this.queue[0]?.key;
  }

  async steer(target: string, text: string, images: OutgoingImage[]): Promise<boolean> {
    const active = this.active;
    if (!this.thread || this.closing || !active?.id || active.stopping || active.key !== target) return false;
    const result = await this.rpc.call<{ turnId: string }>('turn/steer', {
      threadId: this.thread.thread.id, expectedTurnId: active.id, input: turnInput(text, images),
    });
    return result.turnId === active.id;
  }

  private pump(): void {
    if (!this.thread || this.active || this.closing) return;
    const next = this.queue.shift();
    if (!next) return;
    const model = this.opts.model ?? this.thread.model;
    const effort = this.opts.effort ?? this.thread.reasoningEffort;
    const active: Active = {
      key: next.key, messageId: next.messageId, model, effort, started: Date.now(), stopping: false,
      items: new Items(this.opts.events, this.context, this.opts.cwd),
    };
    this.active = active;
    // started публикует чат на телефоне. К этому моменту steerTarget уже должен указывать на первый ход.
    if (!this.announced) {
      this.opts.events.started({ sessionId: this.thread.thread.id, model: this.thread.model });
      this.announced = true;
    }
    void this.startTurn(active, next).catch(err => {
      if (this.active === active && !this.closing) this.finish('failed', errorTexts(err));
    });
  }

  private async startTurn(active: Active, next: Prompt): Promise<void> {
    const version = hookConfigVersion(this.cwd);
    if (version !== this.hooksVersion) {
      // hooks/list видит новую версию сразу, но открытый поток Codex хранит старые
      // разрешения. Перечитываем их в том же процессе, не записывая правок.
      const result = await this.rpc.call<{ status: string }>('config/batchWrite', {
        edits: [], reloadUserConfig: true,
      });
      if (this.closing || this.active !== active) return;
      if (active.stopping) return this.finish('interrupted');
      if (result.status !== 'ok' || hookConfigVersion(this.cwd) !== version) {
        throw new LocalizedError('codexSettingsChanged');
      }
      this.hooksVersion = version;
    }
    const { model, effort } = active;
    const { sandboxPolicy, approvalPolicy, approvalsReviewer } = policy(this.opts.permissionMode, this.opts.fullAuto, this.opts.fullAccess);
    const input = turnInput(next.text, next.images);
    // Codex запоминает переопределения между ходами. Явно передаём выбранные настройки на каждый ход.
    this.opts.events.model(model);
    const { turn } = await this.rpc.call<{ turn: Turn }>('turn/start', {
      threadId: this.thread!.thread.id, input, model, effort,
      ...(this.opts.fast === undefined ? {} : { serviceTierForTurn: this.opts.fast ? 'priority' : 'default' }),
      sandboxPolicy, approvalPolicy, approvalsReviewer,
    });
    if (this.active !== active || this.closing) return;
    if (!turn.id) throw new LocalizedError('codexNoTurnId');
    // Остановить сразу нельзя: ход ещё не активен. «Стоп» уйдёт с первым событием хода.
    active.id ??= turn.id;
  }

  private receive({ method, params: p, id }: Message): void {
    if (method === 'serverRequest/resolved') {
      this.requests.get(p.requestId as Id)?.abort();
      return;
    }
    if (id === undefined && (method === 'hook/started' || method === 'hook/completed')) {
      if (this.closing) return;
      if (!this.thread) {
        if (this.earlyHooks.length < 128) this.earlyHooks.push({ method, params: p });
        return;
      }
      if (p.threadId !== this.thread.thread.id) return;
      const run = p.run as Record<string, unknown> | undefined;
      if (!run?.id || typeof run.id !== 'string' || typeof run.eventName !== 'string') return;
      const status = run.status;
      if (status !== 'running' && status !== 'completed' && status !== 'failed' &&
          status !== 'blocked' && status !== 'stopped') return;
      // Только сводка из протокола. Команды, пути и вывод хука в историю не передаём.
      // Идентификатор CLI содержит путь и повторяется. Наружу отдаём только ID запуска.
      const key = JSON.stringify([p.turnId ?? null, run.id]);
      const ids = this.hookRuns.get(key) ?? [];
      const runId = status === 'running' ? randomUUID() : ids.shift() ?? randomUUID();
      if (status === 'running') ids.push(runId);
      if (ids.length) this.hookRuns.set(key, ids);
      else this.hookRuns.delete(key);
      const details = hookDetails(run);
      this.opts.events.entry({
        kind: 'hook', runId, event: run.eventName, status,
        ...(details && { details }),
        title: typeof run.statusMessage === 'string' ? run.statusMessage.slice(0, 200) : '',
        ...(typeof run.durationMs === 'number' && run.durationMs >= 0 ? { durationMs: run.durationMs } : {}),
      });
      return;
    }
    const a = this.active;
    if (!a || !this.thread || p.threadId !== this.thread.thread.id) {
      if (id !== undefined) this.rpc.unsupported(id);
      return;
    }
    const turn = p.turn as Turn | undefined;
    const turnId = turn?.id ?? p.turnId;
    if (method === 'turn/started' && turn && !a.id) a.id = turn.id;
    if (!a.id || turnId !== a.id) {
      if (id !== undefined) this.rpc.unsupported(id);
      return;
    }
    // Первое событие или запрос по ходу: Codex сделал его активным. Отложенный «Стоп» отправляем сейчас.
    if (!a.running && method !== 'turn/completed') {
      a.running = true;
      if (a.stopping) this.stopTurn(a);
    }
    if (id !== undefined) {
      void this.approve(id, method, p, a).catch((err) => this.rpc.fail(err));
    } else if (method === 'thread/tokenUsage/updated') {
      // total суммируется за весь диалог. Размер текущего контекста даёт last.
      const usage = p.tokenUsage as { last?: { totalTokens: number }; modelContextWindow?: number | null } | undefined;
      const totalTokens = usage?.last?.totalTokens;
      const maxTokens = usage?.modelContextWindow;
      if (maxTokens == null || !Number.isSafeInteger(maxTokens) || maxTokens <= 0 ||
          totalTokens == null || !Number.isSafeInteger(totalTokens) || totalTokens < 0) {
        this.opts.events.context(undefined);
        return;
      }
      const meta = this.catalog.find(m => m.slug === a.model);
      this.opts.events.context({
        totalTokens, maxTokens, model: a.model, effort: a.effort, at: new Date().toISOString(),
        modelWindow: meta?.max_context_window ?? meta?.context_window,
        compactAt: compactAt(maxTokens, meta, this.windowConfig),
        percentage: Math.min(100, Math.round(totalTokens * 100 / maxTokens)),
      });
    } else if (method === 'turn/completed' && turn) {
      this.finish(turn.status, turn.error?.message);
    } else if (method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
      a.items.delta(typeof p.itemId === 'string' ? p.itemId : undefined, p.delta);
    } else if (method === 'item/started' || method === 'item/completed') {
      a.items.update(p.item as Item, method === 'item/completed');
    }
  }

  private async approve(id: Id, method: string, p: Record<string, unknown>, active: Active): Promise<void> {
    // Только разовое подтверждение конкретной команды или правки. Дополнительные права не выдаём.
    // Если инструмент всё же запрашивает дополнительные права, оставляем ограничения в силе.
    if (this.opts.fullAuto && (method === 'item/permissions/requestApproval' ||
        method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval')) {
      this.opts.events.entry({ kind: 'system', ...localized({ text: texts('codexAutoDenied') }) });
      return this.rpc.reply(id, method === 'item/permissions/requestApproval' ? { permissions: {} } : { decision: 'decline' });
    }
    if (method === 'item/permissions/requestApproval') return this.rpc.reply(id, { permissions: {} });
    const command = method === 'item/commandExecution/requestApproval';
    if (!command && method !== 'item/fileChange/requestApproval') return this.rpc.unsupported(id);
    const item = active.items.detail(p.itemId);
    const action = command && p.command ? [p.cwd, p.command].filter(Boolean).join('\n') : item;
    const allowed = p.availableDecisions;
    if (active.stopping || this.opts.permissionMode === 'plan' || !action || p.grantRoot || p.additionalPermissions ||
        (Array.isArray(allowed) && !allowed.includes('accept'))) {
      return this.rpc.reply(id, { decision: 'decline' });
    }
    const controller = new AbortController();
    this.requests.set(id, controller);
    const answer = await this.opts.events.ask({
      toolName: command ? 'Shell' : 'Edit',
      title: texts(command ? 'codexWantsCommand' : 'codexWantsEdit'),
      detail: typeof action === 'string'
        ? [p.reason, action].filter(Boolean).join('\n')
        : textsOf((lang) => [p.reason, action[lang]].filter(Boolean).join('\n')),
      // itemId — тот же id, что у записи tool_use этого действия (convert.ts).
      ...(typeof p.itemId === 'string' ? { toolUseId: p.itemId } : {}),
    }, controller.signal);
    this.requests.delete(id);
    if (!controller.signal.aborted) {
      this.rpc.reply(id, { decision: answer.decision === 'allow' && !active.stopping ? 'accept' : 'decline' });
    }
  }

  async interrupt(): Promise<void> {
    if (!this.active && !this.queue.length) return;
    this.queue = [];
    const a = this.active;
    if (!a) {
      // Первое сообщение ещё ждёт initialize/thread/start.
      this.opts.events.turnEnd({ ok: false, subtype: 'interrupted', durationMs: 0, numTurns: 0 });
      return;
    }
    if (a.stopping) return;
    a.stopping = true;
    this.stopTurn(a);
  }

  private stopTurn(a: Active): void {
    // turn/start возвращает id примерно за секунду до того, как ход станет активным. В это время
    // Codex отвечает на turn/interrupt «no active turn to interrupt», а ход продолжается.
    if (!a.id || !a.running || a.interruptSent) return;
    a.interruptSent = true;
    this.stopTimer = setTimeout(() => this.rpc.fail(new LocalizedError('codexStopTimeout')), 15_000);
    void this.rpc.call('turn/interrupt', { threadId: this.thread!.thread.id, turnId: a.id })
      .catch((err) => { if (this.active === a) this.rpc.fail(err); });
  }

  private cleanup(): void {
    this.active?.items.flushDraft();
    clearTimeout(this.stopTimer);
    for (const controller of this.requests.values()) controller.abort();
    this.requests.clear();
    this.active = undefined;
  }

  private finish(status: string, error?: Text): void {
    const active = this.active!;
    this.cleanup();
    const ok = status === 'completed';
    this.opts.events.turnEnd({
      ok, subtype: status, durationMs: Date.now() - active.started, numTurns: 1,
      ...(!ok && error ? { errors: [error] } : {}),
      ...(active.messageId ? { messageId: active.messageId } : {}),
    }, this.queue.length > 0);
    this.pump();
  }

  configureNextTurn(settings: Pick<CodexOptions, 'permissionMode' | 'fullAuto' | 'fullAccess' | 'model' | 'effort' | 'fast'>): void {
    Object.assign(this.opts, settings);
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> { this.opts.permissionMode = mode; }
  async setModel(model: string | undefined, fast?: boolean): Promise<void> {
    this.opts.model = model;
    this.opts.fast = fast;
  }
  async setEffort(effort: EffortLevel | undefined): Promise<void> { this.opts.effort = effort; }

  close(graceMs: number): void {
    this.closing = true;
    this.queue = [];
    this.cleanup();
    this.rpc.close(graceMs, 'exit');
  }
}

/** «ChatGPT Pro»; почту и название рабочего пространства не берём. */
function accountName(account: { type: string; planType?: string } | null): string | undefined {
  if (!account) return undefined;
  if (account.type === 'apiKey') return 'API key';
  if (account.type !== 'chatgpt') return account.type;
  const plan = account.planType && account.planType !== 'unknown' ? account.planType : '';
  return plan ? `ChatGPT ${plan[0].toUpperCase()}${plan.slice(1)}` : 'ChatGPT';
}

export class CodexEngine implements Engine {
  private readonly limits = new LimitsReader();

  usageLimits() {
    return this.limits.read(this.run, this.ctx.anyProjectDir() ?? process.cwd());
  }

  readonly id = 'codex';
  readonly canSteer = true;
  readonly canFullAuto = true;
  readonly canFullAccess = true;
  readonly settingsBetweenTurns = true;
  readonly displayName = 'Codex CLI';
  readonly agentName = 'Codex';
  readonly permissionModes = modes.map((m) => m.id);
  readonly modeDescriptions = modes;
  readonly canDenyWithMessage = false;
  readonly canShowContext = true;

  constructor(private ctx: EngineContext, private run: Launch = launch) {}

  projectHooks(cwd: string, change?: HookChange) {
    return projectHooks(this.run, cwd, change);
  }

  start(opts: CodexOptions): CodexSession {
    return new CodexSession({ ...opts }, this.run, this.ctx);
  }

  async skills(cwd: string) {
    return this.probe(cwd, async rpc => {
      type Skill = { name: string; description: string; enabled: boolean };
      const { data } = await rpc.call<{ data: { skills: Skill[] }[] }>('skills/list', { cwds: [cwd] });
      return data.flatMap(entry => entry.skills.filter(s => s.enabled).map(({ name, description }) => ({ name, description })));
    });
  }

  async ready(): Promise<boolean> {
    return (await this.about()).signedIn;
  }

  async models(): Promise<ModelView[]> {
    return this.probe(this.ctx.anyProjectDir() ?? process.cwd(), async rpc => {
      const models: ModelView[] = [];
      let cursor: string | null = null;
      do {
        const page: { data: Model[]; nextCursor?: string } = await rpc.call('model/list', { cursor });
        for (const m of page.data) {
          if (m.hidden) continue;
          const view = modelView(m);
          if (m.isDefault) {
            models.unshift({
              value: 'default', ...localized({ displayName: texts('codexDefaultModel') }), description: '',
              effortLevels: view.effortLevels, supportsFast: view.supportsFast,
            });
          }
          models.push(view);
        }
        cursor = page.nextCursor ?? null;
      } while (cursor);
      return models;
    });
  }

  async about(): Promise<AgentAbout> {
    return this.probe(this.ctx.anyProjectDir() ?? process.cwd(), async (rpc, file) => {
      type Account = { type: string; planType?: string };
      const { account, requiresOpenaiAuth } = await rpc.call<{ account: Account | null; requiresOpenaiAuth: boolean }>('account/read', { refreshToken: false });
      return {
        // Своему провайдеру из config.toml вход OpenAI не нужен.
        signedIn: !!account || !requiresOpenaiAuth,
        account: accountName(account),
        version: /\/(\d+\.\d+\.\d+\S*)/.exec(rpc.userAgent)?.[1],
        npmPackage: '@openai/codex',
        // Установленный через npm обновляем через npm: иначе рядом появится вторая копия.
        updateCommand: /[\\/]node_modules[\\/]/.test(file) ? 'npm i -g @openai/codex@latest' : 'codex update',
        loginCommand: 'codex login',
      };
    });
  }

  private async probe<T>(cwd: string, read: (rpc: Rpc, file: string) => Promise<T>): Promise<T> {
    const child = this.run(cwd);
    const rpc = new Rpc(child, ({ id }) => {
      if (id !== undefined) rpc.unsupported(id);
    });
    const done = rpc.done.catch(() => undefined);
    try {
      await rpc.initialize();
      return await read(rpc, child.spawnfile);
    } finally {
      rpc.close(1000);
      await done;
    }
  }
}
