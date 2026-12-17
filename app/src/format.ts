import MarkdownIt from 'markdown-it';
import { locale, t } from './i18n';

// html: false — HTML из ответа показывается как текст, а не вставляется в страницу.
const md = new MarkdownIt({ html: false, linkify: true, breaks: false, typographer: false });
const inlineCode = md.renderer.rules.code_inline!;
md.renderer.rules.code_inline = (tokens, idx, opts, env, self) => {
  const code = inlineCode(tokens, idx, opts, env, self);
  const path = tokens[idx].content;
  if (env?.reader || tokens[idx].level || !/^(?:[a-z]:)?[^<>:"|?*\n]+\.[a-z0-9]{1,10}$/i.test(path)) return code;
  return `<button class="project-file" data-project-file="${md.utils.escapeHtml(path)}">${code}</button>`;
};
const defaultLink = md.renderer.rules.link_open ?? ((t, i, o, _e, self) => self.renderToken(t, i, o));
md.renderer.rules.link_open = (tokens, idx, opts, env, self) => {
  tokens[idx].attrSet('target', '_blank');
  tokens[idx].attrSet('rel', 'noopener noreferrer');
  return defaultLink(tokens, idx, opts, env, self);
};

// Картинки внутри явных ссылок сохраняют переход по ссылке.
const defaultImage = md.renderer.rules.image!;
md.renderer.rules.image = (tokens, idx, opts, env, self) => {
  if (env?.reader) {
    const src = md.utils.escapeHtml(String(tokens[idx].attrGet('src') || ''));
    const alt = md.utils.escapeHtml(self.renderInlineAsText(tokens[idx].children || [], opts, env));
    if (/^(?:[a-z]+:|[/\\])/i.test(src)) return `<span class="reader__caption">${alt || md.utils.escapeHtml(t('format.externalImage'))}</span>`;
    return `<img loading="lazy" alt="${alt}" data-file="${src}">`;
  }
  const img = defaultImage(tokens, idx, opts, env, self);
  for (let i = idx - 1; i >= 0 && tokens[idx].level > 0; i--) {
    if (tokens[i].type === 'link_open') return img;
    if (tokens[i].type === 'link_close' || tokens[i].level === 0) break;
  }
  const label = md.utils.escapeHtml(t('format.openImage', { alt: String(tokens[idx].attrGet('alt') || t('format.image')) }));
  return `<button type="button" class="inline-image" aria-label="${label}">${img}</button>`;
};

// В собственных сообщениях распознаём только явные веб-адреса, без разбора Markdown.
export function webLinks(text: string) {
  return (md.linkify.match(text) ?? []).filter(link => link.schema === 'https:' || link.schema === 'http:');
}

export function renderMarkdown(text: string, reader = false): string {
  return md.render(text, { reader }).replace(/<table>/g, '<div class="table-wrap"><table>').replace(/<\/table>/g, '</table></div>');
}

const shortDate = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' });
const fixed = (digits: number) => new Intl.NumberFormat(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits });
const oneDecimal = fixed(1);
const whole = fixed(0);

/** «now», «5 min», «3 h», «yesterday», «Dec 12» — in the interface language. */
export function relTime(iso: string | number, now = Date.now()): string {
  const at = typeof iso === 'number' ? iso : Date.parse(iso);
  const diff = Math.max(0, now - at) / 1000;
  if (diff < 45) return t('format.now');
  if (diff < 3600) return t('format.minutes', { n: Math.round(diff / 60) });
  const d = new Date(at);
  const today = new Date(now);
  if (diff < 86_400 && d.getDate() === today.getDate()) return t('format.hours', { n: Math.round(diff / 3600) });
  const yesterday = new Date(now - 86_400_000);
  if (d.toDateString() === yesterday.toDateString()) return t('format.yesterday');
  // Без точки сокращения: «12 дек», а не «12 дек.».
  return shortDate.format(d).replace(/\./g, '');
}

export function duration(ms: number): string {
  const s = ms / 1000;
  if (s < 60) return t('format.seconds', { s: (s < 10 ? oneDecimal : whole).format(s) });
  const m = Math.floor(s / 60);
  const rest = Math.round(s % 60);
  return rest ? t('format.minSec', { m, s: rest }) : t('format.minutes', { n: m });
}

export function cost(usd: number | undefined): string {
  if (usd === undefined) return '';
  return `≈ $${fixed(usd < 1 ? 3 : 2).format(usd)}`;
}
