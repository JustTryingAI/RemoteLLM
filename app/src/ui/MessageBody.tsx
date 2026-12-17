import { render } from 'preact';
import { createPortal } from 'preact/compat';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Icon } from './common';
import { t } from '../i18n';
import './messageBlocks.css';

type Block = { element: HTMLElement; content: HTMLElement; frame: HTMLElement; chat: HTMLElement };

function Controls({ element, content, frame, chat }: Block) {
  const code = element.tagName === 'PRE';
  const label = code ? t('messageBody.copyBlock') : t('messageBody.copyQuote');
  const [feedback, setFeedback] = useState<{ bottom: boolean; ok: boolean }>();
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const [limit, setLimit] = useState(0);
  const [open, setOpen] = useState(false);

  useLayoutEffect(() => {
    function measure() {
      const line = parseFloat(getComputedStyle(content).lineHeight);
      const preview = line * Math.max(4, Math.min(10, Math.round(chat.clientHeight / (4 * line))));
      // Не прячем пару строк ради кнопки той же высоты.
      const long = content.offsetHeight > preview + 2 * line;
      setLimit(long ? preview : 0);
      if (!long) setOpen(false);
      frame.style.height = long && !open ? preview + 'px' : 'auto';
      frame.classList.toggle('folded', long && !open);
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(chat);
    observer.observe(content);
    return () => observer.disconnect();
  }, [open]);

  function toggle() {
    // Анимируем только нажатие. Новые строки при стриминге растут без перехода.
    const from = frame.getBoundingClientRect().height;
    frame.getAnimations().forEach(animation => animation.cancel());
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      frame.animate([{ height: from + 'px' }, { height: (open ? limit : content.offsetHeight) + 'px' }],
        { duration: 250, easing: 'cubic-bezier(.25,.8,.25,1)' });
    }
    setOpen(!open);
    const offset = element.getBoundingClientRect().top - chat.getBoundingClientRect().top;
    if (open && offset < 0) {
      const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
      chat.scrollBy({ top: offset - 8, behavior: reduced ? 'instant' : 'smooth' });
    }
  }

  async function copy(bottom: boolean) {
    // Читаем всё содержимое, включая часть под градиентом, без элементов управления.
    const text = code ? (content.textContent ?? '').replace(/\n$/, '') : content.innerText.trim();
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch { /* Буфер недоступен. */ }
    window.clearTimeout(timer.current);
    setFeedback({ bottom, ok });
    timer.current = window.setTimeout(() => setFeedback(undefined), ok ? 1600 : 3000);
  }

  function copyButton(bottom: boolean) {
    const active = feedback?.bottom === bottom;
    return <button type="button" class={'block-copy' + (bottom ? ' bottom' : '')}
      title={label} aria-label={t(bottom ? 'messageBody.atBottom' : 'messageBody.atTop', { label })}
      data-feedback={active || undefined} onClick={() => copy(bottom)}>
      <Icon name="copy" size={19} />
      <Icon name={active && !feedback?.ok ? 'alert' : 'check'} size={19} />
    </button>;
  }

  const action = open ? t('messageBody.collapse') : t('messageBody.expand');
  return <>
    {copyButton(false)}
    {limit > 0 && <button type="button" class="block-toggle" aria-expanded={open}
      aria-label={action} data-label={action} onClick={toggle}><Icon name="chevron" size={15} /></button>}
    {limit > 0 && open && copyButton(true)}
    {feedback && createPortal(<span class="block-notice" role="status">
      {feedback.ok ? (code ? t('messageBody.blockCopied') : t('messageBody.quoteCopied')) : t('messageBody.copyFailed')}
    </span>, document.body)}
  </>;
}

type Mounted = { content: HTMLElement; host: HTMLElement; frame: HTMLElement };

// Обновляем Markdown внутри уже существующего блока. Если заменить весь innerHTML,
// следующий фрагмент потока уничтожит нажатую кнопку и состояние Controls.
function updateMessage(root: HTMLElement, html: string, chat: HTMLElement, mounted: Map<HTMLElement, Mounted>) {
  const template = document.createElement('template');
  template.innerHTML = html;

  function sync(parent: HTMLElement, source: ParentNode) {
    let current = parent.firstChild;
    for (const next of Array.from(source.childNodes)) {
      if (current?.isEqualNode(next)) {
        current = current.nextSibling;
        continue;
      }
      const after = current?.nextSibling ?? null;
      if (next instanceof HTMLElement && next.matches('blockquote, pre')) {
        const code = next.tagName === 'PRE';
        const raw = code ? next.querySelector('code')! : next;
        const element = current instanceof HTMLElement && current.tagName === next.tagName
          ? current : document.createElement(next.tagName);
        const reuse = mounted.has(element);
        if (!reuse) {
          const content = document.createElement(code ? 'code' : 'div');
          const frame = document.createElement(code ? 'span' : 'div');
          const host = document.createElement('span');
          frame.className = 'block-frame';
          host.className = 'block-tools';
          element.className = 'message-block';
          frame.append(content);
          element.append(frame, host);
          if (current) current.replaceWith(element);
          else parent.append(element);
          mounted.set(element, { content, host, frame });
        }
        const { content, host, frame } = mounted.get(element)!;
        if (!code) sync(content, raw);
        else if (!reuse || content.textContent !== raw.textContent || content.className !== raw.className) {
          content.className = raw.className;
          content.textContent = raw.textContent;
          const language = raw.className.match(/(?:^|\s)language-([\w+#.-]+)/)?.[1];
          if (language && !/^(text|txt|plaintext)$/i.test(language)) {
            element.dataset.language = language;
            void import('./highlight').then(m => m.highlight(content, language)).catch(() => {});
          } else delete element.dataset.language;
        }
        if (!reuse) render(<Controls element={element} frame={frame} content={content} chat={chat} />, host);
      } else if (next instanceof HTMLElement && next.querySelector('blockquote, pre')) {
        const wrapper = current instanceof HTMLElement && current.cloneNode(false).isEqualNode(next.cloneNode(false))
          ? current : next.cloneNode(false) as HTMLElement;
        if (!current) parent.append(wrapper);
        else if (current !== wrapper) current.replaceWith(wrapper);
        sync(wrapper, next);
      } else if (current) current.replaceWith(next);
      else parent.append(next);
      current = after;
    }
    while (current) {
      const after = current.nextSibling;
      current.remove();
      current = after;
    }
  }

  sync(root, template.content);
  for (const [element, { host }] of mounted) {
    if (!root.contains(element)) {
      render(null, host);
      mounted.delete(element);
    }
  }
}

export function MessageBody({ html }: { html: string }) {
  const root = useRef<HTMLDivElement>(null);
  const mounted = useRef(new Map<HTMLElement, Mounted>());
  useLayoutEffect(() => {
    const chat = root.current!.closest<HTMLElement>('.scroll');
    if (chat) updateMessage(root.current!, html, chat, mounted.current);
  }, [html]);
  useLayoutEffect(() => () => {
    for (const { host } of mounted.current.values()) render(null, host);
    mounted.current.clear();
  }, []);
  return <div ref={root} class="prose" />;
}
