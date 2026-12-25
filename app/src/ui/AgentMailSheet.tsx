import { useState } from 'preact/hooks';
import { t } from '../i18n';
import { actions, useApp } from '../store';
import { Sheet, type SheetNavigation } from './common';
import { Switch } from './Switch';

/** Переписка агентов: один переключатель на все устройства, проекты и чаты. */
export function AgentMailSheet({ onClose, onBack }: SheetNavigation) {
  const enabled = useApp((s) => !!s.agentMail);
  const online = useApp((s) => s.conn === 'online');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function toggle(agentMail: boolean) {
    setBusy(true);
    setError('');
    try {
      await actions.setToolPreviews({ agentMail });
    } catch {
      setError(t('list.saveSettingFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet title={t('mail.title')} onClose={onClose} onBack={onBack}>
      <Switch label={t('mail.title')} hint={t('mail.forAll')} checked={enabled} disabled={busy || !online}
        onChange={(on) => void toggle(on)} />
      {error && <p class="form-error" role="alert">{error}</p>}
      <p class="sheet__note">{t('mail.note')}</p>
    </Sheet>
  );
}
