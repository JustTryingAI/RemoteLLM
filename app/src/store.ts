import { clearAttachmentDrafts } from './attachments';
import { returnable, sendId, stored, type Outgoing } from './outbox';
import { notifySound, unlockOnInteraction } from './sounds';
import type { ImageScope, ToolSettings } from './types';
import { useEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError, Socket, token, type ConnState } from './api';
import { loc, t } from './i18n';
import type { Agent, Chat, EffortLevel, ImageUpload, ModelInfo, PermissionMode, Project, ServerEvent, SessionInfo, StoredEntry, Subagent } from './types';

export type State = {
  codexImagePreviews?: boolean;
  /** Переписка агентов; undefined — сервер её не поддерживает. */
  agentMail?: boolean;
  codexImageScope?: ImageScope;
  conn: ConnState;
  projects: Project[];
  chats: Record<string, Chat>;
  /** Субагенты открытых чатов. */
  subagents: Record<string, Subagent[] | undefined>;
  /** Лента чата или субагента (subagentFeed) — загружается, когда её открыли: последняя порция и то, что догрузили выше. */
  entries: Record<string, StoredEntry[] | undefined>;
  /** Есть ли на сервере записи раньше загруженных: more — есть, loading — грузятся, error — не загрузились. */
  older: Record<string, 'more' | 'loading' | 'error' | undefined>;
  /** Сообщения, которые компьютер ещё не подтвердил, по порядку отправки. */
  outbox: Outgoing[];
  /** Текст ответа, который агент набирает прямо сейчас. */
  streaming: Record<string, { text: string; startedAfterSeq?: number } | undefined>;
  /** Служебная активность, например «compacting». */
  activity: Record<string, string | null>;
  loaded: boolean;
  /** Агент новых чатов — как называть его там, где чата ещё нет. */
  agent: Agent;
  /** Агенты, готовые вести новый чат. undefined — сервер ещё проверяет вход. */
  agents?: Agent[];
  /** Агент, выбранный для нового чата: последний успешный или только что нажатый. */
  pickedAgent?: string;
  /** Демо-режим (только dev, ?demo): примерные данные без сервера. */
  demo: boolean;
  demoSessions?: SessionInfo[];
  demoModels?: ModelInfo[];
  /** Растёт при каждом изменении списка устройств — открытый список перечитывается. */
  devicesRev: number;
  /** Последнее подключение по QR: окно с кодом узнаёт по invite, что телефон вошёл. */
  paired?: { invite: string; name: string };
  /**
   * Вход по QR-ссылке: идёт обмен кода, он не удался или нужно решение. replace — браузер уже вошёл
   * по основному токену: старый телефон стоит перевести на свой ключ, а компьютер — нет.
   */
  pairing?: 'busy' | { error: string } | { replace: string };
};

const modelsByAgent = new Map<string, Promise<ModelInfo[]>>();
export const limitsByAgent = new Map<string, NonNullable<Awaited<ReturnType<typeof api.limits>>['limits']>>();

/** Сервер старее движков знал только Claude. */
const FALLBACK_AGENT: Agent = { id: 'claude', name: 'Claude', product: 'Claude Code' };

const LAST_AGENT = 'remotellm.lastAgent';

let state: State = {
  conn: 'offline',
  pickedAgent: localStorage.getItem(LAST_AGENT) ?? undefined,
  projects: [],
  chats: {},
  subagents: {},
  entries: {},
  older: {},
  outbox: [],
  streaming: {},
  activity: {},
  loaded: false,
  agent: FALLBACK_AGENT,
  demo: false,
  devicesRev: 0,
};

const listeners = new Set<() => void>();

function set(patch: Partial<State> | ((s: State) => Partial<State>)): void {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
  for (const l of listeners) l();
}

/** Только для демо-режима: подставить готовое состояние. */
export function loadDemoState(patch: Partial<State>): void {
  set({ ...patch, demo: true, loaded: true, conn: 'online' });
}

export function getState(): State {
  return state;
}

