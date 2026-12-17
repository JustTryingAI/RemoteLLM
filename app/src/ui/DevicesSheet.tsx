import { useEffect, useState } from 'preact/hooks';
import { api } from '../api';
import { relTime } from '../format';
import { t } from '../i18n';
import { logout, useApp } from '../store';
import type { DeviceInfo, DevicesInfo } from '../types';
import { Icon, Sheet, type SheetNavigation } from './common';
import { PairSheet } from './PairSheet';
import './devices.css';

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const isDesktop = (name: string) => /^(Windows|Mac|Linux|ChromeOS)\b/.test(name);

function seen(d: DeviceInfo): string {
  if (d.online) return t('devices.online');
  return d.lastSeenAt ? t('devices.lastSeen', { time: relTime(d.lastSeenAt) }) : '';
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
      if (confirm(t('devices.logoutConfirm'))) logout();
      return;
    }
    if (!confirm(t('devices.revokeConfirm', { name: d.name }))) return;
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
    <Sheet title={t('list.devices')} onClose={onClose} onBack={onBack}>
      <div class="devices">
        <button type="button" class="btn btn--primary btn--block" onClick={() => setPair(true)}>
          <Icon name="qr" /> {t('devices.connect')}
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
                  {t('devices.mainToken')} {data.owner.current && <span class="tag">{t('devices.thisDevice')}</span>}
                </span>
                <span class="device__meta">
                  {t('devices.mainTokenNote')}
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
                    {d.name} {d.current && <span class="tag">{t('devices.thisDevice')}</span>}
                  </span>
                  <span class="device__meta">
                    {[seen(d), t('devices.added', { time: relTime(d.createdAt) })].filter(Boolean).join(' · ')}
                  </span>
                </div>
                <button type="button" class="btn btn--small device__action" disabled={!!busy} onClick={() => revoke(d)}>
                  {busy === d.id ? t('devices.disconnecting') : d.current ? t('devices.logout') : t('devices.disconnect')}
                </button>
              </li>
            ))}
          </ul>
        )}
        {data && (
          <p class="sheet__note">
            {t('devices.note')}
          </p>
        )}
      </div>
    </Sheet>
  );
}
