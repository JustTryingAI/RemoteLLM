const KEY = 'remotellm.messageKeys';
export type MessageKeys = 'classic' | 'remotellm';

export function messageKeys(): MessageKeys {
  return localStorage.getItem(KEY) === 'classic' ? 'classic' : 'remotellm';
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
