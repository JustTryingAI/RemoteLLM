// Interface language. English is the default; if one of the device's preferred languages is
// supported, that one wins; the user can pin a language in "More → Language".
// The language is fixed for the page's lifetime: switching it reloads the page, so module-level
// constants and Intl formatters may call t() and use `locale` directly.
import type { ComponentChild } from 'preact';
import { en, type Key } from './en';
import { ru } from './ru';
import type { Dict, Phrase } from './types';

export type { Key } from './en';
export type Lang = 'en' | 'ru';
export type LangChoice = Lang | 'system';

/** Supported languages, named in their own language. */
export const LANGS: readonly { id: Lang; name: string }[] = [
  { id: 'en', name: 'English' },
  { id: 'ru', name: 'Русский' },
];

const DICTS: Record<Lang, Dict<typeof en>> = { en, ru };
const KEY = 'remotellm.lang';

function supported(v: unknown): v is Lang {
  return LANGS.some((l) => l.id === v);
}

/** The first supported language among the device's preferred ones, otherwise English. */
export function systemLang(): Lang {
  const prefs = navigator.languages?.length ? navigator.languages : [navigator.language];
  for (const tag of prefs) {
    const base = tag?.toLowerCase().split('-')[0];
    if (supported(base)) return base;
  }
  return 'en';
}

export function langChoice(): LangChoice {
  const v = localStorage.getItem(KEY);
  return supported(v) ? v : 'system';
}

/** Save the choice and reload: every string and formatter picks up the new language. */
export function setLang(choice: LangChoice): void {
  if (choice === langChoice()) return;
  if (choice === 'system') localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, choice);
  location.reload();
}

const choice = langChoice();
export const lang: Lang = choice === 'system' ? systemLang() : choice;

/** BCP 47 tag for Intl: the device's own regional variant if it speaks this language (en-GB, ru-RU). */
export const locale: string =
  (navigator.languages ?? [navigator.language]).find((tag) => tag?.toLowerCase().split('-')[0] === lang) ?? lang;

document.documentElement.lang = lang;

const pluralRules = new Intl.PluralRules(lang);

export type Params = Record<string, string | number>;

function pick(phrase: Phrase, params?: Params): string {
  if (typeof phrase === 'string') return phrase;
  const n = Number(params?.n ?? 0);
  return phrase[pluralRules.select(n)] ?? phrase.other ?? phrase.many ?? phrase.one ?? '';
}

function fill(text: string, params?: Params): string {
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (all, name: string) => (name in params ? String(params[name]) : all));
}

/**
 * Translated string. `{name}` placeholders are filled from params.
 * For plural phrases pass the count as `n`: t('feed.steps', { n: 3 }) → "3 steps".
 */
export function t(key: Key, params?: Params): string {
  const phrase = DICTS[lang][key] ?? en[key];
  return fill(pick(phrase as Phrase, params), params);
}

/**
 * Like t(), but placeholders may be JSX: tx('reader.openIn', { link: <a href="…">…</a> }).
 * Returns an array to render as children.
 */
export function tx(key: Key, params: Record<string, ComponentChild>): ComponentChild[] {
  const plain: Params = {};
  for (const [k, v] of Object.entries(params)) if (typeof v === 'string' || typeof v === 'number') plain[k] = v;
  const text = pick((DICTS[lang][key] ?? en[key]) as Phrase, plain);
  return text.split(/\{(\w+)\}/g).map((part, i) => (i % 2 ? (part in params ? params[part] : `{${part}}`) : part));
}

/**
 * Text the server stored in several languages (chat entries are shared by devices with different
 * languages): English in the field itself, other languages in `l10n[lang][field]`.
 */
export function loc<T extends { l10n?: Partial<Record<string, Record<string, string>>> }>(
  item: T,
  field: string,
  english: string | undefined,
): string {
  return item.l10n?.[lang]?.[field] ?? english ?? '';
}
