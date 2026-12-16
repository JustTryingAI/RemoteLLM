import { useState } from 'preact/hooks';
import { activateSounds, EVENTS, playSound, readSounds, saveSounds, SOUNDS, stopSound, type SoundSettings } from '../sounds';
import { Icon, Sheet, type SheetNavigation } from './common';
import { Switch } from './Switch';

export function SoundSheet({ onClose, onBack }: SheetNavigation) {
  const [prefs, setPrefs] = useState(readSounds);
  const [error, setError] = useState('');
  function update(next: SoundSettings) {
    try {
      saveSounds(next);
      setPrefs(next);
      setError('');
      stopSound();
    } catch { setError('Не удалось сохранить выбор в этом браузере.'); }
  }

  async function activate(event?: keyof typeof EVENTS) {
    try {
      await activateSounds();
      if (event && !playSound(prefs[event])) throw new Error();
      setError('');
    } catch {
      setError('Браузер не разрешил воспроизведение. Проверьте настройки звука сайта.');
    }
  }

  return (
    <Sheet title="Звуковые оповещения" onClose={onClose} onBack={onBack}>
      <Switch label="Звуковые оповещения" hint="Для всех чатов в этом браузере"
        checked={prefs.enabled} onChange={enabled => {
          update({ ...prefs, enabled });
          if (enabled) void activate();
        }} />
      <div class="choice-list">
        {(Object.keys(EVENTS) as (keyof typeof EVENTS)[]).map(id => {
          const row = prefs[id];
          const silent = !prefs.enabled || row.sound === 'off';
          return (
            <div class="sound-row" key={id}>
              <label class="sound-row__choice">
                <span class="choice__title">{EVENTS[id]}</span>
                <span class="sound-row__select">
                  <select class="input" disabled={!prefs.enabled} value={row.sound}
                    onChange={e => update({ ...prefs, [id]: { ...row, sound: e.currentTarget.value } })}>
                    {Object.entries(SOUNDS).map(([v, title]) => <option key={v} value={v}>{title}</option>)}
                  </select>
                  <Icon name="down" size={18} />
                </span>
              </label>
              <div class="field__row">
                <input type="range" min={0} max={100} value={row.volume} disabled={silent}
                  aria-label={'Громкость · ' + EVENTS[id]}
                  onInput={e => update({ ...prefs, [id]: { ...row, volume: e.currentTarget.valueAsNumber } })} />
                <span class="sound-row__value">{row.volume}%</span>
                <button type="button" class="icon-btn" aria-label={'Прослушать · ' + EVENTS[id]}
                  disabled={silent || row.volume === 0} onClick={() => void activate(id)}>
                  <Icon name="speaker" />
                </button>
              </div>
            </div>
          );
        })}
      </div>
      {error && <p class="form-error" role="alert">{error}</p>}
      <p class="sheet__note">Изменения сохраняются сразу. Звук работает на открытой странице после первого касания. В фоне браузер может приостановить воспроизведение.</p>
    </Sheet>
  );
}
