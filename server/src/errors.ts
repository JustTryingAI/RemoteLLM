import { t, texts, type Key, type Lang, type Params, type Text } from './i18n/index.js';

/**
 * Ошибка для человека: ключ словаря и подстановки. message — английский текст (для журнала),
 * text(lang) — на нужном языке: HTTP-ответ на языке запроса, запись в чате — на всех сразу.
 */
export class LocalizedError extends Error {
  constructor(
    readonly key: Key,
    readonly params?: Params,
  ) {
    super(t('en', key, params));
  }

  text(lang: Lang): string {
    return t(lang, this.key, this.params);
  }
}

export class HttpError extends LocalizedError {
  constructor(
    readonly status: number,
    key: Key,
    params?: Params,
  ) {
    super(key, params);
  }
}

export function errorText(err: unknown, lang: Lang = 'en'): string {
  if (err instanceof LocalizedError) return err.text(lang);
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Текст ошибки на всех языках — для записи в чат и подстановки в другие фразы. */
export function errorTexts(err: unknown): Text {
  return err instanceof LocalizedError ? texts(err.key, err.params) : errorText(err);
}