/** Подписка компонента на кусок состояния: перерисовка только когда он изменился. */
export function useApp<T>(select: (s: State) => T): T {
  // Значение считаем на каждом рендере: селектор может смениться (другой id чата),
  // а состояние хука лишь будит компонент, когда выбранное значение поменялось.
  const value = select(state);
  const [, wake] = useState(0);
  const selectRef = useRef(select);
  const valueRef = useRef(value);
  selectRef.current = select;
  valueRef.current = value;
  useEffect(() => {
    const check = () => {
      if (!Object.is(valueRef.current, selectRef.current(state))) wake((n) => n + 1);
    };
    listeners.add(check);
    check();
    return () => void listeners.delete(check);
  }, []);
  return value;
}

// --- Загрузка и события -------------------------------------------------------

const socket = new Socket(handleEvent, (conn) => {
  set({ conn });
  // Запрос по пропавшей сети может висеть минутами: обрываем, после связи повторим.
  if (conn !== 'online') {
    for (const c of deliveries.values()) c.abort();
    park();
  }
});

// --- Исходящие -----------------------------------------------------------------

/** Идущие отправки: в каждом чате одна, чтобы сообщения дошли по порядку. */
const deliveries = new Map<string, AbortController>();
/** Повторы, пока связь есть, а компьютер не принимает: 5, 10, 20, 40 секунд, дальше раз в минуту. */
const RETRY_MS = 5_000;
const RETRY_MAX_MS = 60_000;
/** Столько ошибок сервера подряд — это уже не временный отказ, решать человеку. */
const MAX_ERRORS = 5;
const retries = new Map<string, { count: number; errors: number; timer: number }>();

function retryLater(chatId: string, error: boolean): number {
  const last = retries.get(chatId);
  window.clearTimeout(last?.timer);
  const count = (last?.count ?? 0) + 1, errors = error ? (last?.errors ?? 0) + 1 : 0;
  const timer = window.setTimeout(() => void deliver(chatId), Math.min(RETRY_MS * 2 ** (count - 1), RETRY_MAX_MS));
  retries.set(chatId, { count, errors, timer });
  return errors;
}

function noRetry(chatId: string): void {
  window.clearTimeout(retries.get(chatId)?.timer);
  retries.delete(chatId);
}

/** Сколько ждать ответа. Картинке даём время на медленную сеть, 5 КБ/с: оборванная, она начала бы передаваться с нуля. */
const sendTimeout = (images: ImageUpload[]) => 60_000 + images.reduce((n, i) => n + i.data.length, 0) / 5;

function mark(id: string, patch: Partial<Outgoing>): void {
  set((s) => ({ outbox: s.outbox.map((m) => (m.id === id ? { ...m, ...patch } : m)) }));
  const m = state.outbox.find((o) => o.id === id);
  if (m && m.state !== 'sending') void stored.put(m);
}

/** Связи нет: ждут все неподтверждённые, а не только то, что было в пути. */
function park(): void {
  for (const m of state.outbox) if (m.state === 'sending') mark(m.id, { state: 'waiting' });
}

/** Убрать из исходящих: доставлено или возвращено в поле. */
function forget(id: string): void {
  set((s) => ({ outbox: s.outbox.filter((m) => m.id !== id) }));
  void stored.delete(id);
}

