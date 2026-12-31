import type { RefObject } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';

const key = (id: string) => 'remotellm.draft.' + id;
let focusCreated: string | undefined;

function save(id: string, value: string) {
  if (value) localStorage.setItem(key(id), value);
  else localStorage.removeItem(key(id));
}

// При переключении чатов поле пересоздаётся, а отправка может ещё идти.
type Pending = { sent: string; next: string; finish?: (text: string) => void };
const pending = new Map<string, Pending>();
const combined = (p: Pending) => [p.sent, p.next].filter(Boolean).join('\n');

/** Поле растёт до 5 строк, дальше — свой скролл. */
export function useGrowingField(ref: RefObject<HTMLTextAreaElement | null>, text: string) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      el.style.height = 'auto';
      el.style.height = `${el.scrollHeight}px`;
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width === el.clientWidth) return;
      width = el.clientWidth;
      fit();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [text]);
}

export function useMessageDraft(id = 'new') {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [text, update] = useState(() => pending.get(id)?.next ?? localStorage.getItem(key(id)) ?? '');
  const [sending, setSending] = useState(() => pending.has(id));

  useLayoutEffect(() => {
    if (focusCreated === id) {
      focusCreated = undefined;
      ref.current?.focus({ preventScroll: true });
    }
  }, [id]);

  useLayoutEffect(() => {
    const p = pending.get(id);
    if (!p) return;
    p.finish = value => { update(value); setSending(false); };
    return () => { delete p.finish; };
  }, [id, sending]);

  function setText(value: string) {
    const p = pending.get(id);
    if (p) p.next = value;
    save(id, p ? combined(p) : value);
    update(value);
  }

  function begin() {
    ref.current?.focus({ preventScroll: true });
    pending.set(id, { sent: text, next: '' });
    setSending(true);
    update('');
  }

  function finish(ok: boolean, createdId?: string) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    const value = ok ? p.next : combined(p);
    // На широком экране новый чат уже может быть открыт из бокового списка.
    // Если там начали писать, оставляем оба черновика в исходных полях.
    const transfer = createdId && !localStorage.getItem(key(createdId));
    if (createdId && transfer) {
      if (ref.current && document.activeElement === ref.current) focusCreated = createdId;
      if (value) save(createdId, value);
    }
    // Не перезаписываем изменения из другой вкладки.
    if ((localStorage.getItem(key(id)) ?? '') === combined(p)) save(id, transfer ? '' : value);
    p.finish?.(transfer ? '' : value);
  }

  return { ref, text, setText, sending, begin, finish };
}
