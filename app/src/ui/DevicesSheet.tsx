import { useEffect, useState } from 'preact/hooks';
import { api } from '../api';
import { relTime } from '../format';
import { logout, useApp } from '../store';
import type { DeviceInfo, DevicesInfo } from '../types';
import { Icon, Sheet, type SheetNavigation } from './common';
import { PairSheet } from './PairSheet';
import './devices.css';

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const isDesktop = (name: string) => /^(Windows|Mac|Linux|ChromeOS)\b/.test(name);

function seen(d: DeviceInfo): string {
  if (d.online) return 'В сети';
  return d.lastSeenAt ? `Был в сети: ${relTime(d.lastSeenAt)}` : '';
}

/**
 * «Устройства»: кто подключён к компьютеру. Список виден на всех устройствах — потерянный телефон
 * можно отключить и с компьютера, и со второго телефона. Основной токен отключить отсюда нельзя.
 */
export function DevicesSheet({ onClose, onBack }: SheetNavigation) {
  const rev = useApp((s) => s.devicesRev);
  const [pair, setPair] = useState(false);
  const [data, setData] = useState<DevicesInfo | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');

  useEffect(() => {
    if (pair) return;
    api.devices().then((d) => (setData(d), setError('')), (err) => setError(message(err)));
  }, [rev, pair]);

  async function revoke(d: DeviceInfo) {
    if (d.current) {
      if (confirm('Выйти на этом устройстве? Его ключ удалится. Вернуться можно по новому QR-коду с компьютера.')) logout();
      return;
    }
    if (!confirm(`Отключить «${d.name}»? Оно сразу потеряет доступ, даже если приложение там открыто. Вернуть можно только по новому QR-коду.`)) return;
    setBusy(d.id);
    setError('');
    try {
      await api.revokeDevice(d.id);
    } catch (err) {
      setError(message(err));
    }
    setBusy('');
    setData(await api.devices().catch(() => data));
  }

  if (pair) return <PairSheet onClose={onClose} onBack={() => setPair(false)} />;

  return (
    <Sheet title="Устройства" onClose={onClose} onBack={onBack}>
      <div class="devices">
        <button type="button" class="btn btn--primary btn--block" onClick={() => setPair(true)}>
          <Icon name="qr" /> Подключить устройство
        </button>
        {!data && !error && <div class="skeleton" />}
        {error && (
          <p class="form-error" role="alert">
            {error}
          </p>
        )}
        {data && (
          <ul class="device-list">
            <li class="device">
              <span class="device__icon" aria-hidden="true">
                <Icon name="shield" />
              </span>
              <div class="device__body">
                <span class="device__name">
                  Основной токен {data.owner.current && <span class="tag">это устройство</span>}
                </span>
                <span class="device__meta">
                  Компьютер и устройства, подключённые старым QR-кодом или вставленным токеном. Отсюда не отключается: это ключ из
                  server/config.json.
                </span>
              </div>
            </li>
            {data.devices.map((d) => (
              <li class="device" key={d.id}>
                <span class="device__icon" aria-hidden="true">
                  <Icon name={isDesktop(d.name) ? 'monitor' : 'phone'} />
                </span>
                <div class="device__body">
                  <span class="device__name">
                    {d.name} {d.current && <span class="tag">это устройство</span>}
                  </span>
                  <span class="device__meta">
                    {[seen(d), `добавлено ${relTime(d.createdAt)}`].filter(Boolean).join(' · ')}
                  </span>
                </div>
                <button type="button" class="btn btn--small device__action" disabled={!!busy} onClick={() => revoke(d)}>
                  {busy === d.id ? 'Отключаем…' : d.current ? 'Выйти' : 'Отключить'}
                </button>
              </li>
            ))}
          </ul>
        )}
        {data && (
          <p class="sheet__note">
            Отключённое устройство сразу теряет доступ, даже с открытым приложением. Телефон, подключённый раньше по старому
            QR-коду, работает на основном токене: чтобы отключать его отдельно, отсканируйте им новый QR-код.
          </p>
        )}
      </div>
    </Sheet>
  );
}