/** Доставить всё, что ждёт в чате. Повтор безопасен: сервер узнаёт отправку по номеру. */
async function deliver(chatId: string): Promise<void> {
  if (state.conn !== 'online') return park();
  if (deliveries.has(chatId)) return;
  const control = new AbortController();
  deliveries.set(chatId, control);
  let timer = 0;
  try {
    for (let m; (m = state.outbox.find((o) => o.chatId === chatId && o.state !== 'failed')); ) {
      const { id, text, images, at } = m;
      const chat = state.chats[chatId];
      const steer = (chat?.status === 'working' || chat?.status === 'waiting') && chat.canSteer && chat.messageMode === 'steer' ? chat.steerTarget : undefined;
      const post = (target?: string) => api.send(chatId, text, images, target, id, Math.max(0, Date.now() - at), control.signal);
      mark(id, { state: 'sending', error: undefined, maybe: true });
      window.clearTimeout(timer);
      timer = window.setTimeout(() => control.abort(), sendTimeout(images));
      try {
        // Страницу могут закрыть посреди отправки: следующая должна знать, что сообщение, может быть, дошло.
        if (!m.maybe) await stored.put({ ...m, maybe: true });
        // Ход, который уточняли, мог закончиться: тогда это обычное сообщение.
        await post(steer).catch((err) => { if (steer && err instanceof ApiError && err.status === 409) return post(); throw err; });
        // Запись обычно приходит раньше ответа. Если нет, берём её сами, чтобы сообщение не мигнуло.
        if (state.entries[chatId] && !arrived(chatId, id)) await Promise.race([syncEntries(chatId).catch(() => {}), new Promise((r) => window.setTimeout(r, 2_000))]);
        noRetry(chatId);
        forget(id);
      } catch (err) {
        const status = err instanceof ApiError ? err.status : 0, reason = err instanceof Error ? err.message : String(err);
        if (status >= 400 && status < 500 && status !== 401) {
          noRetry(chatId);
          mark(id, { state: 'failed', error: reason, maybe: false });
          continue;
        }
        park();
        // Компьютер ответил, но пока не может принять: причина видна, повторяем сами. 502 и 504 отвечает посредник, он не знает, дошло ли.
        if (status >= 500) mark(id, { error: reason, ...(status === 500 || status === 503 ? { maybe: false } : {}) });
        if (state.conn !== 'online') return;
        if (retryLater(chatId, status === 500) < MAX_ERRORS) return;
        noRetry(chatId);
        mark(id, { state: 'failed' });
      }
    }
  } finally {
    window.clearTimeout(timer);
    deliveries.delete(chatId);
  }
}

/** Сообщение с этим номером уже в ленте. */
export const arrived = (chatId: string, id: string) => !!state.entries[chatId]?.some((e) => e.kind === 'user' && e.sendId === id);

/** Связь вернулась или человек нажал «Повторить»: ждать следующего повтора незачем. */
function deliverAll(): void {
  for (const chatId of [...retries.keys()]) noRetry(chatId);
  for (const chatId of new Set(state.outbox.map((m) => m.chatId))) void deliver(chatId);
}

let booted = false;

export function boot(): void {
  if (booted || !token.get()) return;
  booted = true;
  window.addEventListener('pointerup', unlockOnInteraction, true);
  window.addEventListener('keydown', unlockOnInteraction, true);
  // Прошлый раз страницу закрыли раньше, чем сообщения дошли.
  void stored.all().then((list) => {
    const known = new Set(state.outbox.map((m) => m.id));
    const old = list.filter((m) => !known.has(m.id)).map((m) => (m.state === 'failed' ? m : { ...m, state: 'waiting' as const }));
    if (old.length) set((s) => ({ outbox: [...old, ...s.outbox].sort((a, b) => a.at - b.at) }));
    deliverAll();
  });
  socket.start();
}

/** «Повторить» / «Обновить»: переподключиться сейчас или перечитать данные. */
export function reconnect(): void {
  if (state.conn === 'online') void loadAll();
  else socket.kick();
}

/**
 * Вход по QR-ссылке /#/pair/<код>: обменять одноразовый код на собственный ключ этого браузера.
 * Если браузер уже подключён, код зря не тратим: со своим ключом просто входим,
 * с основным токеном спрашиваем (replaceOwner — ответ «заменить»).
 */
export async function pairDevice(code: string, replaceOwner = false): Promise<void> {
  set({ pairing: 'busy' });
  if (token.get() && !replaceOwner) {
    const current = await api.devices().catch(() => null);
    if (current) {
      set({ pairing: current.owner.current ? { replace: code } : undefined });
      if (!current.owner.current) boot();
      return;
    }
  }
  try {
    const { key } = await api.pair(code);
    token.set(key);
    set({ pairing: undefined });
  } catch (err) {
    const error = err instanceof ApiError && err.status === 410
      ? t('store.codeExpired')
      : err instanceof ApiError && err.status !== 0 ? err.message : t('store.cannotReach');
    set({ pairing: { error } });
  }
  boot();
}

