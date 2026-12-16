const KEY = 'remotellm.messageKeys';
export type MessageKeys = 'classic' | 'remotellm';

/**
 * Без явного выбора: на телефоне и планшете Enter переносит строку
 * (на экранной клавиатуре нет Shift+Enter), на компьютере — отправляет.
 */
export function messageKeys(): MessageKeys {
  const saved = localStorage.getItem(KEY);
  if (saved === 'classic' || saved === 'remotellm') return saved;
  return matchMedia('(pointer: coarse)').matches ? 'remotellm' : 'classic';
}

export function saveMessageKeys(value: MessageKeys) {
  localStorage.setItem(KEY, value);
}

// При выборе варианта в IME некоторые браузеры сбрасывают isComposing до keydown.
export function onMessageKey(event: KeyboardEvent, submit: () => void) {
  if (event.key !== 'Enter' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
  if (event.shiftKey || event.altKey) return;
  if (!event.ctrlKey && !event.metaKey && messageKeys() === 'remotellm') return;
  event.preventDefault();
  if (!event.repeat) submit();
}
