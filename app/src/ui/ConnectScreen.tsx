import { useState } from 'preact/hooks';
import { api, ApiError, token } from '../api';
import { dismissPairing, pairDevice, type State } from '../store';
import { t } from '../i18n';
import { Icon } from './common';

export function ConnectScreen({ rejected, pairing }: { rejected: boolean; pairing?: State['pairing'] }) {
  const [value, setValue] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [tokenError, setTokenError] = useState(rejected ? t('connect.reconnect') : '');
  const [netError, setNetError] = useState('');

  async function paste() {
    try {
      setValue((await navigator.clipboard.readText()).trim());
      setTokenError('');
    } catch {
      setTokenError(t('connect.clipboardFailed'));
    }
  }

  async function connect(e: Event) {
    e.preventDefault();
    const tok = value.trim();
    setNetError('');
    if (!tok) return setTokenError(t('connect.enterToken'));
    setTokenError('');
    setBusy(true);
    try {
      await api.check(tok);
      token.set(tok);
      location.hash = '#/';
      location.reload();
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403))
        setTokenError(t('connect.tokenRejected'));
      else setNetError(t('connect.netFailed'));
      setBusy(false);
    }
  }

  const hero = (
    <div class="connect__hero">
      <div class="connect__logo" aria-hidden="true">
        <span>›_</span>
      </div>
      <h1 class="connect__title">{t('connect.heroTop')}<br />{t('connect.heroBottom')}</h1>
      <p class="connect__lead">{t('connect.lead')}</p>
    </div>
  );

  // Открыли ссылку из QR-кода: обмен кода на ключ занимает доли секунды.
  if (pairing === 'busy') {
    return (
      <main class="screen connect">
        {hero}
        <div class="connect__card" role="status">
          <p class="connect__status">{t('connect.pairing')}</p>
        </div>
      </main>
    );
  }

  // Ссылку открыли в браузере, который уже вошёл по основному токену. Старому телефону стоит перейти
  // на свой ключ, а компьютеру, где показан QR, — нет: решает человек.
  if (pairing && 'replace' in pairing) {
    const code = pairing.replace;
    return (
      <main class="screen connect">
        {hero}
        <div class="connect__card">
          <div class="connect__pair">
            <p class="connect__question">{t('connect.alreadyMain')}</p>
            <p class="sheet__note">
              {t('connect.replaceNote')}
            </p>
            <button type="button" class="btn btn--primary btn--block" onClick={() => void pairDevice(code, true)}>
              {t('connect.replace')}
            </button>
            <button type="button" class="btn btn--block" onClick={dismissPairing}>
              {t('connect.keepMain')}
            </button>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main class="screen connect">
      {hero}
      <form class="connect__card" onSubmit={connect} noValidate>
        {pairing && 'error' in pairing ? (
          <div class="connect__pair">
            <p class="form-error" role="alert">{pairing.error}</p>
            {/* У этого браузера уже есть рабочий ключ — можно просто продолжить с ним. */}
            {token.get() && !rejected && (
              <button type="button" class="btn btn--block" onClick={dismissPairing}>
                {t('connect.continuePrev')}
              </button>
            )}
          </div>
        ) : (
          <p class="sheet__note">
            {t('connect.howTo')}
          </p>
        )}
        <label class="field">
          <span class="field__label">{t('connect.serverAddress')}</span>
          <input class="input input--mono" value={location.origin} readOnly />
        </label>

        <div class="field">
          <label class="field__label" for="token">
            {t('connect.token')}
          </label>
          <div class="field__row">
            <input
              id="token"
              class="input input--mono"
              type={(show ? 'text' : 'password') as 'text'}
              autoComplete="off"
              autoCapitalize="off"
              spellcheck={false}
              placeholder={t('connect.tokenPlaceholder')}
              value={value}
              disabled={busy}
              aria-invalid={!!tokenError}
              onInput={(e) => setValue((e.target as HTMLInputElement).value)}
            />
            <button type="button" class="icon-btn" aria-label={show ? t('connect.hideToken') : t('connect.showToken')} onClick={() => setShow(!show)}>
              <Icon name={show ? 'eyeOff' : 'eye'} />
            </button>
          </div>
          <button type="button" class="btn btn--small" onClick={paste} disabled={busy}>
            {t('connect.paste')}
          </button>
          {tokenError && (
            <p class="form-error" role="alert">
              {tokenError}
            </p>
          )}
        </div>

        <div class="connect__submit">
          {netError && (
            <p class="form-error" role="alert" style={{ marginBottom: 'var(--space-3)' }}>
              {netError}
            </p>
          )}
          <button class="btn btn--primary btn--block" type="submit" disabled={busy}>
            {busy ? t('connect.connecting') : t('connect.connect')}
          </button>
        </div>
      </form>
    </main>
  );
}
