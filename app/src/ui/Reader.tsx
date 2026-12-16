import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { api, type ProjectFile } from '../api';
import { fileHash, openFile, resolveFile, type FileLink } from '../files';
import { renderMarkdown } from '../format';
import { back } from '../router';
import { useApp } from '../store';
import { Icon } from './common';
import './reader.css';

function remember(change: Record<string, unknown>) {
  history.replaceState({ ...history.state, ...change }, '');
}

export function Reader({ target }: { target: FileLink }) {
  const projects = useApp(s => s.projects);
  const dialog = useRef<HTMLDialogElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const lastScroll = useRef(0);
  const [file, setFile] = useState<ProjectFile>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [source, setSource] = useState(!!history.state?.source);
  const [search, setSearch] = useState(false);
  const [tools, setTools] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const [total, setTotal] = useState(0);
  const marks = useRef<HTMLElement[]>([]);
  const name = file?.name || target.file.split('/').pop();
  const markdown = file?.kind === 'markdown';
  const readable = markdown || file?.kind === 'text';
  const html = useMemo(() => markdown && !source ? renderMarkdown(file?.data || '', true) : '', [file, source]);
  const folder = target.file.split('/').slice(0, -1).join(' / ');
  const project = projects.find(p => p.id === file?.project)?.name || target.project;

  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, []);
  useEffect(() => {
    let alive = true;
    api.file(target.project, target.file).then(result => {
      if (alive) setFile(result);
    }).catch(err => { if (alive) setError(err.message); });
    return () => { alive = false; };
  }, []);

  useLayoutEffect(() => {
    if (!file) return;
    const container = body.current!;
    container.scrollTop = history.state?.readerTop || 0;
  }, [file, source]);

  useEffect(() => {
    if (!html || !file) return;
    let alive = true;
    const observer = new IntersectionObserver(items => {
      for (const entry of items) {
        if (!entry.isIntersecting) continue;
        const img = entry.target as HTMLImageElement;
        observer.unobserve(img);
        const path = img.dataset.file || '';
        // No external requests or cross-project embeds from a document.
        if (/^(?:[a-z]+:|[/\\])/i.test(path)) continue;
        const link = resolveFile(path, file, projects);
        if (!link || link.project !== file.project || !/\.(png|jpe?g|gif|webp)$/i.test(link.file)) continue;
        void api.file(link.project, link.file).then(image => {
          if (alive && image.kind === 'image' && image.data) img.src = image.data;
        }).catch(() => { /* Keep alternate text. */ });
      }
    }, { root: body.current, rootMargin: '200px' });
    body.current!.querySelectorAll('img[data-file]').forEach(img => observer.observe(img));
    return () => { alive = false; observer.disconnect(); };
  }, [html, file]);

  useEffect(() => {
    const root = body.current?.querySelector('article');
    const found: HTMLElement[] = [];
    if (root && query.trim()) {
      const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const nodes: Text[] = [];
      while (walker.nextNode()) nodes.push(walker.currentNode as Text);
      for (const node of nodes) {
        const fragment = document.createDocumentFragment();
        let pos = 0;
        for (const match of node.data.matchAll(pattern)) {
          const start = match.index!;
          const mark = document.createElement('mark');
          mark.textContent = match[0];
          found.push(mark);
          fragment.append(node.data.slice(pos, start), mark);
          pos = start + match[0].length;
          if (found.length === 1000) break;
        }
        if (pos) {
          fragment.append(node.data.slice(pos));
          node.replaceWith(fragment);
        }
        if (found.length === 1000) break;
      }
    }
    marks.current = found;
    setTotal(found.length);
    setIndex(0);
    found[0]?.scrollIntoView({ block: 'center' });
    return () => {
      for (const mark of found) mark.replaceWith(mark.textContent || '');
      root?.normalize();
    };
  }, [query, source, file]);

  function follow(e: MouseEvent) {
    if (!(e.target instanceof Element) || !file) return;
    const a = e.target.closest('a');
    const href = a?.getAttribute('href');
    if (!href) return;
    const link = resolveFile(href, file, projects);
    if (!link && /^(https?:|mailto:|\/kuips\/)/i.test(href)) return;
    e.preventDefault();
    if (link) openFile(link);
    else if (href.startsWith('#')) {
      const heading = Array.from(body.current!.querySelectorAll('h1,h2,h3,h4,h5,h6')).find(h =>
        '#' + encodeURI((h.textContent || '').toLowerCase().replace(/\s+/g, '-')) === href);
      heading?.scrollIntoView();
    } else setNotice('Ссылка недоступна');
  }

  async function download() {
    if (!file || busy) return;
    setBusy(true);
    setNotice('');
    try {
      const { ticket } = await api.download(file.project, file.file);
      const form = document.createElement('form');
      form.action = '/api/files/download';
      form.method = 'post';
      const input = document.createElement('input');
      input.name = 'ticket';
      input.value = ticket;
      form.append(input);
      form.hidden = true;
      document.body.append(form);
      form.submit();
      form.remove();
    } catch (e) { setNotice((e as Error).message); }
    finally { setBusy(false); }
  }

  function closeTools() {
    setTools(false);
    trigger.current?.focus({ preventScroll: true });
  }

  useEffect(() => {
    const panel = card.current;
    if (!tools || !panel) return;
    let timer: number;
    const reset = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(closeTools, 10_000);
    };
    reset();
    const events = ['pointerdown', 'keydown', 'scroll', 'focusin'];
    for (const event of events) panel.addEventListener(event, reset);
    return () => {
      window.clearTimeout(timer);
      for (const event of events) panel.removeEventListener(event, reset);
    };
  }, [tools]);

  function closeSearch() {
    setSearch(false);
    setQuery('');
    trigger.current?.focus({ preventScroll: true });
  }

  async function copy(link: boolean) {
    if (!file) return;
    closeTools();
    try {
      await navigator.clipboard.writeText(link ? location.origin + '/' + fileHash(file) : file.data || '');
      setNotice(link ? 'Ссылка скопирована' : 'Исходный текст скопирован');
    } catch { setNotice('Не удалось скопировать'); }
  }

  return <dialog ref={dialog} data-hash={location.hash} class="reader" aria-label="Просмотр файла" onCancel={e => {
    e.preventDefault();
    if (tools) closeTools();
    else if (search) closeSearch();
    else back();
  }}>
    <header>
      <button class="icon-btn" aria-label="Назад" onClick={back}><Icon name="back" /></button>
      <div class="reader__name"><strong>{name}</strong><small>{project}{folder && ' / ' + folder}</small></div>
      {file && <div class="reader__tools" onFocusOut={e => {
        if (tools && e.relatedTarget instanceof Node && !e.currentTarget.contains(e.relatedTarget)) setTools(false);
      }}>
        {tools && <div class="reader__dismiss" onPointerDown={e => {
          e.preventDefault();
          closeTools();
        }} onWheel={closeTools} />}
        <button ref={trigger} class="icon-btn reader__trigger" aria-label="Инструменты" aria-expanded={tools}
          aria-controls="reader-tools" onClick={() => { setTools(!tools); setNotice(''); }}>
          <Icon name={tools ? 'x' : 'more'} size={tools ? 16 : 20} />
        </button>
        <div ref={card} id="reader-tools" class="reader__card" role="group" aria-label="Инструменты документа" aria-hidden={!tools}>
          <strong>Инструменты</strong>
          {readable && <button onClick={() => {
            closeTools();
            setSearch(true);
            searchInput.current?.focus();
          }}><Icon name="search" />Найти в документе</button>}
          <button disabled={busy} onClick={() => { closeTools(); void download(); }}><Icon name="download" />Скачать оригинал</button>
          <button onClick={() => copy(true)}><Icon name="link" />Копировать ссылку</button>
          {readable && <button onClick={() => copy(false)}><Icon name="copy" />Копировать текст</button>}
          {markdown && <div class="reader__view">
            Вид документа
            <button class="reader__mode" role="switch" aria-checked={source} aria-label="Исходный текст"
              onClick={() => {
                remember({ source: !source, readerTop: 0 });
                setSource(!source);
              }}><span>MD</span><span>TXT</span></button>
          </div>}
        </div>
      </div>}
    </header>
    {search && <div class="reader__search">
      <input ref={searchInput} class="input" type="search" autoFocus aria-label="Поиск" placeholder="Найти в документе" value={query} onInput={e => setQuery(e.currentTarget.value)} />
      <small>{total ? index + 1 : 0}/{total}{total === 1000 && '+'}</small>
      {[-1, 1].map(d => <button class="icon-btn" disabled={!total} aria-label={d < 0 ? 'Предыдущее' : 'Следующее'} onClick={() => {
        const next = (index + d + total) % total;
        setIndex(next);
        marks.current[next]?.scrollIntoView({ block: 'center' });
      }}>{d < 0 ? '↑' : '↓'}</button>)}
      <button class="icon-btn" aria-label="Закрыть поиск" onClick={closeSearch}><Icon name="x" /></button>
    </div>}
    {notice && <button class="reader__notice" onClick={() => setNotice('')}>{notice}</button>}
    <div class="reader__stage">
    <div ref={body} class="reader__body" onScroll={e => {
      if (location.hash === dialog.current?.dataset.hash && Date.now() - lastScroll.current > 350) {
        lastScroll.current = Date.now();
        remember({ readerTop: e.currentTarget.scrollTop });
      }
    }}>
      {!file && <p role="status">{error || 'Открываем файл…'}</p>}
      {readable && (file?.size === 0 ? <p>Пустой файл</p> : html
        ? <article key="md" class="prose" onClick={follow} dangerouslySetInnerHTML={{ __html: html }} />
        : <article key="text" class="reader__text">{file?.data}</article>)}
      {file?.kind === 'image' && <img class="reader__image" src={file.data} alt={name} />}
      {(file?.kind === 'download' || file?.kind === 'large') && <section>
        <strong>{name}</strong>
        <p>{file.kind === 'large' ? 'Файл слишком большой для просмотра.' : 'Предпросмотр этого формата недоступен.'}</p>
        <button class="btn btn--primary" disabled={busy} onClick={download}><Icon name="download" />Скачать · {file.size.toLocaleString('ru-RU')} Б</button>
      </section>}
    </div>
    </div>
  </dialog>;
}
