import { randomBytes } from 'node:crypto';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { CONFIG_FILE, SERVER_ROOT, type Config } from './config.js';
import type { Identity } from './devices.js';
import { HttpError } from './errors.js';
import { sniffImage } from './media.js';

type Target = { project: string; file: string };
const unavailable = () => new HttpError(404, 'Файл не найден или недоступен');
// Части пути, похожие на служебные файлы и секреты. Запасная защита: содержимое обычных
// документов не проверяется, поэтому в проекты стоит добавлять только то, что можно читать с телефона.
const blocked = new RegExp([
  /^\./, // .env, .git, .ssh, .npmrc …
  /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/, // устройства Windows
  /^id_(?:rsa|dsa|ecdsa|ed25519)/, // ключи SSH
  // Слово целиком в любом месте имени: secrets.txt, my-secrets.txt, api_token.txt, client_secret_x.json.
  /(?:^|[._-])(?:credentials?|secrets?|tokens?|passwords?|private[-_]?key|api[-_]?keys?)(?:[._-]|$)/,
  /^(?:auth\.json|_netrc|htpasswd|keystore\.properties|local\.properties|gradle\.properties)$/,
  /\.(?:pem|pfx|p12|p8|key|ppk|kdbx|jks|keystore|env|ovpn|tfvars|tfstate|gpg|asc|sqlite3?|db)$/,
].map(r => r.source).join('|'), 'i');
const text = /\.(?:md|markdown|mdown|txt|log|jsonl?|ya?ml|toml|ini|xml|csv|tsv|py|[cm]?[jt]sx?|css|scss|sql|ps1|sh|cs|cpp|hpp|c|h|java|go|rs|rb|lua|php|swift|kt|vue|diff|patch)$/i;

function within(root: string, file: string) {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

// Токен и чаты сервера. Сравниваем по realpath, как и запрошенный файл: иначе subst-диск
// или junction до папки сервера обходят проверку. Обычные config.json и data сервера
// закрыты и тогда, когда пробный сервер запущен с другим REMOTELLM_CONFIG.
function serverFiles(cfg: Config) {
  const paths = [cfg.dataDir, CONFIG_FILE, path.join(SERVER_ROOT, 'config.json'), path.join(SERVER_ROOT, 'data')];
  return Promise.all(paths.map(p => realpath(p).catch(() => path.resolve(p))));
}

// Only explicitly configured projects. Never expand access to all recently visited directories.
async function openFile(cfg: Config, target: Target) {
  const projects = cfg.configuredProjects.filter(p => p.id === target.project || p.name === target.project);
  const parts = target.file.split('/');
  if (projects.length !== 1 || parts.some(p => !p || blocked.test(p) || /[\\:\x00-\x1f<>|?*"~]|[. ]$/.test(p))) throw unavailable();
  try {
    const root = await realpath(projects[0].path);
    let file = root;
    for (const part of parts) {
      file = path.join(file, part);
      if ((await lstat(file)).isSymbolicLink()) throw unavailable();
    }
    const canonical = await realpath(file);
    if (!within(root, canonical) || path.relative(file, canonical) !== '' ||
        (await serverFiles(cfg)).some(hidden => within(hidden, canonical))) throw unavailable();
    const before = await stat(canonical, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) throw unavailable();
    const handle = await open(canonical, 'r');
    try {
      const current = await handle.stat({ bigint: true });
      if (current.dev !== before.dev || current.ino !== before.ino || current.nlink !== 1n ||
          await realpath(file) !== canonical) throw unavailable();
      return { handle, project: projects[0].id, name: parts.at(-1)!, size: Number(current.size) };
    } catch (e) {
      await handle.close();
      throw e;
    }
  } catch {
    throw unavailable();
  }
}

/** stillValid: не отключили ли устройство, получившее билет, до скачивания. */
export function projectFiles(cfg: Config, stillValid: (who: Identity) => boolean = () => true) {
  const pending = new Map<string, { target: Target; expires: number; who: Identity }>();
  async function inspect(target: Target, download: boolean, who: Identity = { kind: 'owner' }) {
    const { handle, project, name, size } = await openFile(cfg, target);
    try {
      if (download) {
        const now = Date.now();
        for (const [id, entry] of pending) if (entry.expires <= now) pending.delete(id);
        if (pending.size >= 128) throw new HttpError(429, 'Повторите скачивание через минуту');
        const ticket = randomBytes(32).toString('base64url');
        pending.set(ticket, { target, expires: now + 60_000, who });
        return { ticket };
      }
      const image = /\.(?:png|jpe?g|webp|gif)$/i.test(name);
      const info = { name, size, project, file: target.file };
      if (!image && !text.test(name)) return { ...info, kind: 'download' };
      if (size > (image ? 8 : 1) * 1024 * 1024) return { ...info, kind: 'large' };
      const buffer = Buffer.alloc(size);
      for (let offset = 0; offset < size;) {
        const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
        if (!bytesRead) throw unavailable();
        offset += bytesRead;
      }
      if (image) {
        const mime = sniffImage(buffer);
        if (mime) return { ...info, kind: 'image', data: 'data:' + mime + ';base64,' + buffer.toString('base64') };
      } else if (!buffer.includes(0)) {
        try {
          const data = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
          return { ...info, kind: /\.(md|markdown|mdown)$/i.test(name) ? 'markdown' : 'text', data };
        } catch { /* Non-UTF-8 files are offered unchanged. */ }
      }
      return { ...info, kind: 'download' };
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw unavailable();
    } finally { await handle.close(); }
  }

  // A normal form POST lets the browser stream to disk. Neither credential appears in the URL.
  async function redeem(req: IncomingMessage) {
    if (req.headers['sec-fetch-site'] === 'cross-site' || !req.headers['content-type']?.startsWith('application/x-www-form-urlencoded'))
      throw unavailable();
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 128) throw unavailable();
    }
    const id = new URLSearchParams(body).get('ticket') ?? '';
    const entry = pending.get(id);
    pending.delete(id);
    if (!entry || entry.expires <= Date.now() || !stillValid(entry.who)) throw unavailable();
    return openFile(cfg, entry.target);
  }

  async function download(req: IncomingMessage, res: ServerResponse) {
    let opened: Awaited<ReturnType<typeof openFile>>;
    try {
      opened = await redeem(req);
    } catch {
      // Форма скачивания уходит со страницы приложения. 204 оставляет приложение на месте,
      // иначе вместо него открылся бы текст ошибки (в приложении с главного экрана — без «Назад»).
      res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
      return;
    }
    const { handle, name, size } = opened;
    try {
      const encoded = encodeURIComponent(name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': "attachment; filename=\"" + name.replace(/[^a-zA-Z0-9._ -]/g, '_') + "\"; filename*=UTF-8''" + encoded,
        'Content-Length': size,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'",
      });
      if (size === 0) res.end();
      else await pipeline(handle.createReadStream({ end: size - 1 }), res);
    } catch { res.destroy(); }
    finally { await handle.close(); }
  }
  return { inspect, download };
}
