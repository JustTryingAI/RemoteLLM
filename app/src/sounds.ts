import { isFanfare, playFanfare, type Fanfare } from './fanfares';
import { playHero } from './hero';
import { t } from './i18n';
import type { StoredEntry } from './types';

export const EVENTS = {
  approval: t('sounds.approval'),
  error: t('common.error'),
  complete: t('sounds.complete'),
};
export const SOUNDS = {
  glass: t('sounds.glass'), chime: t('sounds.chime'), bell: t('sounds.bell'), pop: t('sounds.pop'),
  alert: t('sounds.alert'), triple: t('sounds.triple'),
  fanfare: t('sounds.fanfare'),
  parade: t('sounds.parade'),
  velvet: t('sounds.velvet'),
  crystal: t('sounds.crystal'),
  marimba: t('sounds.marimba'),
  radiance: t('sounds.radiance'),
  hero: t('sounds.hero'), off: t('sounds.off'),
};
type Event = keyof typeof EVENTS;
type Sound = keyof typeof SOUNDS;
type Setting = { sound: Sound; volume: number };
export type SoundSettings = { enabled: boolean } & Record<Event, Setting>;

const KEY = 'remotellm.sounds.v1';
export function readSounds(): SoundSettings {
  const prefs: SoundSettings = {
    enabled: false,
    approval: { sound: 'glass', volume: 80 },
    error: { sound: 'alert', volume: 80 },
    complete: { sound: 'chime', volume: 60 },
  };
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    prefs.enabled = saved?.enabled === true;
    for (const id of Object.keys(EVENTS) as Event[]) {
      const row = saved?.[id];
      if (typeof row?.sound === 'string' && Object.hasOwn(SOUNDS, row.sound)) prefs[id].sound = row.sound;
      if (Number.isFinite(row?.volume)) prefs[id].volume = Math.max(0, Math.min(100, Math.round(row.volume)));
    }
  } catch { /* Нет сохранённых настроек. */ }
  return prefs;
}

export function saveSounds(settings: SoundSettings) {
  localStorage.setItem(KEY, JSON.stringify(settings));
}

// Частота, задержка и длительность. Звуки синтезируются на устройстве.
const notes: Record<Exclude<Sound, 'off' | 'hero' | Fanfare>, number[][]> = {
  glass: [[1046, 0, .35], [1568, .045, .48]],
  chime: [[660, 0, .23], [988, .14, .42]],
  bell: [[784, 0, .8]],
  pop: [[490, 0, .09]],
  alert: [[610, 0, .15], [440, .19, .28]],
  triple: [[880, 0, .11], [880, .16, .11], [880, .32, .16]],
  // Короткое «та» на доминанте и протяжное до-мажорное «дааа».
  fanfare: [[392, 0, .15], [523.25, .19, .93], [659.25, .19, .93], [783.99, .19, .93]],
};
let audio: AudioContext | undefined;
let output: GainNode | undefined;

export function stopSound() {
  output?.disconnect();
  output = undefined;
}

/** На телефоне запуск звука возможен после взаимодействия со страницей. */
export async function activateSounds() {
  if (!audio || audio.state === 'closed') audio = new AudioContext();
  if (audio.state !== 'running') await audio.resume();
}

export function playSound({ sound, volume }: Setting) {
  if (!audio || audio.state !== 'running' || sound === 'off' || !volume) return false;
  stopSound();
  output = audio.createGain();
  output.gain.value = .2 * volume / 100;
  output.connect(audio.destination);
  const now = audio.currentTime;
  if (sound === 'hero') {
    playHero(audio, output, now);
    return true;
  }
  if (isFanfare(sound)) {
    playFanfare(audio, output, sound);
    return true;
  }
  for (const [frequency, delay, duration] of notes[sound]) {
    const wave = audio.createOscillator();
    const level = audio.createGain();
    const start = now + delay;
    wave.frequency.value = frequency;
    level.gain.setValueAtTime(0, start);
    if (sound === 'fanfare') {
      wave.type = 'triangle';
      const peak = delay === 0 ? .9 : .42;
      level.gain.linearRampToValueAtTime(peak, start + .012);
      level.gain.linearRampToValueAtTime(peak * .74, start + duration * .58);
    } else {
      level.gain.linearRampToValueAtTime(1, start + .008);
    }
    level.gain.exponentialRampToValueAtTime(.0001, start + duration);
    wave.connect(level).connect(output);
    wave.start(start);
    wave.stop(start + duration);
  }
  return true;
}

const last = new Map<string, number>();
export function notifySound(id: string, entry: StoredEntry) {
  if (entry.seq <= (last.get(id) ?? 0)) return;
  last.set(id, entry.seq);
  let event: Event;
  if (entry.kind === 'permission') event = 'approval';
  else if (entry.kind === 'error') event = 'error';
  else if (entry.kind === 'result' && !entry.stopped) event = entry.ok ? 'complete' : 'error';
  else return;
  const settings = readSounds();
  if (settings.enabled) playSound(settings[event]);
}

export function unlockOnInteraction() {
  if (audio?.state !== 'running' && readSounds().enabled) void activateSounds().catch(() => {});
}