/** Закрыть ошибку или вопрос входа по QR и продолжить с прежним ключом, если он есть. */
export function dismissPairing(): void {
  set({ pairing: undefined });
  boot();
}

export function logout(): void {
  // Ключ устройства удаляем и на сервере, чтобы в списке не оставались брошенные ключи.
  if (token.get()) void api.logout().catch(() => {});
  window.removeEventListener('pointerup', unlockOnInteraction, true);
  window.removeEventListener('keydown', unlockOnInteraction, true);
  booted = false;
  socket.stop();
  clearAttachmentDrafts();
  for (const c of deliveries.values()) c.abort();
  for (const chatId of [...retries.keys()]) noRetry(chatId);
  void stored.clear();
  limitsByAgent.clear();
  token.clear();
  set({ conn: 'offline', chats: {}, subagents: {}, entries: {}, older: {}, outbox: [], streaming: {}, activity: {}, agents: undefined, loaded: false });
}

async function loadAll(): Promise<void> {
  const [projects, chats, agent, settings] = await Promise.all([
    api.projects(),
    api.chats(),
    api.agent().catch(() => FALLBACK_AGENT),
    api.toolSettings().catch(() => undefined),
  ]);
  set((s) => {
    // Архивные чаты, которые уже были в памяти (открыт архив), не теряем.
    const next: Record<string, Chat> = {};
    for (const c of Object.values(s.chats)) if (c.archived) next[c.id] = c;
    for (const c of chats) next[c.id] = localChat(c);
    return { projects, chats: next, agent: localAgent(agent), loaded: true, codexImagePreviews: settings?.codexImagePreviews,
      codexImageScope: settings?.codexImageScope, agentMail: settings?.agentMail };
  });
  for (const id of Object.keys(state.entries)) void syncEntries(id);
  for (const id of Object.keys(state.subagents)) void loadSubagents(id);
  // Сервер может запускать агента, чтобы проверить вход, — список чатов этого не ждёт.
  loadAgents();
}

const AGENTS_RETRY_MS = 2000;
let agentsTimer: ReturnType<typeof setTimeout> | undefined;

function loadAgents(): void {
  clearTimeout(agentsTimer);
  void api.agents().then((list) => set({ agents: list.map((a) => localAgent(a)) })).catch((err) => {
    // Любой неудачный ответ — выбора нет. 404 даёт сервер старше выбора агента.
    if (!(err instanceof ApiError) || err.status) return set({ agents: [] });
    // Запрос оборвался (status 0). Связь при этом могла остаться, поэтому переспрашиваем сами:
    // иначе форма нового чата ждала бы запомненного агента бесконечно. После подключения спросит loadAll.
    agentsTimer = setTimeout(() => { if (state.conn === 'online') loadAgents(); }, AGENTS_RETRY_MS);
  });
}

/** Адрес ленты субагента. Стоит там же, где у обычной ленты id чата, поэтому загрузка и события у них общие. */
export const subagentFeed = (chatId: string, id: string) => `${chatId}/subagents/${id}`;

async function loadSubagents(chatId: string): Promise<void> {
  // Старый сервер о субагентах не знает.
  const list = await api.subagents(chatId).catch(() => undefined);
  if (Array.isArray(list)) set((s) => ({ subagents: { ...s.subagents, [chatId]: list } }));
}

/** Записей в одной порции ленты: столько грузим при открытии чата и при прокрутке вверх. */
const PAGE = 200;

/** Записи чата идут с seq 1 подряд: если окно начинается позже, выше есть ещё. */
function withWindow(s: State, chatId: string, list: StoredEntry[]): Partial<State> {
  return {
    entries: { ...s.entries, [chatId]: list },
    older: { ...s.older, [chatId]: list.length && list[0].seq > 1 ? 'more' : undefined },
  };
}

