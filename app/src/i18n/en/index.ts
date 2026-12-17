import core from './core';
import chat from './chat';
import feed from './feed';
import list from './list';
import model from './model';

// Each part owns its own key prefixes; a key repeated in two parts would silently shadow the other.
const parts = [core, chat, feed, list, model];
export const en = Object.assign({}, ...parts) as typeof core & typeof chat & typeof feed & typeof list & typeof model;
export type Key = keyof typeof en;

if (import.meta.env.DEV) {
  const total = parts.reduce<number>((sum, p) => sum + Object.keys(p).length, 0);
  if (total !== Object.keys(en).length) console.error('[i18n] the same key is defined in two dictionary parts');
}
