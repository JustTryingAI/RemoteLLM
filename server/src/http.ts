import { createReadStream, existsSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { mailAllows, mailRpc } from './agentMail.js';
import { CONFIG_FILE, type Config } from './config.js';
import { Devices, type Identity } from './devices.js';
import { errorText, HttpError } from './errors.js';
import { requestLang, resolveL10n, t, type Lang } from './i18n/index.js';
import { IMAGE_TYPES, sniffImage, type ImageFile, type ImageType, type Media } from './media.js';
import type { AgentInfo, OutgoingImage, Runtime } from './runtime.js';
import { EFFORT_LEVELS, type EffortLevel, type PermissionMode } from './engine.js';
import { isImageScope, type Chat, type Store } from './store.js';
import { projectFiles } from './projectFiles.js';
import { Restarter, STARTED_AT } from './restart.js';
import { refreshProjects } from './projects.js';
import { tailscaleInfo } from './tailscale.js';

const MAX_BODY = 1_000_000;
/** Сообщение с картинками: до 6 штук по 8 МБ (в base64 это на треть больше). */
const MAX_MESSAGE_BODY = 70 * 1024 * 1024;
const MAX_IMAGES = 6;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TEXT = 100_000;
/** Больше записей за раз ленте не отдаём, сколько бы ни попросили. */
const MAX_PAGE = 1000;

/** Ответ-картинка вместо JSON. */
class ImageReply {
  constructor(
    readonly file: ImageFile,
    readonly cache: string,
  ) {}
}

function parseImages(v: unknown): OutgoingImage[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new HttpError(400, 'imagesNotList');
  if (v.length > MAX_IMAGES) throw new HttpError(400, 'tooManyImages', { max: MAX_IMAGES });
  return v.map((item, i) => {
    const it = (item ?? {}) as { mediaType?: unknown; data?: unknown };
    if (typeof it.mediaType !== 'string' || !(it.mediaType in IMAGE_TYPES)) {
      throw new HttpError(415, 'imageBadType', { n: i + 1 });
    }
    if (typeof it.data !== 'string' || !it.data) throw new HttpError(400, 'imageNoData', { n: i + 1 });
    const data = Buffer.from(it.data, 'base64');
    if (data.length > MAX_IMAGE_BYTES) throw new HttpError(413, 'imageTooBig', { n: i + 1 });
    const type = sniffImage(data);
    if (!type) throw new HttpError(415, 'imageNotImage', { n: i + 1 });
    return { type: type as ImageType, data };
  });
}

/** Ответы на вопросы агента: объект «текст вопроса → ответ». Подробные проверки — в runtime.answer. */
function parseAnswers(v: unknown): Record<string, string> | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'answersNotObject');
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > 4) throw new HttpError(400, 'tooManyQuestions');
  for (const [, a] of entries) if (typeof a !== 'string') throw new HttpError(400, 'answerNotString');
  return Object.fromEntries(entries) as Record<string, string>;
}

export type ChatView = Chat & ReturnType<Runtime['steering']> & { live: boolean; background: number; pendingPermissions: string[]; agent: AgentInfo };

export function chatView(chat: Chat, runtime: Runtime): ChatView {
  return {
    ...chat, ...runtime.steering(chat), live: runtime.isLive(chat.id), background: runtime.backgroundOf(chat.id),
    pendingPermissions: runtime.pendingFor(chat.id), agent: runtime.agentOf(chat),
  };
}

type Ctx = { req: IncomingMessage; url: URL; params: string[]; body: unknown; who: Identity };
type Handler = (ctx: Ctx) => Promise<unknown> | unknown;
type Route = { method: string; pattern: RegExp; handler: Handler; status?: number; maxBody?: number };

function readBody(req: IncomingMessage, limit = MAX_BODY): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, 'bodyTooLarge'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (size === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'bodyNotJson'));
      }
    });
    req.on('error', reject);
  });
}

