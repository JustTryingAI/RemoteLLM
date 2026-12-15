import { useEffect, useRef, useState } from 'preact/hooks';
import { ApiError, imageBlobUrl } from '../api';
import type { Attachment } from '../attachments';
import { MAX_ATTACHMENTS } from '../attachments';
import { Icon, reserveBackEntry, useBackClose } from './common';

export type ImageItem = { url: string; alt: string };

/** Пути к картинкам в ответе Claude: D:\...\wolf.png, art/hit_01.png, ./out.webp. */
const IMG_PATH_RE = /(?:[A-Za-z]:[\\/]|\.{0,2}[\\/])?(?:[\w.\-а-яёА-ЯЁ]+[\\/])*[\w.\-а-яёА-ЯЁ]+\.(?:png|jpe?g|webp|gif)(?![\w])/gi;

export function imagePaths(text: string, limit = 8): string[] {
  const clean = text.replace(/https?:\/\/\S+/g, ' ');
  const out = new Set<string>();
  for (const m of clean.matchAll(IMG_PATH_RE)) {
    out.add(m[0]);
    if (out.size >= limit) break;
  }
  return [...out];
}

const baseName = (p: string) => p.split(/[\\/]/).pop() || p;

function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 403) return 'папка закрыта для телефона';
    if (err.status === 404) return 'файл не найден';
    if (err.status === 413) return 'слишком большая';
    return err.message;
  }
  return 'не загрузилась';
}

/** Превью картинки с сервера (с токеном). Нажатие — открыть на весь экран. */
function Thumb(props: { item: ImageItem; hideMissing?: boolean; onOpen: (src: string) => void }) {
  const [src, setSrc] = useState<string>();
  const [err, setErr] = useState<unknown>();
  useEffect(() => {
    let alive = true;
    setSrc(undefined);
    setErr(undefined);
    imageBlobUrl(props.item.url).then(
      (s) => alive && setSrc(s),
      (e) => alive && setErr(e),
    );
    return () => {
      alive = false;
    };
  }, [props.item.url]);

  if (err) {
    if (props.hideMissing && err instanceof ApiError && (err.status === 404 || err.status === 415)) return null;
    return (
      <span class="thumb thumb--error" title={props.item.alt}>
        <Icon name="image" size={18} />
        <span>
          {baseName(props.item.alt)}: {errorText(err)}
        </span>
      </span>
    );
  }
  if (!src) return <span class="thumb thumb--loading" aria-label="Загружаем картинку" />;
  return (
    <button type="button" class="thumb" onClick={() => props.onOpen(src)} aria-label={`Открыть картинку ${baseName(props.item.alt)}`}>
      <img src={src} alt={props.item.alt} />
    </button>
  );
}

export function ImageStrip(props: { items: ImageItem[]; hideMissing?: boolean; align?: 'start' | 'end' }) {
  const [open, setOpen] = useState<{ src: string; alt: string } | null>(null);
  if (!props.items.length) return null;
  return (
    <>
      <div class={`thumbs${props.align === 'end' ? ' thumbs--end' : ''}`}>
        {props.items.map((it) => (
          <Thumb key={it.url} item={it} hideMissing={props.hideMissing} onOpen={(src) => {
            reserveBackEntry();
            setOpen({ src, alt: it.alt });
          }} />
        ))}
      </div>
      {open && <ImageViewer src={open.src} alt={open.alt} onClose={() => setOpen(null)} />}
    </>
  );
}

/** Картинка на весь экран. Нажатие — вписать / в натуральную величину. */
export function ImageViewer(props: { src: string; alt: string; onClose: () => void }) {
  const close = useBackClose(props.onClose);
  const [zoom, setZoom] = useState(false);
  return (
    <div class="viewer" role="dialog" aria-modal="true" aria-label={baseName(props.alt) || 'Картинка'}>
      <div class="viewer__bar">
        <span class="viewer__title">{baseName(props.alt)}</span>
        <a class="icon-btn viewer__btn" href={props.src} download={baseName(props.alt) || 'image'} aria-label="Сохранить картинку" title="Сохранить">
          <Icon name="download" />
        </a>
        <button type="button" class="icon-btn viewer__btn" onClick={close} aria-label="Закрыть" title="Закрыть">
          <Icon name="x" />
        </button>
      </div>
      <div class={`viewer__stage${zoom ? ' viewer__stage--zoom' : ''}`} onClick={() => setZoom(!zoom)}>
        <img src={props.src} alt={props.alt} />
      </div>
      <p class="viewer__hint">{zoom ? 'Нажмите, чтобы вписать в экран' : 'Нажмите, чтобы увеличить'}</p>
    </div>
  );
}

/** Кнопка «прикрепить картинку»: галерея или камера телефона. */
export function AttachButton(props: { onFiles: (files: FileList | null) => void; disabled?: boolean; count: number }) {
  const input = useRef<HTMLInputElement>(null);
  const full = props.count >= MAX_ATTACHMENTS;
  return (
    <>
      <button
        type="button"
        class="composer__attach"
        aria-label={full ? `Уже ${MAX_ATTACHMENTS} картинок` : 'Прикрепить картинку'}
        title="Прикрепить картинку"
        disabled={props.disabled || full}
        onClick={() => input.current?.click()}
      >
        <Icon name="attach" />
      </button>
      <input
        ref={input}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          const el = e.target as HTMLInputElement;
          props.onFiles(el.files);
          el.value = '';
        }}
      />
    </>
  );
}

/** Прикреплённые картинки над полем ввода. */
export function AttachmentStrip(props: { items: Attachment[]; busy: boolean; onRemove: (id: string) => void }) {
  if (!props.items.length && !props.busy) return null;
  return (
    <div class="attachments" aria-label="Прикреплённые картинки">
      {props.items.map((a) => (
        <span class="attachment">
          <img src={a.preview} alt={a.name} />
          <button type="button" class="attachment__remove" aria-label={`Убрать ${a.name}`} onClick={() => props.onRemove(a.id)}>
            <Icon name="x" size={14} />
          </button>
        </span>
      ))}
      {props.busy && <span class="attachment attachment--loading" aria-label="Готовим картинку" />}
    </div>
  );
}
