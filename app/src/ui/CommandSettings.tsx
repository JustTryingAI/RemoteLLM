import { useState } from 'preact/hooks';
import { actions, useApp } from '../store';
import type { Chat } from '../types';
import { Sheet } from './common';
import { Switch } from './Switch';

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
      setError('Не удалось сохранить настройки проекта.');
    }
  }
  return (
    <Sheet title="Подтверждение команд" onClose={onClose}>
      <p class="sheet__note">Для всех чатов проекта. На выдачу постоянных разрешений эти настройки не влияют.</p>
      <div class="choice-list">
        <Switch label="Дважды подтверждать команды" checked={prefs.double} disabled={busy}
          hint={prefs.double ? 'После «Разрешить» откроется подтверждение.' : 'Одно нажатие сразу разрешит команду.'}
          onChange={double => setPrefs({ ...prefs, double })} />
        <Switch label="Требовать прокрутку до конца" checked={prefs.scroll} disabled={busy}
          hint={prefs.scroll ? 'Просмотрите длинную команду до конца.' : 'Можно подтвердить без прокрутки.'}
          onChange={scroll => setPrefs({ ...prefs, scroll })} />
      </div>
      {error && <p class="form-error" role="alert">{error}</p>}
      <div class="sheet__actions">
        <button type="button" class="btn" onClick={onClose}>Отмена</button>
        <button type="button" class="btn btn--primary" disabled={busy || !online} onClick={save}>Применить</button>
      </div>
    </Sheet>
  );
}
