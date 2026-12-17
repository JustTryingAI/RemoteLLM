import { useState } from 'preact/hooks';
import { actions, useApp } from '../store';
import type { Chat } from '../types';
import { Sheet } from './common';
import { Switch } from './Switch';
import { t } from '../i18n';

export function CommandSettings({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const [prefs, setPrefs] = useState(chat.confirmations ?? { double: true, scroll: true });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const online = useApp(s => s.conn === 'online');
  async function save() {
    setBusy(true);
    try {
      await actions.setConfirmations(chat.id, prefs);
      onClose();
    } catch {
      setBusy(false);
      setError(t('commandSettings.saveFailed'));
    }
  }
  return (
    <Sheet title={t('commandSettings.title')} onClose={onClose}>
      <p class="sheet__note">{t('commandSettings.note')}</p>
      <div class="choice-list">
        <Switch label={t('commandSettings.double')} checked={prefs.double} disabled={busy}
          hint={prefs.double ? t('commandSettings.doubleOn') : t('commandSettings.doubleOff')}
          onChange={double => setPrefs({ ...prefs, double })} />
        <Switch label={t('commandSettings.scroll')} checked={prefs.scroll} disabled={busy}
          hint={prefs.scroll ? t('commandSettings.scrollOn') : t('commandSettings.scrollOff')}
          onChange={scroll => setPrefs({ ...prefs, scroll })} />
      </div>
      {error && <p class="form-error" role="alert">{error}</p>}
      <div class="sheet__actions">
        <button type="button" class="btn" onClick={onClose}>{t('common.cancel')}</button>
        <button type="button" class="btn btn--primary" disabled={busy || !online} onClick={save}>{t('commandSettings.apply')}</button>
      </div>
    </Sheet>
  );
}
