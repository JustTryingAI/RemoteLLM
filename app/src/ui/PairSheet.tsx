import { useEffect, useMemo, useState } from 'preact/hooks';
import { api } from '../api';
import { qrSvg } from '../qr';
import { useApp } from '../store';
import type { ConnectInfo } from '../types';
import { Icon, Sheet, type SheetNavigation } from './common';

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]', '::1'];

/** Ссылка из QR-кода: одноразовый код после #, на сервер он уходит только телом запроса при обмене. */
export const pairLink = (origin: string, code: string) => `${origin}/#/pair/${code}`;

type Invite = { id: string; code: string; deadline: number };
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * «Подключить телефон»: QR-код с адресом Tailscale и одноразовым кодом на 60 секунд.
 * Телефон меняет код на собственный ключ, его потом можно отключить в «Устройствах».
 */
export function PairSheet({ onClose, onBack }: SheetNavigation) {
  const [info, setInfo] = useState<ConnectInfo | null>(null);
  const [error, setError] = useState('');
  const [invite, setInvite] = useState<Invite | null>(null);
  const [inviteError, setInviteError] = useState('');
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  const paired = useApp((s) => s.paired);
  const joined = invite && paired?.invite === invite.id ? paired.name : '';

  function load() {
    setError('');
    api.connectInfo().then(setInfo, (err) => setError(message(err)));
  }
  useEffect(load, []);

  async function show() {
    setInviteError('');
    setBusy(true);
    try {
      const r = await api.createInvite();
      setInvite({ id: r.id, code: r.code, deadline: Date.now() + r.expiresIn * 1000 });
      setNow(Date.now());
    } catch (err) {
      setInviteError(`Не удалось получить код: ${message(err)}`);
    }
    setBusy(false);
  }

  // Отсчёт до конца действия кода. Закрыли окно или показали новый код — старый гасим на сервере.
  useEffect(() => {
    if (!invite) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      clearInterval(timer);
      void api.cancelInvite(invite.id).catch(() => {});
    };
  }, [invite]);

  const here = LOCAL_HOSTS.includes(location.hostname) ? undefined : location.origin;
  const url = info?.tailscale.serveUrl ?? here;
  const svg = useMemo(() => (url && invite ? qrSvg(pairLink(url, invite.code)) : ''), [url, invite]);
  const left = invite ? Math.max(0, Math.ceil((invite.deadline - now) / 1000)) : 0;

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
      {url && joined && (
        <div class="pair pair--done" role="status">
          <span class="pair__done-mark" aria-hidden="true">
            <Icon name="check" size={28} />
          </span>
          <p class="pair__done-title">Подключено: {joined}</p>
          <p class="sheet__note">Устройство появилось в списке. Там же его можно отключить, если телефон потеряется.</p>
          <button type="button" class="btn btn--primary btn--block" onClick={onBack ?? onClose}>
            Готово
          </button>
          <button type="button" class="btn btn--block" onClick={show} disabled={busy}>
            Подключить ещё одно
          </button>
        </div>
      )}
      {url && !joined && (
        <div class="pair">
          <ol class="pair__steps">
            <li>На телефоне включите Tailscale.</li>
            <li>Наведите камеру телефона на код и откройте ссылку.</li>
            <li>В браузере телефона выберите «Добавить на главный экран».</li>
          </ol>
          {invite && left > 0 ? (
            <>
              <div class="pair__qr" dangerouslySetInnerHTML={{ __html: svg }} />
              <p class="pair__timer" aria-live="off">
                Код действует ещё {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}
              </p>
            </>
          ) : (
            <>
              {invite && <p class="pair__timer">Код истёк. Покажите новый, когда телефон будет под рукой.</p>}
              <button type="button" class="btn btn--primary btn--block" onClick={show} disabled={busy}>
                {invite ? 'Показать новый код' : 'Показать QR-код'}
              </button>
            </>
          )}
          {inviteError && (
            <p class="form-error" role="alert">
              {inviteError}
            </p>
          )}
          <p class="pair__url">{url}</p>
          <p class="sheet__note">
            Код одноразовый и действует минуту: кто первым откроет ссылку, тот и подключится. Не показывайте его посторонним. Если
            код увидел кто-то чужой, просто закройте это окно — код сразу перестанет действовать.
          </p>
        </div>
      )}
    </Sheet>
  );
}