/** Догрузить записи после последней известной (после переподключения или пропуска). */
const syncing = new Set<string>();
async function syncEntries(chatId: string): Promise<void> {
  if (syncing.has(chatId)) return;
  syncing.add(chatId);
  try {
    const have = state.entries[chatId] ?? [];
    const after = have.length ? have[have.length - 1].seq : 0;
    const fresh = await api.entries(chatId, { after, limit: PAGE });
    if (!fresh.length && state.entries[chatId]) return;
    set((s) => {
      const cur = s.entries[chatId] ?? [];
      const last = cur.length ? cur[cur.length - 1].seq : 0;
      const tail = fresh.filter((e) => e.seq > last);
      // Пропущено больше порции — склеить не с чем: лента начинается заново с последних записей.
      if (!cur.length || (tail.length && tail[0].seq > last + 1)) return withWindow(s, chatId, fresh);
      return { entries: { ...s.entries, [chatId]: cur.concat(tail) } };
    });
  } finally {
    syncing.delete(chatId);
  }
}

function handleEvent(ev: ServerEvent): void {
  switch (ev.type) {
    case 'toolSettings':
      set({ codexImagePreviews: ev.codexImagePreviews, codexImageScope: ev.codexImageScope, agentMail: ev.agentMail });
      return;
    case 'hello':
      void loadAll().finally(deliverAll);
      return;
    case 'chat':
      set((s) => ({ chats: { ...s.chats, [ev.chat.id]: localChat(ev.chat) } }));
      if (ev.chat.status !== 'working' && ev.chat.status !== 'waiting') clearStreaming(ev.chat.id);
      return;
    case 'entry': {
      const { chatId, entry } = ev;
      const chat = state.chats[chatId];
      if (chat && !chat.archived) notifySound(chatId, entry);
      if ((entry.kind === 'assistant' && !entry.peer) || entry.kind === 'result' || entry.kind === 'error') clearStreaming(chatId);
      const cur = state.entries[chatId];
      if (!cur) return; // чат не открыт — загрузится при открытии
      const last = cur.length ? cur[cur.length - 1].seq : 0;
      if (entry.seq === last + 1) set((s) => ({ entries: { ...s.entries, [chatId]: [...cur, entry] } }));
      else if (entry.seq > last + 1) void syncEntries(chatId);
      return;
    }
    case 'delta':
      set((s) => ({ streaming: { ...s.streaming, [ev.chatId]: {
        text: (s.streaming[ev.chatId]?.text ?? '') + ev.text,
        startedAfterSeq: ev.startedAfterSeq ?? s.streaming[ev.chatId]?.startedAfterSeq,
      } } }));
      return;
    case 'activity':
      set((s) => ({ activity: { ...s.activity, [ev.chatId]: ev.status } }));
      return;
    case 'subagent':
      set((s) => {
        const list = s.subagents[ev.chatId];
        if (!list) return {}; // чат не открыт — список загрузится при открытии
        const next = list.some((a) => a.id === ev.subagent.id) ? list.map((a) => (a.id === ev.subagent.id ? ev.subagent : a)) : [...list, ev.subagent];
        return { subagents: { ...s.subagents, [ev.chatId]: next } };
      });
      return;
    case 'devices':
      set((s) => ({ devicesRev: s.devicesRev + 1, paired: ev.paired ?? s.paired }));
      return;
  }
}

function clearStreaming(chatId: string): void {
  if (!state.streaming[chatId]) return;
  set((s) => ({ streaming: { ...s.streaming, [chatId]: undefined } }));
}

/**
 * Server texts on a chat (preview, sign-in label, Codex mode names) arrive in English with
 * translations in l10n. Swap in the interface language once, when the chat enters the state.
 */
