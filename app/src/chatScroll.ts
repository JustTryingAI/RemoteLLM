const KEY = 'remotellm.chatScroll';
export type ChatScroll = 'latest' | 'stay';

/** Read on send or resize so an already open chat picks up changes from Settings. */
export function chatScroll(): ChatScroll {
  return localStorage.getItem(KEY) === 'stay' ? 'stay' : 'latest';
}

export function saveChatScroll(mode: ChatScroll) {
  localStorage.setItem(KEY, mode);
}
