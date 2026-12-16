import { useState } from 'preact/hooks';
import { activateSounds, EVENTS, playSound, readSounds, saveSounds, SOUNDS, stopSound, type SoundSettings } from '../sounds';
import { Icon, Sheet, type SheetNavigation } from './common';
import { PickerField, PickerSheet } from './Picker';
import { Switch } from './Switch';

type SoundEvent = keyof typeof EVENTS;
type SoundId = keyof typeof SOUNDS;
const SOUND_OPTIONS = (Object.keys(SOUNDS) as SoundId[]).map((value) => ({ value, label: SOUNDS[value] }));

export function SoundSheet({ onClose, onBack }: SheetNavigation) {
  const [prefs, setPrefs] = useState(readSounds);
  const [error, setError] = useState('');
  const [picking, setPicking] = useState<SoundEvent | null>(null);
  const [returned, setReturned] = useState<SoundEvent | null>(null);
  function update(next: SoundSettings) {
    try {
      saveSounds(next);
      setPrefs(next);
      setError('');
      stopSound();
    } catch { setError('Не удалось сохранить выбор в этом браузере.'); }
  }

  async function activate(event?: SoundEvent) {
    try {
      await activateSounds();
      if (event && !playSound(prefs[event])) throw new Error();
      setError('');
    } catch {
      setError('Браузер не разрешил воспроизведение. Проверьте настройки звука сайта.');
    }
  }

  if (picking) {
    const row = prefs[picking];
    return (
      <PickerSheet title={EVENTS[picking]} value={row.sound} options={SOUND_OPTIONS} searchLabel="Найти звук"
        onPick={(sound) => update({ ...prefs, [picking]: { ...row, sound } })}
        onBack={() => { setReturned(picking); setPicking(null); }} onClose={onClose} />
    );
  }

  return (
    <Sheet title="Звуковые оповещения" onClose={onClose} onBack={onBack}>
      <Switch label="Звуковые оповещения" hint="Для всех чатов в этом браузере"
        checked={prefs.enabled} onChange={enabled => {
          update({ ...prefs, enabled });
          if (enabled) void activate();
        }} />
      <div class="choice-list">
        {(Object.keys(EVENTS) as SoundEvent[]).map(id => {
          const row = prefs[id];
          const silent = !prefs.enabled || row.sound === 'off';
          return (
            <div class="sound-row" key={id}>
              <div class="sound-row__choice">
                <span class="choice__title">{EVENTS[id]}</span>
                <PickerField label={EVENTS[id]} value={SOUNDS[row.sound]} disabled={!prefs.enabled}
                  returned={returned === id} onOpen={() => setPicking(id)} />
              </div>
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
