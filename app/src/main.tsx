import { render } from 'preact';
import { token } from './api';
import { App } from './ui/App';
import { boot, pairDevice } from './store';
import './theme';
import './styles.css';
import './ui/workspace.css';
import { fileHash } from './files';

// Older links from agents use /Project/folder/file.ext.
if (!location.hash && /^\/[^/]+\/.+/.test(location.pathname)) {
  try {
    const [, project, ...path] = location.pathname.split('/').map(decodeURIComponent);
    history.replaceState(null, '', '/' + fileHash({ project, file: path.join('/') }));
  } catch { /* malformed address */ }
}

// Вход по QR-коду: ссылка вида /#/pair/<одноразовый код>. Код сразу убираем из адреса и меняем
// на собственный ключ этого браузера. Старые ссылки /#/connect/<токен> несут сам основной токен.
const pair = /^#\/pair\/([\w-]{32,200})$/.exec(location.hash);
const link = /^#\/connect\/([\w-]{32,200})$/.exec(location.hash);
if (pair || link) history.replaceState(null, '', `${location.pathname}${location.search}#/`);
if (link) token.set(link[1]);

// ?demo в режиме разработки — примерные данные без сервера (в сборку не попадает).
if (import.meta.env.DEV && new URLSearchParams(location.search).has('demo')) void import('./demo').then((m) => m.startDemo());
else if (pair) void pairDevice(pair[1]);
else boot();
// Ссылку из QR открыли во вкладке, где приложение уже запущено: сменился только #.
// Перезагружаемся, чтобы код обработался так же, как при обычном открытии.
window.addEventListener('hashchange', () => {
  if (/^#\/(?:pair|connect)\//.test(location.hash)) location.reload();
});
render(<App />, document.getElementById('app')!);

// Клавиатура. По идее страницу сжимает сам браузер (interactive-widget=resizes-content в index.html),
// но на деле и Chrome на Android, и Safari на iPhone кладут клавиатуру поверх.
// Поэтому подгоняем высоту приложения под видимую часть экрана сами.
const vv = window.visualViewport;
if (vv) {
  const fit = () => {
    if (vv.scale > 1.01) return; // пользователь увеличил страницу пальцами — не мешаем
    const root = document.documentElement;
    root.style.setProperty('--app-h', `${Math.round(vv.height)}px`);
    // Клавиатура открыта — отступ под полоску жестов не нужен.
    root.classList.toggle('kb-open', window.innerHeight - vv.height > 120 || screen.height - vv.height > 320);
    if (window.scrollY) window.scrollTo(0, 0); // браузер мог сдвинуть всю страницу вверх
  };
  vv.addEventListener('resize', fit);
  vv.addEventListener('scroll', fit);
  fit();
}

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => void navigator.serviceWorker.register('/sw.js'));
}
