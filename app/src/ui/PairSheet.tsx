import { useEffect, useMemo, useState } from 'preact/hooks';
import { api, token } from '../api';
import { qrSvg } from '../qr';
import type { ConnectInfo } from '../types';
import { Sheet, type SheetNavigation } from './common';

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]', '::1'];

/** Ссылка, открыв которую телефон сохранит токен и войдёт. Токен — после #, на сервер он не уходит. */
export const connectLink = (origin: string, tok: string) => `${origin}/#/connect/${tok}`;

/**
 * «Подключить телефон»: QR-код с адресом Tailscale и токеном.
 * Код скрыт, пока не нажмёшь «Показать», — в нём ключ от компьютера.
 */
export function PairSheet({ onClose, onBack }: SheetNavigation) {
  const [info, setInfo] = useState<ConnectInfo | null>(null);
  const [error, setError] = useState('');
  const [shown, setShown] = useState(false);

  function load() {
    setError('');
    api.connectInfo().then(setInfo, (err) => setError(err instanceof Error ? err.message : String(err)));
  }
  useEffect(load, []);

  const here = LOCAL_HOSTS.includes(location.hostname) ? undefined : location.origin;
  const url = info?.tailscale.serveUrl ?? here;
  const svg = useMemo(() => (url && shown ? qrSvg(connectLink(url, token.get())) : ''), [url, shown]);

  let problem = '';
  if (info && !url) {
    const ts = info.tailscale;
    problem =
      ts.state === 'missing'
        ? 'На компьютере не установлен Tailscale. Поставьте его и войдите в аккаунт — тот же, что на телефоне.'
        : ts.state === 'stopped'
          ? 'Tailscale на компьютере выключен. Включите его через значок в трее у часов.'
          : `Tailscale работает${ts.dnsName ? ` (${ts.dnsName})` : ''}, но адрес для телефона ещё не открыт. Выполните на компьютере в PowerShell: tailscale serve --bg 8787`;
  }

  return (
    <Sheet title="Подключить телефон" onClose={onClose} onBack={onBack}>
      {!info && !error && <div class="skeleton" />}
      {error && (
        <p class="form-error" role="alert">
          Не удалось узнать адрес: {error}
        </p>
      )}
      {problem && (
        <div class="rows">
          <p class="sheet__note">{problem}</p>
          <button type="button" class="btn" onClick={load}>
            Проверить ещё раз
          </button>
        </div>
      )}
      {url && (
        <div class="pair">
          <ol class="pair__steps">
            <li>На телефоне включите Tailscale.</li>
            <li>Наведите камеру телефона на код и откройте ссылку.</li>
            <li>В браузере телефона выберите «Добавить на главный экран».</li>
          </ol>
          {shown ? (
            <div class="pair__qr" dangerouslySetInnerHTML={{ __html: svg }} />
          ) : (
            <button type="button" class="btn btn--primary btn--block" onClick={() => setShown(true)}>
              Показать QR-код
            </button>
          )}
          <p class="pair__url">{url}</p>
          <p class="sheet__note">
            В коде — ключ доступа к компьютеру. Не показывайте его посторонним и не фотографируйте. Если код увидел кто-то
            чужой: удалите строку token в server/config.json и перезапустите сервер — появится новый ключ.
          </p>
        </div>
      )}
    </Sheet>
  );
}