function localAgent<A extends Agent | undefined>(agent: A): A {
  if (!agent?.modes) return agent;
  return { ...agent, modes: agent.modes.map((m) => ({ ...m, title: loc(m, 'title', m.title), hint: loc(m, 'hint', m.hint) })) };
}

function localChat(chat: Chat): Chat {
  if (!chat.l10n && !chat.agent?.modes) return chat;
  return {
    ...chat,
    lastPreview: chat.lastPreview && loc(chat, 'lastPreview', chat.lastPreview),
    auth: chat.auth && loc(chat, 'auth', chat.auth),
    agent: localAgent(chat.agent),
  };
}

function putChat(chat: Chat): Chat {
  chat = localChat(chat);
  set((s) => ({ chats: { ...s.chats, [chat.id]: chat } }));
  return chat;
}

/** Изменить чат на сервере; в демо-режиме — только локально. */
async function patchChat(
  chatId: string,
  patch: Pick<Parameters<typeof api.patchChat>[1], 'title' | 'permissionMode' | 'messageMode' | 'confirmations' | 'archived' | 'unread'>,
): Promise<Chat> {
  if (state.demo) return putChat({ ...state.chats[chatId], ...patch });
  return putChat(await api.patchChat(chatId, patch));
}

// --- Действия ------------------------------------------------------------------

function forgetPermission(chatId: string, requestId: string) {
  const chat = state.chats[chatId];
  if (chat?.pendingPermissions.includes(requestId)) {
    putChat({ ...chat, pendingPermissions: chat.pendingPermissions.filter(id => id !== requestId) });
  }
}

async function checkPermission(chatId: string, requestId: string) {
  if (state.demo) return true;
  const before = state.chats[chatId];
  const fresh = await api.chat(chatId);
  if (fresh.pendingPermissions.includes(requestId)) return true;
  // За время запроса по WebSocket могла прийти уже следующая карточка.
  if (before && state.chats[chatId] === before) putChat(fresh);
  else forgetPermission(chatId, requestId);
  void syncEntries(chatId).catch(() => {});
  return false;
}

