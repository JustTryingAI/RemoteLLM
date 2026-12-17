/**
 * Языки текстов, которые сервер показывает людям: английский по умолчанию, русский по запросу.
 *
 * - Ответы на HTTP-запросы (ошибки, списки) — на языке запроса: заголовок X-Lang, иначе Accept-Language.
 * - Записи чата и сам чат видят устройства с разными языками, поэтому их тексты хранятся сразу на всех:
 *   в поле — английский, в l10n.<язык>.<поле> — остальные. Клиент выбирает свой (loc() в app/src/i18n).
 * - Сообщения для агента и журнал сервера — только по-английски, их здесь нет.
 */
import type { IncomingMessage } from 'node:http';
import { en } from './en.js';
import { ru } from './ru.js';

export type Lang = 'en' | 'ru';
export const LANGS: readonly Lang[] = ['en', 'ru'];

export type PluralForms = Partial<Record<Intl.LDMLPluralRule, string>>;
/** Те же ключи, что в английском словаре: строка остаётся строкой, формы числа — формами. */
export type Dict<T> = { [K in keyof T]: T[K] extends string ? string : PluralForms };
export type Key = keyof typeof en;

/** Текст на каждом языке. */
export type Texts = Record<Lang, string>;
/** Текст для людей: одна строка на всех (например, от агента) или своя на каждом языке. */
export type Text = string | Texts;
/** Переводы полей объекта: l10n.ru.title — русский заголовок к английскому title. */
export type L10n = Partial<Record<Lang, Record<string, string>>>;
/** Параметр подстановки может и сам быть переведённым текстом. */
export type Params = Record<string, string | number | Texts>;

const DICTS: Record<Lang, Dict<typeof en>> = { en, ru };
const rules = Object.fromEntries(LANGS.map((l) => [l, new Intl.PluralRules(l)])) as Record<Lang, Intl.PluralRules>;

function supported(v: string | undefined): v is Lang {
  return !!v && (LANGS as readonly string[]).includes(v);
}

/** Строка на языке lang. {name} — подстановки; у слов с формами числа число передают как n. */
export function t(lang: Lang, key: Key, params?: Params): string {
  const phrase = (DICTS[lang][key] ?? en[key]) as string | PluralForms;
  const text = typeof phrase === 'string'
    ? phrase
    : phrase[rules[lang].select(Number(params?.n ?? 0))] ?? phrase.other ?? phrase.many ?? phrase.one ?? '';
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (all, name: string) => {
    const v = params[name];
    return v === undefined ? all : typeof v === 'object' ? v[lang] : String(v);
  });
}

/** Одна фраза на всех языках. */
export function texts(key: Key, params?: Params): Texts {
  return textsOf((lang) => t(lang, key, params));
}

/** Собрать текст на каждом языке — когда фраза составная. */
export function textsOf(make: (lang: Lang) => string): Texts {
  return Object.fromEntries(LANGS.map((l) => [l, make(l)])) as Texts;
}

/** Текст на нужном языке; общая строка — как есть. */
export function inLang(text: Text, lang: Lang): string {
  return typeof text === 'string' ? text : text[lang];
}

/**
 * Переводы полей для l10n: только языки, где текст отличается от английского.
 * Ключ — путь поля: 'title', 'always.scope'. Нечего переводить — undefined.
 */
export function l10nOf(fields: Record<string, Text | undefined>): L10n | undefined {
  let out: L10n | undefined;
  for (const [field, text] of Object.entries(fields)) {
    if (!text || typeof text === 'string') continue;
    for (const lang of LANGS) {
      if (lang === 'en' || text[lang] === text.en) continue;
      ((out ??= {})[lang] ??= {})[field] = text[lang];
    }
  }
  return out;
}

/** Поля записи: английский — в самих полях, остальные языки — в l10n. */
export function localized<K extends string>(fields: Record<K, Text>): Record<K, string> & { l10n?: L10n } {
  const out = Object.fromEntries(Object.entries<Text>(fields).map(([k, v]) => [k, inLang(v, 'en')])) as Record<K, string> & { l10n?: L10n };
  const l10n = l10nOf(fields);
  if (l10n) out.l10n = l10n;
  return out;
}

/** Объединить переводы: b поверх a. */
export function mergeL10n(a: L10n | undefined, b: L10n | undefined): L10n | undefined {
  if (!b) return a;
  const out: L10n = { ...a };
  for (const lang of LANGS) if (b[lang]) out[lang] = { ...a?.[lang], ...b[lang] };
  return out;
}

/** Убрать перевод полей из l10n (поле стало общим или исчезло). */
export function dropL10n(l10n: L10n | undefined, fields: string[]): L10n | undefined {
  if (!l10n) return undefined;
  const out: L10n = {};
  for (const lang of LANGS) {
    const rest = Object.fromEntries(Object.entries(l10n[lang] ?? {}).filter(([k]) => !fields.includes(k)));
    if (Object.keys(rest).length) out[lang] = rest;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Подставить перевод в объект для ответа на HTTP-запрос (верхний уровень полей) и убрать l10n. */
export function resolveL10n<T extends { l10n?: L10n }>(item: T, lang: Lang): Omit<T, 'l10n'> {
  const { l10n, ...rest } = item;
  return { ...rest, ...l10n?.[lang] } as Omit<T, 'l10n'>;
}

/** Язык запроса: X-Lang от приложения, иначе первый поддерживаемый из Accept-Language, иначе английский. */
export function requestLang(req: IncomingMessage): Lang {
  const pick = (tag: string | undefined) => tag?.trim().toLowerCase().split(/[-_;]/)[0];
  const header = req.headers['x-lang'];
  const own = pick(Array.isArray(header) ? header[0] : header);
  if (supported(own)) return own;
  const accepted = (req.headers['accept-language'] ?? '')
    .split(',')
    .map((part) => {
      const [tag, ...attrs] = part.split(';');
      const q = Number(attrs.find((a) => a.trim().startsWith('q='))?.trim().slice(2) ?? 1);
      return { lang: pick(tag), q: Number.isFinite(q) ? q : 0 };
    })
    .filter((x) => x.q > 0)
    .sort((a, b) => b.q - a.q);
  return accepted.find((x) => supported(x.lang))?.lang as Lang | undefined ?? 'en';
}
