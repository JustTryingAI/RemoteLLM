import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { errorText, HttpError } from './errors.js';

/** Кто прислал запрос: владелец с основным токеном из config.json или подключённое устройство. */
export type Identity = { kind: 'owner' } | { kind: 'device'; id: string };

/** Запись в devices.json. Сам ключ не храним — только его хэш. */
type DeviceRecord = { id: string; name: string; keyHash: string; createdAt: string; lastSeenAt?: string };

export type DeviceView = { id: string; name: string; createdAt: string; lastSeenAt?: string; online: boolean; current: boolean };
export type DevicesInfo = { owner: { current: boolean }; devices: DeviceView[] };
/** Что поменялось: index.ts закрывает соединения отключённого и сообщает всем остальным. */
export type DevicesChange = { revoked?: string; paired?: { invite: string; name: string } };

const OWNER: Identity = { kind: 'owner' };
const INVITE_MS = 60_000;
const MAX_INVITES = 16;
const MAX_DEVICES = 32;
/** «Был в сети» записываем на диск не чаще раза в минуту. */
const SEEN_SAVE_MS = 60_000;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const secret = () => randomBytes(32).toString('base64url');

/** Сравнение токена без утечки по времени. */
export function tokenMatches(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/** Название устройства по User-Agent: «Android · Chrome», «iPhone · Safari». Только для списка. */
export function deviceName(ua = ''): string {
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows' : /Macintosh|Mac OS X/.test(ua) ? 'Mac' : /CrOS/.test(ua) ? 'ChromeOS'
    : /Linux/.test(ua) ? 'Linux' : '';
  const browser = /EdgA?\/|EdgiOS/.test(ua) ? 'Edge' : /SamsungBrowser/.test(ua) ? 'Samsung Internet'
    : /YaBrowser/.test(ua) ? 'Яндекс Браузер' : /OPR\/|OPT\//.test(ua) ? 'Opera' : /Firefox\/|FxiOS/.test(ua) ? 'Firefox'
    : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return [os, browser].filter(Boolean).join(' · ') || 'Устройство';
}

/**
 * Ключи устройств. Телефон получает одноразовый код в QR-ссылке и меняет его на собственный ключ.
 * Ключи переживают перезапуск сервера (data/devices.json), каждое устройство можно отключить.
 * Основной токен из config.json работает как раньше и из списка не удаляется.
 */
export class Devices {
  private readonly file: string;
  /** Устройства по хэшу ключа. */
  private readonly byKey = new Map<string, DeviceRecord>();
  /** Приглашения по хэшу кода: живут только в памяти, 60 секунд. */
  private readonly invites = new Map<string, { id: string; expires: number }>();
  /** Сколько WebSocket открыто у устройства. */
  private readonly sockets = new Map<string, number>();
  private seenTimer?: NodeJS.Timeout;

  constructor(
    dataDir: string,
    private readonly ownerToken: () => string,
    private readonly onChange: (change: DevicesChange) => void = () => {},
  ) {
    this.file = path.join(dataDir, 'devices.json');
    this.load();
  }

  /** Основной токен или ключ устройства. null — доступа нет. */
  authenticate(given: string | undefined): Identity | null {
    if (!given || given.length > 200) return null;
    if (tokenMatches(given, this.ownerToken())) return OWNER;
    const device = this.byKey.get(sha256(given));
    if (!device) return null;
    this.seen(device);
    return { kind: 'device', id: device.id };
  }

  /** Не отключили ли устройство, пока шёл запрос (одноразовые билеты на скачивание). */
  isValid(who: Identity): boolean {
    return who.kind === 'owner' || !!this.find(who.id);
  }

  /** Одноразовый код для QR-ссылки. id — открытое имя приглашения: по нему его отменяют и узнают о входе. */
  createInvite(): { id: string; code: string; expiresIn: number } {
    const now = Date.now();
    for (const [hash, invite] of this.invites) if (invite.expires <= now) this.invites.delete(hash);
    if (this.invites.size >= MAX_INVITES) this.invites.delete(this.invites.keys().next().value!);
    const code = secret();
    const id = randomBytes(9).toString('base64url');
    this.invites.set(sha256(code), { id, expires: now + INVITE_MS });
    return { id, code, expiresIn: INVITE_MS / 1000 };
  }

  cancelInvite(id: string): void {
    for (const [hash, invite] of this.invites) if (invite.id === id) this.invites.delete(hash);
  }

  /** Обменять код из QR на ключ. Код гасится сразу: из двух одновременных запросов пройдёт один. */
  redeem(code: unknown, userAgent?: string): { key: string; name: string } {
    const hash = typeof code === 'string' && code.length <= 200 ? sha256(code) : '';
    const invite = this.invites.get(hash);
    this.invites.delete(hash);
    if (!invite || invite.expires <= Date.now()) {
      throw new HttpError(410, 'Код устарел или уже использован. Покажите на компьютере новый QR-код');
    }
    if (this.byKey.size >= MAX_DEVICES) {
      throw new HttpError(409, 'Подключено слишком много устройств. Отключите лишние: «Ещё → Устройства»');
    }
    const key = secret();
    const now = new Date().toISOString();
    const device: DeviceRecord = {
      id: randomBytes(9).toString('base64url'), name: deviceName(userAgent), keyHash: sha256(key), createdAt: now, lastSeenAt: now,
    };
    this.byKey.set(device.keyHash, device);
    try {
      this.save();
    } catch (err) {
      this.byKey.delete(device.keyHash);
      throw new HttpError(500, `Не удалось сохранить ключ устройства: ${errorText(err)}`);
    }
    this.onChange({ paired: { invite: invite.id, name: device.name } });
    return { key, name: device.name };
  }

  /** Отключить устройство. Доступ пропадает сразу, даже если записать на диск не получилось. */
  revoke(id: string): void {
    const device = this.find(id);
    if (!device) throw new HttpError(404, 'Устройство уже отключено');
    this.byKey.delete(device.keyHash);
    this.sockets.delete(id);
    this.onChange({ revoked: id });
    try {
      this.save();
    } catch (err) {
      throw new HttpError(
        500,
        `Устройство отключено, но записать это на диск не удалось: после перезапуска сервера оно снова получит доступ. ${errorText(err)}`,
      );
    }
  }

  list(who: Identity): DevicesInfo {
    const devices = [...this.byKey.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((d) => ({
        id: d.id, name: d.name, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt,
        online: (this.sockets.get(d.id) ?? 0) > 0, current: who.kind === 'device' && who.id === d.id,
      }));
    return { owner: { current: who.kind === 'owner' }, devices };
  }

  /** WebSocket устройства открылся (+1) или закрылся (-1): для отметки «в сети». */
  connected(id: string, delta: 1 | -1): void {
    const device = this.find(id);
    if (!device) return;
    const n = (this.sockets.get(id) ?? 0) + delta;
    if (n > 0) this.sockets.set(id, n);
    else this.sockets.delete(id);
    this.seen(device);
  }

  /** Записать отложенное «был в сети» (при остановке сервера). */
  flush(): void {
    if (!this.seenTimer) return;
    clearTimeout(this.seenTimer);
    this.seenTimer = undefined;
    try {
      this.save();
    } catch (err) {
      console.warn(`[devices] не удалось записать ${this.file}: ${errorText(err)}`);
    }
  }

  private find(id: string): DeviceRecord | undefined {
    for (const d of this.byKey.values()) if (d.id === id) return d;
    return undefined;
  }

  private seen(device: DeviceRecord): void {
    device.lastSeenAt = new Date().toISOString();
    this.seenTimer ??= setTimeout(() => this.flush(), SEEN_SAVE_MS).unref();
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as { devices?: unknown };
      for (const d of Array.isArray(raw.devices) ? (raw.devices as DeviceRecord[]) : []) {
        if (typeof d?.id === 'string' && typeof d.keyHash === 'string' && typeof d.createdAt === 'string') {
          this.byKey.set(d.keyHash, { ...d, name: typeof d.name === 'string' ? d.name : 'Устройство' });
        }
      }
    } catch (err) {
      // Испорченный файл не перезаписываем молча: откладываем в сторону, устройства подключатся заново.
      const aside = `${this.file}.broken-${Date.now()}`;
      console.error(`[devices] не удалось прочитать ${this.file} (${errorText(err)}). Файл сохранён как ${aside}`);
      renameSync(this.file, aside);
    }
  }

  private save(): void {
    if (this.seenTimer) clearTimeout(this.seenTimer);
    this.seenTimer = undefined;
    mkdirSync(path.dirname(this.file), { recursive: true });
    const json = JSON.stringify({ version: 1, devices: [...this.byKey.values()] }, null, 1);
    const tmp = this.file + '.tmp';
    try {
      writeFileSync(tmp, json, { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, this.file);
    } catch {
      // На Windows rename иногда мешает антивирус — пишем напрямую (как store.ts).
      writeFileSync(this.file, json, { encoding: 'utf8', mode: 0o600 });
    }
  }
}