function obj(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'jsonObjectExpected');
  return body as Record<string, unknown>;
}

function optString(v: unknown, field: string, max = 200): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || v.length > max) throw new HttpError(400, 'fieldTooLong', { field, max });
  return v;
}

function reqString(v: unknown, field: string, max = 200): string {
  const s = optString(v, field, max);
  if (!s || !s.trim()) throw new HttpError(400, 'fieldRequired', { field });
  return s;
}

export function createApi(
  cfg: Config, store: Store, runtime: Runtime, media: Media,
  devices = new Devices(cfg.dataDir, () => cfg.token),
  restarter = new Restarter(store, undefined),
) {
  const files = projectFiles(cfg, (who) => devices.isValid(who));
  const view = (c: Chat) => chatView(c, runtime);

  async function hooks(id: string, change?: { key: string; hash: string; enabled: boolean }) {
    const chat = runtime.chat(id);
    const engine = runtime.engine(runtime.agentOf(chat).id);
    if (!engine.projectHooks) throw new HttpError(409, 'hooksUnsupported');
    const project = runtime.project(chat.projectId);
    const cwd = runtime.hookCwd(chat);
    const items = await engine.projectHooks(cwd, change);
    const off = engine.hooksTogether && chat.hooksOff ? { enabled: false, trusted: false } : {};
    return items.map(h => ({ ...h, ...off, cwd, description: project.hookDescriptions?.[h.hash] }));
  }

  /** Какую порцию ленты просят. limit 0 — вся лента после after, как раньше (старые версии приложения). */
  const pageOf = (url: URL) => {
    const num = (name: string) => Math.max(0, Math.floor(Number(url.searchParams.get(name)) || 0));
    return { after: num('after'), before: num('before') || undefined, limit: Math.min(num('limit'), MAX_PAGE) };
  };

  const routes: Route[] = [
    // Устройства: список виден всем подключённым, любое может отключить другое или выйти само.
    { method: 'GET', pattern: /^\/api\/devices$/, handler: ({ who }) => devices.list(who) },
    { method: 'POST', pattern: /^\/api\/devices\/invites$/, status: 201, handler: () => devices.createInvite() },
    {
      method: 'DELETE', pattern: /^\/api\/devices\/invites\/([\w-]+)$/,
      handler: ({ params }) => (devices.cancelInvite(params[0]), { ok: true }),
    },
    {
      // Выйти на этом устройстве: ключ устройства удаляется. Основной токен так не отзывается.
      method: 'POST', pattern: /^\/api\/devices\/logout$/,
      handler: ({ who }) => (who.kind === 'device' && devices.revoke(who.id), { ok: true }),
    },
    { method: 'DELETE', pattern: /^\/api\/devices\/([\w-]+)$/, handler: ({ params }) => (devices.revoke(params[0]), { ok: true }) },
    { method: 'GET', pattern: /^\/api\/chats\/([\w-]+)\/hooks$/, handler: ({ params }) => hooks(params[0]) },
    {
      method: 'POST',
      pattern: /^\/api\/chats\/([\w-]+)\/hooks$/,
      handler: async ({ params, body }) => {
        const b = obj(body);
        if (typeof b.enabled !== 'boolean' || (b.enabled && b.confirmed !== true)) {
          throw new HttpError(400, 'confirmHookTrust');
        }
        if (runtime.agentOf(runtime.chat(params[0])).hooks === 'all') {
          // Запрос про один хук нельзя выполнить как «все сразу».
          if (b.key !== undefined) throw new HttpError(409, 'hooksOnlyTogether');
          await runtime.setHooksOff(params[0], !b.enabled);
          const items = await hooks(params[0]);
          if (b.enabled && items.length && !items.some(h => h.enabled)) throw new HttpError(409, 'hooksOffInSettings');
          return items;
        }
        return hooks(params[0], {
          key: reqString(b.key, 'key', 4096), hash: reqString(b.hash, 'hash'), enabled: b.enabled,
        });
      },
    },
    // Безопасный перезапуск (npm run restart в server/): см. restart.ts и supervisor.mjs.
    { method: 'GET', pattern: /^\/api\/server\/restart$/, handler: () => restarter.state() },
    {
      method: 'POST', pattern: /^\/api\/server\/restart$/, status: 202,
      handler: ({ body }) => {
        const b = obj(body);
        const build = typeof b.build === 'string' ? b.build : undefined;
        return restarter.request(build, typeof b.chatId === 'string' ? b.chatId : undefined, b.now === true);
      },
    },
    { method: 'GET', pattern: /^\/api\/settings\/tools$/, handler: () => store.toolSettings() },
    {
      method: 'PATCH', pattern: /^\/api\/settings\/tools$/,
      handler: ({ body }) => {
        const { codexImagePreviews: value, codexImageScope: scope, agentMail } = obj(body);
        if (agentMail !== undefined && typeof agentMail !== 'boolean') throw new HttpError(400, 'agentMailBoolean');
        if (scope !== undefined && !isImageScope(scope)) throw new HttpError(400, 'unknownImageScope');
        if ((value !== undefined || (scope === undefined && agentMail === undefined)) && typeof value !== 'boolean')
          throw new HttpError(400, 'previewsBoolean');
        if (value !== undefined || scope !== undefined) runtime.setToolPreviews(value, scope);
        if (agentMail !== undefined) runtime.setAgentMail(agentMail);
        return store.toolSettings();
      },
    },
    { method: 'GET', pattern: /^\/api\/agents\/status$/, handler: () => runtime.agentStatus() },
    {
      method: 'GET',
      pattern: /^\/api\/projects$/,
      handler: () => {
        refreshProjects(cfg);
        return cfg.projects.map((p) => ({ id: p.id, name: p.name, path: p.path }));
      },
    },
    {
      // Движок новых чатов: как называть агента там, где чата ещё нет.
      method: 'GET',
      pattern: /^\/api\/agent$/,
      handler: () => runtime.agentOf(),
    },
    // Кого можно выбрать для нового чата. Первый — движок из config.json.
    { method: 'GET', pattern: /^\/api\/agents$/, handler: () => runtime.agents() },
    {
      // Какие папки доступны и откуда они взялись. Меняются только в config.json на компьютере.
      method: 'GET',
      pattern: /^\/api\/folders$/,
      handler: () => {
        refreshProjects(cfg);
        const fromConfig = new Set(cfg.configuredProjects.map((p) => p.id));
        return {
          configFile: CONFIG_FILE,
          roots: cfg.autoProjectRoots,
          projects: cfg.projects.map((p) => ({ name: p.name, path: p.path, auto: !fromConfig.has(p.id) })),
        };
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/chats$/,
      handler: ({ url }) => store.list(url.searchParams.get('archived') === '1').map(view),
    },
    {
      method: 'POST',
      pattern: /^\/api\/chats$/,
      status: 201,
      handler: ({ req, body }) => {
        const b = obj(body);
        const chat = runtime.createChat(
          reqString(b.projectId, 'projectId'),
          optString(b.title, 'title'),
          optString(b.permissionMode, 'permissionMode') as PermissionMode | undefined,
          requestLang(req),
          optString(b.engineId, 'engineId'),
        );
        return view(chat);
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/chats\/([\w-]+)$/,
      handler: ({ params }) => view(runtime.chat(params[0])),
    },
    {
      method: 'PATCH',
      pattern: /^\/api\/chats\/([\w-]+)$/,
      handler: async ({ req, params, body }) => {
        const id = params[0];
        const b = obj(body);
        const chat = runtime.chat(id);
        if (b.messageMode !== undefined) {
          if (b.messageMode !== 'queue' && b.messageMode !== 'steer') throw new HttpError(400, 'messageModeValues');
          if (b.messageMode === 'steer' && !runtime.steering(chat).canSteer) {
            throw new HttpError(409, 'steerUnsupported');
          }
          store.setProjectMessageMode(chat.projectId, b.messageMode);
        }
        if (b.confirmations !== undefined) {
          const prefs = obj(b.confirmations);
          if (typeof prefs.double !== 'boolean' || typeof prefs.scroll !== 'boolean') {
            throw new HttpError(400, 'confirmationsBoth');
          }
          store.setConfirmations(chat.projectId, { double: prefs.double, scroll: prefs.scroll });
        }
        const title = optString(b.title, 'title');
        if (title !== undefined) store.update(id, { title: title.trim() || t(requestLang(req), 'untitled') });
        if (b.permissionMode !== undefined) {
          await runtime.setPermissionMode(id, reqString(b.permissionMode, 'permissionMode') as PermissionMode);
        }
        if (b.fast !== undefined && (typeof b.fast !== 'boolean' || b.model === undefined)) {
          throw new HttpError(400, 'fastNeedsModel');
        }
        if (b.model !== undefined) await runtime.setModel(id, optString(b.model, 'model') || undefined, b.fast as boolean | undefined);
        if (b.effort !== undefined) {
          const effort = optString(b.effort, 'effort') || undefined;
          if (effort && !EFFORT_LEVELS.includes(effort as EffortLevel)) throw new HttpError(400, 'effortUnsupported', { effort });
          await runtime.setEffort(id, effort as EffortLevel | undefined);
        }
        if (b.compactWindow !== undefined) runtime.setCompactWindow(id, b.compactWindow === null ? undefined : b.compactWindow as number);
        if (b.unread === false) store.update(id, { unread: false });
        if (typeof b.archived === 'boolean') await runtime.archive(id, b.archived);
        return view(runtime.chat(id));
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/chats\/([\w-]+)\/entries$/,
      handler: ({ params, url }) => {
        runtime.chat(params[0]);
        const page = pageOf(url);
        if (!page.limit) return store.entries(params[0], page.after);
        // before — догрузка ранних записей. Последняя порция всегда включает ожидающие запросы разрешения.
        return store.page(params[0], page.before ? page : { ...page, keep: runtime.pendingFor(params[0]) });
      },
    },
    // Субагенты чата: список, лента, сообщение и остановка.
    { method: 'GET', pattern: /^\/api\/chats\/([\w-]+)\/subagents$/, handler: ({ params }) => runtime.subagents(params[0]) },
    {
      method: 'POST', pattern: /^\/api\/chats\/([\w-]+)\/subagents\/seen$/,
      handler: ({ params }) => (runtime.subagentsSeen(params[0]), { ok: true }),
    },
    {
      method: 'GET', pattern: /^\/api\/chats\/([\w-]+)\/subagents\/([\w-]+)\/entries$/,
      handler: ({ params, url }) => {
        const page = pageOf(url);
        return runtime.subagentPage(params[0], params[1], { ...page, limit: page.limit || MAX_PAGE });
      },
    },
    {
      method: 'POST', pattern: /^\/api\/chats\/([\w-]+)\/subagents\/([\w-]+)\/messages$/, status: 202,
      handler: async ({ req, params, body }) => {
        await runtime.tellSubagent(params[0], params[1], reqString(obj(body).text, 'text', MAX_TEXT), requestLang(req));
        return { ok: true };
      },
    },
    {
      method: 'POST', pattern: /^\/api\/chats\/([\w-]+)\/subagents\/([\w-]+)\/stop$/,
      handler: async ({ params }) => (await runtime.stopSubagent(params[0], params[1]), { ok: true }),
    },
    {
      method: 'POST',
      pattern: /^\/api\/chats\/([\w-]+)\/messages$/,
      status: 202,
      maxBody: MAX_MESSAGE_BODY,
      handler: async ({ req, params, body }) => {
        const b = obj(body);
        const images = parseImages(b.images);
        const text = images.length ? (optString(b.text, 'text', MAX_TEXT) ?? '') : reqString(b.text, 'text', MAX_TEXT);
        const target = b.steerTarget === undefined ? undefined : reqString(b.steerTarget, 'steerTarget');
        const sendId = optString(b.sendId, 'sendId');
        const waitedMs = b.waitedMs ?? 0;
        if ((sendId !== undefined && !/^[\w-]{1,64}$/.test(sendId)) || typeof waitedMs !== 'number' || !(waitedMs >= 0 && waitedMs < 1e12)) throw new HttpError(400, 'sendIdValues');
        await runtime.send(params[0], text, images, target, requestLang(req), sendId === undefined ? undefined : { id: sendId, waitedMs });
        return { ok: true };
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/chats\/([\w-]+)\/context$/,
      handler: ({ params }) => runtime.contextUsage(params[0]),
    },
    {
      method: 'GET',
      pattern: /^\/api\/chats\/([\w-]+)\/skills$/,
      handler: ({ params }) => runtime.skills(params[0]),
    },
    {
      method: 'GET',
      pattern: /^\/api\/chats\/([\w-]+)\/limits$/,
      handler: async ({ params }) => {
        const engine = runtime.engine(runtime.agentOf(runtime.chat(params[0])).id);
        // Источники лимитов экспериментальные: любая их ошибка — просто «данных нет».
        const limits = await Promise.resolve(engine.usageLimits?.()).catch(() => null);
        return { limits: limits ?? null };
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/chats\/([\w-]+)\/image$/,
      handler: ({ params, url }) =>
        new ImageReply(runtime.imageFile(params[0], reqString(url.searchParams.get('path'), 'path', 2000)), 'private, max-age=60'),
    },
    {
      method: 'GET',
      pattern: /^\/api\/media\/([\w.]+)$/,
      handler: ({ params }) => new ImageReply(media.read(params[0]), 'private, max-age=31536000, immutable'),
    },
    {
      method: 'GET',
      pattern: /^\/api\/models$/,
      // Список кешируется на всех; подписи, придуманные сервером, подставляем на языке запроса.
      handler: async ({ req, url }) =>
        (await runtime.models(url.searchParams.get('chatId') ?? undefined, url.searchParams.get('engineId') ?? undefined)).map((m) => resolveL10n(m, requestLang(req))),
    },
    {
      method: 'GET',
      pattern: /^\/api\/connect-info$/,
      handler: async () => ({ tailscale: await tailscaleInfo(cfg.port) }),
    },
    {
      method: 'POST',
      pattern: /^\/api\/chats\/([\w-]+)\/(full-auto|full-access)$/,
      handler: ({ params, body }) => {
        const b = obj(body);
        if (b.confirmed !== true) throw new HttpError(400, 'confirmAuto');
        const fullAccess = params[1] === 'full-access';
        if (fullAccess && b.scope !== 'full-access') throw new HttpError(400, 'confirmFullAccess');
        return view(runtime.enableFullAuto(params[0], reqString(b.projectId, 'projectId'), reqString(b.engineId, 'engineId'), fullAccess));
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/chats\/([\w-]+)\/interrupt$/,
      handler: async ({ params }) => ({ interrupted: await runtime.interrupt(params[0]) }),
    },
    {
      method: 'POST',
      pattern: /^\/api\/chats\/([\w-]+)\/permissions\/([\w-]+)$/,
      handler: ({ params, body }) => {
        const b = obj(body);
        if (b.decision !== 'allow' && b.decision !== 'deny') throw new HttpError(400, 'decisionValues');
        runtime.answer(params[0], params[1], b.decision, b.always === true, optString(b.message, 'message', 2000), parseAnswers(b.answers));
        return { ok: true };
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/projects\/([\w.-]+)\/sessions$/,
      handler: ({ params, url }) => runtime.projectSessions(params[0], url.searchParams.get('engineId') ?? undefined),
    },
    {
      method: 'POST',
      pattern: /^\/api\/projects\/([\w.-]+)\/import$/,
      status: 201,
      handler: async ({ req, params, body }) => {
        const b = obj(body);
        return view(await runtime.importSession(params[0], reqString(b.sessionId, 'sessionId'), requestLang(req), optString(b.engineId, 'engineId')));
      },
    },
  ];

  function send(res: ServerResponse, status: number, data: unknown) {
    const json = JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(json);
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    const lang = requestLang(req);

    if (!url.pathname.startsWith('/api/')) {
      if (method === 'GET' || method === 'HEAD') return serveStatic(cfg.publicDir, url.pathname, res, lang);
      return send(res, 404, { error: t(lang, 'notFound') });
    }

    try {
      if (url.pathname === '/api/health') {
        return send(res, 200, { ok: true, startedAt: STARTED_AT, supervised: restarter.supervised });
      }

      if (method === 'POST' && url.pathname === '/api/files/download') return await files.download(req, res);
      // Вход по QR: одноразовый код из ссылки меняется на ключ этого браузера. Токена у телефона ещё нет.
      if (method === 'POST' && url.pathname === '/api/devices/pair') {
        const body = obj(await readBody(req, 4096));
        return send(res, 200, devices.redeem(body.code, req.headers['user-agent'], lang));
      }
      // Почта агентов: у каждого чата свой ключ, токена приложения агент не видит.
      const mail = /^\/api\/agents\/([\w-]+)\/mcp$/.exec(url.pathname);
      if (mail) {
        if (!mailAllows(cfg.token, mail[1], req.headers.authorization)) return send(res, 401, { error: t(lang, 'tokenRequired') });
        if (method !== 'POST') return send(res, 405, { error: t(lang, 'notFound') });
        const answer = await mailRpc(runtime, mail[1], await readBody(req, 1024 * 1024));
        return answer ? send(res, 200, answer) : void res.writeHead(202).end();
      }
      const auth = req.headers.authorization;
      const who = devices.authenticate(auth?.startsWith('Bearer ') ? auth.slice(7) : undefined);
      if (!who) return send(res, 401, { error: t(lang, 'tokenRequired') });

      if (method === 'POST' && url.pathname === '/api/files') {
        const body = obj(await readBody(req, 16_384));
        const target = { project: reqString(body.project, 'project'), file: reqString(body.file, 'file', 4096) };
        return send(res, 200, await files.inspect(target, body.download === true, who));
      }

      for (const route of routes) {
        if (route.method !== method) continue;
        const m = route.pattern.exec(url.pathname);
        if (!m) continue;
        const body = method === 'GET' ? undefined : await readBody(req, route.maxBody);
        const result = await route.handler({ req, url, params: m.slice(1), body, who });
        if (result instanceof ImageReply) {
          res.writeHead(200, {
            'Content-Type': result.file.type,
            'Content-Length': result.file.data.length,
            'Cache-Control': result.cache,
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'",
          });
          return void res.end(result.file.data);
        }
        return send(res, route.status ?? 200, result);
      }
      return send(res, 404, { error: t(lang, 'notFound') });
    } catch (err) {
      if (err instanceof HttpError) return send(res, err.status, { error: err.text(lang) });
      console.error('[http]', err);
      return send(res, 500, { error: errorText(err, lang) });
    }
  };
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.pck': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
};

/** Раздаёт собранное приложение. Неизвестные пути → index.html (одностраничное приложение). */
function serveStatic(root: string, pathname: string, res: ServerResponse, lang: Lang): void {
  if (!existsSync(root)) {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(t(lang, 'appNotBuilt'));
    return;
  }
  let rel: string;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  let file = path.resolve(root, '.' + rel);
  if (file !== root && !file.startsWith(root + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  if (!existsSync(file) || !statSync(file).isFile()) file = path.join(root, 'index.html');
  if (!existsSync(file)) {
    res.writeHead(404).end();
    return;
  }
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] ?? 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
  });
  createReadStream(file).pipe(res);
}
