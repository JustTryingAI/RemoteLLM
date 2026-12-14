import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { HttpError } from './errors.js';

/** Картинки, которые понимает Claude и умеет показать телефон. */
export const IMAGE_TYPES = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
} as const;

export type ImageType = keyof typeof IMAGE_TYPES;

const TYPE_BY_EXT: Record<string, ImageType> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

/** Самый большой файл с диска, который отдадим на телефон. */
const MAX_FILE_BYTES = 30 * 1024 * 1024;

export const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;

/** Тип картинки по первым байтам — расширению и заявленному типу не верим. */
export function sniffImage(buf: Buffer): ImageType | undefined {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')) return 'image/gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return undefined;
}

export type ImageFile = { data: Buffer; type: ImageType };

/**
 * Хранилище картинок чатов: то, что ты прислал с телефона, и то, что Claude прочитал
 * инструментом. Имя файла — хеш содержимого, поэтому одинаковые картинки не дублируются.
 */
export class Media {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  save(data: Buffer, type: ImageType): string {
    const id = `${createHash('sha256').update(data).digest('hex').slice(0, 32)}.${IMAGE_TYPES[type]}`;
    const file = path.join(this.dir, id);
    if (!existsSync(file)) writeFileSync(file, data);
    return id;
  }

  /** Картинка из блока сообщения Claude ({type:'image', source:{type:'base64', ...}}). */
  saveBlock(block: unknown): string | undefined {
    const source = (block as { source?: { type?: unknown; media_type?: unknown; data?: unknown } } | null)?.source;
    if (source?.type !== 'base64' || typeof source.data !== 'string') return undefined;
    const data = Buffer.from(source.data, 'base64');
    const type = sniffImage(data);
    return type ? this.save(data, type) : undefined;
  }

  read(id: string): ImageFile {
    const m = /^[a-f0-9]{32}\.(png|jpg|webp|gif)$/.exec(id);
    if (!m) throw new HttpError(400, 'Неверный id картинки');
    const file = path.join(this.dir, id);
    if (!existsSync(file)) throw new HttpError(404, 'Картинка не найдена');
    return { data: readFileSync(file), type: TYPE_BY_EXT[m[1]] };
  }
}

function inside(file: string, root: string): boolean {
  const f = file.toLowerCase();
  const r = root.toLowerCase().replace(/[\\/]+$/, '');
  return f === r || f.startsWith(r + path.sep);
}

/**
 * Картинка с диска ноутбука — только из папок проектов и папок с картинками из настроек
 * (например, куда Codex сохраняет сгенерированное). Только картинки, не больше 30 МБ.
 */
export function readImageFile(requested: string, baseDir: string, roots: string[]): ImageFile {
  if (!IMAGE_EXT_RE.test(requested)) throw new HttpError(415, 'Показываю только картинки png, jpg, webp и gif');
  let file: string;
  try {
    file = realpathSync(path.resolve(baseDir, requested));
  } catch {
    throw new HttpError(404, 'Файл не найден');
  }
  const allowed = roots.some((r) => {
    try {
      return inside(file, realpathSync(r));
    } catch {
      return false;
    }
  });
  if (!allowed) throw new HttpError(403, 'Эта папка не открыта для телефона');
  const st = statSync(file);
  if (!st.isFile()) throw new HttpError(404, 'Файл не найден');
  if (st.size > MAX_FILE_BYTES) throw new HttpError(413, 'Картинка больше 30 МБ');
  const data = readFileSync(file);
  const type = sniffImage(data);
  if (!type) throw new HttpError(415, 'Файл не похож на картинку');
  return { data, type };
}
