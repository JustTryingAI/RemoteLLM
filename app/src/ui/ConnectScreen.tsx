import { useState } from 'preact/hooks';
import { api, ApiError, token } from '../api';
import { dismissPairing, type State } from '../store';
import { Icon } from './common';

export function ConnectScreen({ rejected, pairing }: { rejected: boolean; pairing?: State['pairing'] }) {
  const [value, setValue] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [tokenError, setTokenError] = useState(rejected ? 'Нужно подключиться заново' : '');
  const [netError, setNetError] = useState('');

  async function paste() {
    try {
      setValue((await navigator.clipboard.readText()).trim());
      setTokenError('');
    } catch {
      setTokenError('Не удалось прочитать буфер. Нажмите и удерживайте поле, чтобы вставить токен');
    }
  }

  async function connect(e: Event) {
    e.preventDefault();
    const t = value.trim();
    setNetError('');
    if (!t) return setTokenError('Введите токен доступа');
    setTokenError('');
    setBusy(true);
    try {
      await api.check(t);
      token.set(t);
      location.hash = '#/';
      location.reload();
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403))
        setTokenError('Токен не подошёл. Скопируйте новый токен на компьютере');
      else setNetError('Не удалось связаться с компьютером. Проверьте адрес и подключение');
      setBusy(false);
    }
  }

  const hero = (
    <div class="connect__hero">
      <div class="connect__logo" aria-hidden="true">
        <span>›_</span>
      </div>
      <h1 class="connect__title">Ваш компьютер.<br />У вас в руке.</h1>
      <p class="connect__lead">Продолжайте работу ИИ-агента на компьютере — с телефона.</p>
    </div>
  );

  // Открыли ссылку из QR-кода: обмен кода на ключ занимает доли секунды.
  if (pairing === 'busy') {
    return (
      <main class="screen connect">
        {hero}
        <div class="connect__card" role="status">
          <p class="connect__status">Подключаем это устройство…</p>
        </div>
      </main>
    );
  }

  return (
    <main class="screen connect">
      {hero}
      <form class="connect__card" onSubmit={connect} noValidate>
        {pairing ? (
          <div class="connect__pair">
            <p class="form-error" role="alert">{pairing.error}</p>
            {/* У этого браузера уже есть рабочий ключ — можно просто продолжить с ним. */}
            {token.get() && !rejected && (
              <button type="button" class="btn btn--block" onClick={dismissPairing}>
                Продолжить с прежним подключением
              </button>
            )}
          </div>
        ) : (
          <p class="sheet__note">
            Проще всего по QR-коду: на компьютере откройте «Ещё → Устройства → Подключить телефон» и наведите камеру телефона
            на код. Или вставьте токен вручную.
          </p>
        )}
        <label class="field">
          <span class="field__label">Адрес сервера</span>
          <input class="input input--mono" value={location.origin} readOnly />
        </label>

        <div class="field">
          <label class="field__label" for="token">
            Токен доступа
          </label>
          <div class="field__row">
            <input
              id="token"
              class="input input--mono"
              type={(show ? 'text' : 'password') as 'text'}
              autoComplete="off"
              autoCapitalize="off"
              spellcheck={false}
              placeholder="из server/config.json"
              value={value}
              disabled={busy}
              aria-invalid={!!tokenError}
              onInput={(e) => setValue((e.target as HTMLInputElement).value)}
            />
            <button type="button" class="icon-btn" aria-label={show ? 'Скрыть токен' : 'Показать токен'} onClick={() => setShow(!show)}>
              <Icon name={show ? 'eyeOff' : 'eye'} />
            </button>
          </div>
          <button type="button" class="btn btn--small" onClick={paste} disabled={busy}>
            Вставить из буфера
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
            {busy ? 'Подключаемся…' : 'Подключиться'}
          </button>
        </div>
      </form>
    </main>
  );
}
