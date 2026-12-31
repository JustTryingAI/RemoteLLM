import type {
  Chat,
  Agent,
  ConnectInfo,
  DeviceInvite,
  AgentStatus,
  DevicesInfo,
  FoldersInfo,
  ContextUsage,
  EffortLevel,
  ImageUpload,
  ModelInfo,
  PermissionMode,
  Project,
  ServerEvent,
  SessionInfo,
  StoredEntry,
  Subagent,
  ToolSettings,
  UsageLimits,
} from './types';
import { lang, t } from './i18n';

const TOKEN_KEY = 'remotellm.token';

export const token = {
  get: () => localStorage.getItem(TOKEN_KEY) ?? '',
  set: (t: string) => localStorage.setItem(TOKEN_KEY, t.trim()),
  clear: () => localStorage.removeItem(TOKEN_KEY),
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown, tok = token.get(), signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      signal,
      // X-Lang: the server answers errors in the interface language.
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json', 'X-Lang': lang },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, t('api.offline'));
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string }).error ?? res.statusText);
  return data as T;
}

export type ProjectHook = {
  cwd?: string;
  key: string; hash: string; title: string; event: string; command: string; matcher?: string;
  enabled: boolean; trusted: boolean; source?: string; manifest?: Record<string, unknown>; description?: string;
};

export type ProjectFile = {
  name: string; project: string; file: string; size: number;
  kind: 'markdown' | 'text' | 'download' | 'image' | 'large'; data?: string;
};

/** Строка запроса из заданных полей: '' или '?a=1&b=2'. */
function query(fields: Record<string, string | undefined>): string {
  const params = new URLSearchParams(Object.entries(fields).filter((f): f is [string, string] => f[1] !== undefined));
  return params.size ? '?' + params : '';
}

export const api = {
  file: (project: string, file: string) => request<ProjectFile>('POST', '/api/files', { project, file }),
  download: (project: string, file: string) => request<{ ticket: string }>('POST', '/api/files', { project, file, download: true }),
  hooks: (id: string) => request<ProjectHook[]>('GET', `/api/chats/${id}/hooks`),
  setHook: (id: string, hook: ProjectHook, enabled: boolean) =>
    request<ProjectHook[]>('POST', `/api/chats/${id}/hooks`, { key: hook.key, hash: hook.hash, enabled, confirmed: enabled }),
  /** Для агентов, у которых хуки включаются только все сразу. */
  setAllHooks: (id: string, enabled: boolean) =>
    request<ProjectHook[]>('POST', `/api/chats/${id}/hooks`, { enabled, confirmed: enabled }),
  toolSettings: () => request<ToolSettings>('GET', '/api/settings/tools'),
  setToolPreviews: (settings: Partial<ToolSettings>) =>
    request<ToolSettings>('PATCH', '/api/settings/tools', settings),
  /** Проверить токен, не сохраняя его. */
  check: (tok: string) => request<Project[]>('GET', '/api/projects', undefined, tok),
  projects: () => request<Project[]>('GET', '/api/projects'),
  chats: (archived = false) => request<Chat[]>('GET', `/api/chats${archived ? '?archived=1' : ''}`),
  chat: (id: string) => request<Chat>('GET', `/api/chats/${id}`),
  createChat: (projectId: string, permissionMode: PermissionMode, engineId?: string) =>
    request<Chat>('POST', '/api/chats', { projectId, permissionMode, engineId }),
  patchChat: (
    id: string,
    patch: Partial<{
      title: string;
      confirmations: NonNullable<Chat['confirmations']>;
      permissionMode: PermissionMode;
      messageMode: 'queue' | 'steer';
      /** '' — модель по умолчанию. */
      model: string;
      /** '' — усилие по умолчанию. */
      effort: EffortLevel | '';
      fast: boolean;
      /** null — как настроен агент на компьютере. */
      compactWindow: number | null;
      archived: boolean;
      unread: false;
    }>,
  ) => request<Chat>('PATCH', `/api/chats/${id}`, patch),
  /**
   * Порция ленты: последние limit записей после after (и до before). Если новых больше limit,
   * приходят только последние — в начале будет разрыв. Старый сервер limit не знает и отдаёт всё.
   */
  entries: (id: string, q: { limit: number; after?: number; before?: number }) => {
    const params = new URLSearchParams({ limit: String(q.limit) });
    if (q.after) params.set('after', String(q.after));
    if (q.before) params.set('before', String(q.before));
    return request<StoredEntry[]>('GET', `/api/chats/${id}/entries?${params}`);
  },
  send: (id: string, text: string, images: ImageUpload[], steerTarget: string | undefined, sendId: string, waitedMs: number, signal: AbortSignal) =>
    request<{ ok: true }>('POST', `/api/chats/${id}/messages`, { text, images: images.length ? images : undefined, steerTarget, sendId, waitedMs }, token.get(), signal),
  context: (id: string) => request<ContextUsage>('GET', `/api/chats/${id}/context`),
  limits: (id: string, signal: AbortSignal) =>
    request<{ limits: UsageLimits | null }>('GET', `/api/chats/${id}/limits`, undefined, token.get(), signal),
  skills: (chatId: string) => request<{ name: string; description: string }[]>('GET', `/api/chats/${encodeURIComponent(chatId)}/skills`),
  models: (chatId?: string, engineId?: string) => request<ModelInfo[]>('GET', '/api/models' + query({ chatId, engineId })),
  connectInfo: () => request<ConnectInfo>('GET', '/api/connect-info'),
  agentStatus: () => request<AgentStatus[]>('GET', '/api/agents/status'),
  devices: () => request<DevicesInfo>('GET', '/api/devices'),
  createInvite: () => request<DeviceInvite>('POST', '/api/devices/invites'),
  cancelInvite: (id: string) => request<{ ok: true }>('DELETE', `/api/devices/invites/${encodeURIComponent(id)}`),
  revokeDevice: (id: string) => request<{ ok: true }>('DELETE', `/api/devices/${encodeURIComponent(id)}`),
  /** Выйти на этом устройстве: сервер удалит его ключ. Основной токен так не отзывается. */
  logout: () => request<{ ok: true }>('POST', '/api/devices/logout'),
  /** Обменять одноразовый код из QR-ссылки на ключ этого браузера. Токена ещё нет. */
  pair: (code: string) => request<{ key: string; name: string }>('POST', '/api/devices/pair', { code }, ''),
  folders: () => request<FoldersInfo>('GET', '/api/folders'),
  agent: () => request<Agent>('GET', '/api/agent'),
  /** Кого можно выбрать для нового чата. */
  agents: () => request<Agent[]>('GET', '/api/agents'),
  enableFullAuto: (id: string, projectId: string, engineId: string, fullAccess: boolean) => {
    const scope = fullAccess ? 'full-access' : 'full-auto';
    return request<Chat>('POST', `/api/chats/${id}/${scope}`, { projectId, engineId, scope, confirmed: true });
  },
  subagents: (id: string) => request<Subagent[]>('GET', `/api/chats/${id}/subagents`),
  subagentsSeen: (id: string) => request<{ ok: true }>('POST', `/api/chats/${id}/subagents/seen`),
  /** feed — адрес ленты субагента, см. subagentFeed. */
  tellSubagent: (feed: string, text: string) => request<{ ok: true }>('POST', `/api/chats/${feed}/messages`, { text }),
  stopSubagent: (feed: string) => request<{ ok: true }>('POST', `/api/chats/${feed}/stop`),
  interrupt: (id: string) => request<{ interrupted: boolean }>('POST', `/api/chats/${id}/interrupt`),
  answer: (id: string, requestId: string, decision: 'allow' | 'deny', always = false, message?: string, answers?: Record<string, string>) =>
    request<{ ok: true }>('POST', `/api/chats/${id}/permissions/${requestId}`, { decision, always, message, answers }),
  sessions: (projectId: string, engineId?: string) =>
    request<SessionInfo[]>('GET', `/api/projects/${projectId}/sessions${query({ engineId })}`),
  importSession: (projectId: string, sessionId: string, engineId?: string) =>
    request<Chat>('POST', `/api/projects/${projectId}/import`, { sessionId, engineId }),
};

