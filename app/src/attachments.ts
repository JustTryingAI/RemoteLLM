import { useLayoutEffect, useState } from 'preact/hooks';
import type { ImageUpload } from './types';
import { t } from './i18n';

/** Сколько картинок за раз (как на сервере). */
export const MAX_ATTACHMENTS = 6;
/** Длинная сторона, до которой ужимаем большие фото: больше Claude всё равно уменьшит сам. */
const MAX_EDGE = 1568;
/** Картинку до этого размера отправляем как есть — так спрайты и скриншоты не мылятся. */
const KEEP_BYTES = 3_700_000;
const KEEP_EDGE = 8000;

const TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
type UploadType = (typeof TYPES)[number];

export type Attachment = { id: string; name: string; preview: string; upload: ImageUpload };

function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(r.error ?? new Error(t('attachments.readFailed')));
    r.readAsDataURL(blob);
  });
}

function loadImage(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(t('attachments.openFailed')));
    };
    img.src = url;
  });
}

function canvasBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error(t('attachments.compressFailed')))), type, quality),
  );
}

/** Файл с телефона → картинка для Claude: маленькие как есть, большие ужимаем. */
export async function prepareImage(file: File): Promise<Attachment> {
  if (!file.type.startsWith('image/')) throw new Error(t('attachments.notImage', { name: file.name }));
  const known = (TYPES as readonly string[]).includes(file.type);

  if (file.type === 'image/gif') {
    if (file.size > KEEP_BYTES) throw new Error(t('attachments.gifTooBig', { name: file.name }));
    return done(file, file, 'image/gif');
  }

  const img = await loadImage(file);
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  if (known && file.size <= KEEP_BYTES && Math.max(w, h) <= KEEP_EDGE) return done(file, file, file.type as UploadType);

  const scale = Math.min(1, MAX_EDGE / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error(t('attachments.compressFailed'));

  // PNG может быть прозрачным (спрайты) — сначала пробуем PNG, иначе JPEG на белом фоне.
  if (file.type === 'image/png') {
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const png = await canvasBlob(canvas, 'image/png');
    if (png.size <= KEEP_BYTES) return done(file, png, 'image/png');
  }
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  let jpeg = await canvasBlob(canvas, 'image/jpeg', 0.88);
  if (jpeg.size > KEEP_BYTES) jpeg = await canvasBlob(canvas, 'image/jpeg', 0.75);
  return done(file, jpeg, 'image/jpeg');
}

async function done(file: File, blob: Blob, mediaType: UploadType): Promise<Attachment> {
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    name: file.name || t('attachments.defaultName'),
    preview: URL.createObjectURL(blob),
    upload: { mediaType, data: await toBase64(blob) },
  };
}

// Готовые вложения остаются в памяти вкладки до отправки, удаления или выхода.
const drafts = new Map<string, Attachment[]>();

export function clearAttachmentDrafts() {
  for (const files of drafts.values()) {
    for (const file of files) URL.revokeObjectURL(file.preview);
  }
  drafts.clear();
}

/** Поле ввода пересоздаётся с ключом chatId при переходе в другой чат. */
export function useAttachments(chatId?: string) {
  const [items, setItems] = useState<Attachment[]>(() => (chatId && drafts.get(chatId)) || []);
  useLayoutEffect(() => {
    if (!chatId) return;
    if (items.length) drafts.set(chatId, items);
    else drafts.delete(chatId);
  }, [chatId, items]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function add(files: FileList | File[] | null | undefined) {
    const list = [...(files ?? [])].filter((f) => f.type.startsWith('image/'));
    if (!list.length) return;
    setError('');
    const room = MAX_ATTACHMENTS - items.length;
    if (room <= 0) return setError(t('attachments.tooMany', { max: MAX_ATTACHMENTS }));
    if (list.length > room) setError(t('attachments.addedFirst', { room, max: MAX_ATTACHMENTS }));
    setBusy(true);
    const ready: Attachment[] = [];
    for (const f of list.slice(0, room)) {
      try {
        ready.push(await prepareImage(f));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
    setItems((prev) => [...prev, ...ready].slice(0, MAX_ATTACHMENTS));
    setBusy(false);
  }

  function remove(id: string) {
    setItems((prev) => {
      const gone = prev.find((a) => a.id === id);
      if (gone) URL.revokeObjectURL(gone.preview);
      return prev.filter((a) => a.id !== id);
    });
  }

  /** Картинки недоставленного сообщения возвращаются в поле. false — не помещаются. */
  function restore(uploads: ImageUpload[]): boolean {
    if (items.length + uploads.length > MAX_ATTACHMENTS) {
      setError(t('attachments.tooMany', { max: MAX_ATTACHMENTS }));
      return false;
    }
    setItems((prev) => [...prev, ...uploads.map((upload) => ({
      id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, name: t('attachments.defaultName'), preview: `data:${upload.mediaType};base64,${upload.data}`, upload,
    }))]);
    return true;
  }

  function clear() {
    if (chatId) drafts.delete(chatId);
    for (const a of items) URL.revokeObjectURL(a.preview);
    setItems([]);
    setError('');
  }

  return { items, busy, error, add, remove, restore, clear, uploads: items.map((a) => a.upload) };
}
