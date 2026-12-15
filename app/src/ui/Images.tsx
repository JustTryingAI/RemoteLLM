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

type Point = { x: number; y: number };
const clamp = (n: number, max: number) => Math.min(max, Math.max(-max, n));
const FINE_POINTER = typeof matchMedia === 'function' && matchMedia('(pointer: fine)').matches;

/** Масштабируем относительно середины щипка. После отпускания одного пальца остаётся панорамирование. */
export function ImageViewer(props: { src: string; alt: string; onClose: () => void }) {
  const close = useBackClose(props.onClose);
  const stage = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const fingers = useRef(new Map<number, Point>());
  const view = useRef({ scale: 1, x: 0, y: 0 });
  const tap = useRef<Point | null>(null);
  const [zoom, setZoom] = useState(false);

  function transform(scale: number, x: number, y: number) {
    const box = stage.current!, img = image.current!;
    const dx = Math.max(0, (img.offsetWidth * scale - box.clientWidth) / 2);
    const dy = Math.max(0, (img.offsetHeight * scale - box.clientHeight) / 2);
    view.current = { scale, x: clamp(x, dx), y: clamp(y, dy) };
    img.style.transform = `translate3d(${view.current.x}px,${view.current.y}px,0) scale(${scale})`;
    setZoom(scale > 1);
  }
  /** Увеличение до натурального размера картинки, но не меньше чем вдвое. */
  function fullScale() {
    const img = image.current!;
    return Math.max(2, img.offsetWidth ? img.naturalWidth / img.offsetWidth : 0);
  }
  /** Масштаб, при котором точка (cx, cy) от центра сцены остаётся на месте. */
  function zoomAt(target: number, cx: number, cy: number) {
    const { scale, x, y } = view.current;
    target = Math.max(1, Math.min(Math.max(8, fullScale()), target));
    transform(target, cx + (x - cx) * target / scale, cy + (y - cy) * target / scale);
  }
  function fromCenter(clientX: number, clientY: number) {
    const rect = stage.current!.getBoundingClientRect();
    return [clientX - rect.left - rect.width / 2, clientY - rect.top - rect.height / 2] as const;
  }
  useEffect(() => {
    // На ПК колесо мыши (и щипок тачпада) увеличивает вокруг курсора. Обработчик не пассивный,
    // чтобы не прокручивать и не масштабировать страницу под просмотром.
    const el = stage.current!;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const step = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomAt(view.current.scale * Math.exp(-step * 0.002), ...fromCenter(e.clientX, e.clientY));
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, []);
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const obs = new ResizeObserver(() => {
      const { scale, x, y } = view.current;
      if (stage.current && image.current) transform(scale, x, y);
    });
    obs.observe(stage.current!);
    return () => obs.disconnect();
  }, []);

  function down(e: PointerEvent) {
    const points = fingers.current;
    if (e.button !== 0 || points.size >= 2) return;
    const point = { x: e.clientX, y: e.clientY };
    points.set(e.pointerId, point);
    tap.current = points.size === 1 ? point : null;
    stage.current!.setPointerCapture(e.pointerId);
  }
  function move(e: PointerEvent) {
    const points = fingers.current;
    const old = points.get(e.pointerId);
    if (!old) return;
    const next = { x: e.clientX, y: e.clientY };
    const other = [...points.values()].find(p => p !== old);
    points.set(e.pointerId, next);
    const { scale, x, y } = view.current;
    if (!other) {
      if (tap.current && Math.hypot(next.x - tap.current.x, next.y - tap.current.y) > 5) tap.current = null;
      if (scale > 1) transform(scale, x + next.x - old.x, y + next.y - old.y);
      return;
    }
    const before = Math.hypot(old.x - other.x, old.y - other.y);
    if (before < 1) return;
    const after = Math.hypot(next.x - other.x, next.y - other.y);
    const target = Math.max(1, Math.min(Math.max(8, fullScale()), scale * after / before));
    const box = stage.current!.getBoundingClientRect();
    const cx = (old.x + other.x - box.width) / 2 - box.left;
    const cy = (old.y + other.y - box.height) / 2 - box.top;
    transform(target, cx + (next.x - old.x) / 2 + (x - cx) * target / scale,
      cy + (next.y - old.y) / 2 + (y - cy) * target / scale);
  }
  function end(e: PointerEvent) {
    if (!fingers.current.delete(e.pointerId)) return;
    if (e.type === 'pointerup' && tap.current && !fingers.current.size) {
      // Нажатие увеличивает до натурального размера в точке нажатия, повторное — сбрасывает.
      if (view.current.scale > 1) transform(1, 0, 0);
      else zoomAt(fullScale(), ...fromCenter(e.clientX, e.clientY));
    }
    tap.current = null;
  }

  return (
    <div class="viewer" role="dialog" aria-modal="true" aria-label={baseName(props.alt) || 'Картинка'}>
      <div class="viewer__bar">
        <button type="button" class="icon-btn viewer__btn" onClick={close} aria-label="Назад" title="Назад"
          onTouchEnd={e => { if (!e.touches.length) { e.preventDefault(); close(); } }}>
          <Icon name="back" />
        </button>
        <span class="viewer__title">{baseName(props.alt)}</span>
        <a class="icon-btn viewer__btn" href={props.src} download={baseName(props.alt) || 'image'} aria-label="Сохранить картинку" title="Сохранить">
          <Icon name="download" />
        </a>
      </div>
      <div ref={stage} class={`viewer__stage${zoom ? ' viewer__stage--zoom' : ''}`}
        onPointerDown={down} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}>
        <img ref={image} src={props.src} alt={props.alt} draggable={false} />
      </div>
      <p class="viewer__hint">{FINE_POINTER
        ? (zoom ? 'Перетаскивайте мышью · колесо меняет масштаб · нажмите для сброса' : 'Нажмите или прокрутите колесо для увеличения')
        : (zoom ? 'Перемещайте одним пальцем · тап для сброса' : 'Разведите пальцы или нажмите для увеличения')}</p>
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