/** Адрес картинки из хранилища чатов (то, что прислал ты или прочитал Claude). */
export const mediaUrl = (id: string) => `/api/media/${encodeURIComponent(id)}`;
/** Адрес картинки с диска компьютера: путь абсолютный или от папки проекта. */
export const fileImageUrl = (chatId: string, path: string) => `/api/chats/${chatId}/image?path=${encodeURIComponent(path)}`;

const blobs = new Map<string, Promise<string>>();

/**
 * Картинки с сервера требуют токен, а <img src> заголовок не пошлёт —
 * поэтому качаем fetch'ем и показываем как blob: URL. Кешируем на время работы приложения.
 */
export function imageBlobUrl(url: string): Promise<string> {
  if (url.startsWith('data:')) return Promise.resolve(url);
  let p = blobs.get(url);
  if (!p) {
    p = fetch(url, { headers: { Authorization: `Bearer ${token.get()}`, 'X-Lang': lang } }).then(async (res) => {
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new ApiError(res.status, (data as { error?: string }).error ?? res.statusText);
      }
      return URL.createObjectURL(await res.blob());
    });
    p.catch(() => blobs.delete(url));
    blobs.set(url, p);
  }
  return p;
}

export type ConnState = 'connecting' | 'online' | 'offline' | 'unauthorized';

/** WebSocket с переподключением: телефон гасит соединение при блокировке экрана. */
export class Socket {
  private ws?: WebSocket;
  private retry = 0;
  private timer?: number;
  private stopped = true;

  constructor(
    private readonly onEvent: (ev: ServerEvent) => void,
    private readonly onState: (s: ConnState) => void,
  ) {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.kick();
    });
    window.addEventListener('online', () => this.kick());
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.ws?.close();
    this.ws = undefined;
  }

  /** Переподключиться сразу, если соединения нет (вернулись в приложение, появилась сеть). */
  kick(): void {
    if (this.stopped) return;
    const s = this.ws?.readyState;
    if (s === WebSocket.OPEN || s === WebSocket.CONNECTING) return;
    clearTimeout(this.timer);
    this.retry = 0;
    this.connect();
  }

  private connect(): void {
    this.onState('connecting');
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: token.get() }));
    ws.onmessage = (m) => {
      let ev: ServerEvent;
      try {
        ev = JSON.parse(String(m.data));
      } catch {
        return;
      }
      if (ev.type === 'hello') {
        this.retry = 0;
        this.onState('online');
      }
      this.onEvent(ev);
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      if (e.code === 4003) return this.onState('unauthorized');
      this.onState('offline');
      if (this.stopped) return;
      const delay = Math.min(15_000, 500 * 2 ** this.retry++);
      this.timer = window.setTimeout(() => this.connect(), delay);
    };
  }
}
