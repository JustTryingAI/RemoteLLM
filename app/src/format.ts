import MarkdownIt from 'markdown-it';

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
    if (/^(?:[a-z]+:|[/\\])/i.test(src)) return `<span class="reader__caption">${alt || 'Внешнее изображение'}</span>`;
    return `<img loading="lazy" alt="${alt}" data-file="${src}">`;
  }
  const img = defaultImage(tokens, idx, opts, env, self);
  for (let i = idx - 1; i >= 0 && tokens[idx].level > 0; i--) {
    if (tokens[i].type === 'link_open') return img;
    if (tokens[i].type === 'link_close' || tokens[i].level === 0) break;
  }
  const alt = md.utils.escapeHtml(String(tokens[idx].attrGet('alt') || 'Изображение'));
  return `<button type="button" class="inline-image" aria-label="Открыть на весь экран: ${alt}">${img}</button>`;
};

// В собственных сообщениях распознаём только явные веб-адреса, без разбора Markdown.
export function webLinks(text: string) {
  return (md.linkify.match(text) ?? []).filter(link => link.schema === 'https:' || link.schema === 'http:');
}

export function renderMarkdown(text: string, reader = false): string {
  return md.render(text, { reader }).replace(/<table>/g, '<div class="table-wrap"><table>').replace(/<\/table>/g, '</table></div>');
}

function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

export function countLabel(n: number, one: string, few: string, many: string): string {
  return `${n} ${plural(n, one, few, many)}`;
}

const MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

/** «сейчас», «5 мин», «3 ч», «вчера», «12 дек». */
export function relTime(iso: string | number, now = Date.now()): string {
  const t = typeof iso === 'number' ? iso : Date.parse(iso);
  const diff = Math.max(0, now - t) / 1000;
  if (diff < 45) return 'сейчас';
  if (diff < 3600) return `${Math.round(diff / 60)} мин`;
  const d = new Date(t);
  const today = new Date(now);
  if (diff < 86_400 && d.getDate() === today.getDate()) return `${Math.round(diff / 3600)} ч`;
  const yesterday = new Date(now - 86_400_000);
  if (d.toDateString() === yesterday.toDateString()) return 'вчера';
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

export function duration(ms: number): string {
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0).replace('.', ',')} с`;
  const m = Math.floor(s / 60);
  const rest = Math.round(s % 60);
  return rest ? `${m} мин ${rest} с` : `${m} мин`;
}

export function cost(usd: number | undefined): string {
  if (usd === undefined) return '';
  return `≈ $${usd.toFixed(usd < 1 ? 3 : 2).replace('.', ',')}`;
}