export const actions = {
  checkPermission,
  setConfirmations: (id: string, confirmations: NonNullable<Chat['confirmations']>) => patchChat(id, { confirmations }),
  setToolPreviews: async (value: Partial<ToolSettings>) => {
    const settings = await api.setToolPreviews(value);
    set({ codexImagePreviews: settings.codexImagePreviews, codexImageScope: settings.codexImageScope, agentMail: settings.agentMail });
  },
  subagentsSeen: (chatId: string) => (state.demo ? Promise.resolve() : api.subagentsSeen(chatId)),
  openChat: async (chatId: string) => {
    if (state.demo) return;
    if (!chatId.includes('/')) void loadSubagents(chatId); // не лента субагента
    if (!state.entries[chatId]) {
      const page = await api.entries(chatId, { limit: PAGE });
      set((s) => withWindow(s, chatId, page));
    } else {
      await syncEntries(chatId);
    }
  },
  /**
   * Чат закрыли: в памяти оставляем последнюю порцию, чтобы следующее открытие не рисовало
   * всю прочитанную историю. Ожидающие запросы разрешения остаются в окне.
   */
  closeChat: (chatId: string) => {
    const cur = state.entries[chatId];
    if (state.demo || !cur || cur.length <= PAGE) return;
    const pending = new Set(state.chats[chatId]?.pendingPermissions);
    const ask = pending.size ? cur.findIndex((e) => e.kind === 'permission' && pending.has(e.requestId)) : -1;
    const cut = ask >= 0 ? Math.min(ask, cur.length - PAGE) : cur.length - PAGE;
    set((s) => withWindow(s, chatId, cur.slice(cut)));
  },
  /**
   * Догрузить порцию записей раньше загруженных. beforeApply вызывается прямо перед вставкой:
   * лента запоминает, что ты читаешь, чтобы после вставки сверху оно осталось на месте.
   */
  loadOlder: async (chatId: string, beforeApply?: () => void) => {
    const cur = state.entries[chatId];
    const status = state.older[chatId];
    if (state.demo || !cur?.length || (status !== 'more' && status !== 'error')) return;
    const before = cur[0].seq;
    set((s) => ({ older: { ...s.older, [chatId]: 'loading' } }));
    try {
      const page = await api.entries(chatId, { before, limit: PAGE });
      // Пока ждали, ленту перезагрузили или обрезали — у неё уже своё «есть ли выше».
      if (state.entries[chatId]?.[0]?.seq !== before) return;
      const earlier = page.filter((e) => e.seq < before);
      beforeApply?.();
      set((s) => ({
        entries: { ...s.entries, [chatId]: earlier.concat(s.entries[chatId]!) },
        older: { ...s.older, [chatId]: earlier.length && earlier[0].seq > 1 ? 'more' : undefined },
      }));
    } catch {
      if (state.older[chatId] === 'loading') set((s) => ({ older: { ...s.older, [chatId]: 'error' } }));
    }
  },
  /** Заново загрузить чат и последнюю порцию ленты (если что-то выглядит застрявшим). */
  refreshChat: async (chatId: string) => {
    if (state.demo) return;
    const [chat, page] = await Promise.all([api.chat(chatId), api.entries(chatId, { limit: PAGE })]);
    putChat(chat);
    set((s) => withWindow(s, chatId, page));
    if (chat.status !== 'working' && chat.status !== 'waiting') clearStreaming(chatId);
  },
  markRead: async (chatId: string) => {
    if (state.chats[chatId]?.unread) await patchChat(chatId, { unread: false });
  },
  setMessageMode: (id: string, messageMode: 'queue' | 'steer') => patchChat(id, { messageMode }),
  /** Сообщение сразу в исходящих, доставка идёт сама. Ждать её не нужно: без связи она начнётся, когда связь вернётся. */
  send: async (chatId: string, text: string, images: ImageUpload[] = []) => {
    const m: Outgoing = { id: sendId(), chatId, text, images, at: Date.now(), state: state.conn === 'online' ? 'sending' : 'waiting' };
    set((s) => ({ outbox: [...s.outbox, m] }));
    await stored.put(m);
    void deliver(chatId);
  },
  resend: (id: string) => {
    mark(id, { state: 'waiting', error: undefined });
    deliverAll();
  },
  /** Забрать сообщение из исходящих. false — его уже отправляют или оно дошло. */
  takeBack: (id: string, keep: (m: Outgoing) => boolean): boolean => {
    const m = state.outbox.find((o) => o.id === id);
    if (!m || !returnable(m) || !keep(m)) return false;
    forget(id);
    // Повторы считались для него. Следующее сообщение чата ждать не должно.
    noRetry(m.chatId);
    void deliver(m.chatId);
    return true;
  },
  enableFullAuto: async (id: string, projectId: string, engineId: string, fullAccess: boolean) =>
    putChat(await api.enableFullAuto(id, projectId, engineId, fullAccess)),
  interrupt: (chatId: string) => api.interrupt(chatId),
  answer: async (chatId: string, requestId: string, decision: 'allow' | 'deny', always = false, message?: string, answers?: Record<string, string>) => {
    try {
      await api.answer(chatId, requestId, decision, always, message, answers);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 404)) throw err;
    }
    forgetPermission(chatId, requestId);
    void checkPermission(chatId, requestId).catch(() => {});
  },
  createChat: async (
    projectId: string,
    mode: PermissionMode,
    firstMessage: string,
    opts: { engine?: string; model?: string; effort?: EffortLevel; fast?: boolean; images?: ImageUpload[]; autoEngine?: string; fullAccess?: boolean } = {},
  ) => {
    let chat = putChat(await api.createChat(projectId, mode, opts.engine));
    set((s) => ({ entries: { ...s.entries, [chat.id]: [] } }));
    if (opts.model || opts.effort || opts.fast !== undefined) {
      chat = putChat(await api.patchChat(chat.id, { model: opts.model ?? '', effort: opts.effort ?? '', fast: opts.fast }));
    }
    if (opts.autoEngine) chat = await actions.enableFullAuto(chat.id, projectId, opts.autoEngine, opts.fullAccess === true);
    if (firstMessage.trim() || opts.images?.length) await actions.send(chat.id, firstMessage, opts.images);
    return chat;
  },
  /** model и effort: '' — по умолчанию. */
  setModel: async (chatId: string, model: string, effort: EffortLevel | '', fast?: boolean) => {
    if (state.demo) return putChat({ ...state.chats[chatId], modelChoice: model || undefined, effort: effort || undefined, fast });
    return putChat(await api.patchChat(chatId, { model, effort, fast }));
  },
  /** window: null — как настроен агент на компьютере. */
  setCompactWindow: async (chatId: string, window: number | null) => {
    if (state.demo) return putChat({ ...state.chats[chatId], compactWindow: window ?? undefined });
    return putChat(await api.patchChat(chatId, { compactWindow: window }));
  },
  rename: (chatId: string, title: string) => patchChat(chatId, { title }),
  setMode: (chatId: string, permissionMode: PermissionMode) => patchChat(chatId, { permissionMode }),
  setArchived: (chatId: string, archived: boolean) => patchChat(chatId, { archived }),
  loadArchive: async () => {
    if (state.demo) return;
    const list = await api.chats(true);
    set((s) => {
      const next = { ...s.chats };
      for (const c of list) next[c.id] = localChat(c);
      return { chats: next };
    });
  },
  /** Список моделей отдельный у каждого движка. */
  models: (chat?: Chat, agent = chat?.agent ?? state.agent): Promise<ModelInfo[]> => {
    if (state.demo) return Promise.resolve(state.demoModels ?? []);
    const { id } = agent;
    const cached = modelsByAgent.get(id);
    if (cached) return cached;
    const models = api.models(chat?.id, chat ? undefined : engineParam(id)).catch((err) => {
      modelsByAgent.delete(id);
      throw err;
    });
    modelsByAgent.set(id, models);
    return models;
  },
  sessions: (projectId: string, agentId: string): Promise<SessionInfo[]> =>
    state.demo ? Promise.resolve(state.demoSessions ?? []) : api.sessions(projectId, engineParam(agentId)),
  importSession: async (projectId: string, sessionId: string, agentId: string) =>
    putChat(await api.importSession(projectId, sessionId, engineParam(agentId))),
  pickAgent: (id: string) => set({ pickedAgent: id }),
  /** Чат создан: следующий новый чат откроется с тем же агентом. */
  rememberAgent: (id: string) => {
    set({ pickedAgent: id });
    try {
      localStorage.setItem(LAST_AGENT, id);
    } catch {
      // Чат уже создан: из-за полного хранилища не показываем ошибку создания.
    }
  },
};

/** Агента по умолчанию сервер подставит сам; старый сервер другого и не знает. */
export function engineParam(id: string): string | undefined {
  return id === state.agent.id ? undefined : id;
}

/**
 * Агент нового чата и из кого выбирать. pending — агент ещё не известен: сервер не ответил или
 * проверяет, готов ли запомненный агент. Отправлять рано, иначе задача уйдёт не тому.
 */
export function useNewChatAgent(): { agent: Agent; agents: Agent[]; checked: boolean; pending: boolean } {
  const fallback = useApp((s) => s.agent);
  const agents = useApp((s) => s.agents);
  const picked = useApp((s) => s.pickedAgent);
  const demo = useApp((s) => s.demo);
  const loaded = useApp((s) => s.loaded);
  return {
    agent: agents?.find((a) => a.id === picked) ?? fallback,
    agents: agents ?? [],
    checked: !!agents || demo,
    pending: !loaded || (!agents && !demo && !!picked && picked !== fallback.id),
  };
}

/** Агент чата; без чата (или у старого сервера) — агент новых чатов. */
export function useAgent(chat?: Pick<Chat, 'agent'>): Agent {
  const fallback = useApp((s) => s.agent);
  return chat?.agent ?? fallback;
}
