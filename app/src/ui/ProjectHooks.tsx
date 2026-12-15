import './projectHooks.css';
import { useEffect, useState } from 'preact/hooks';
import { api, type ProjectHook } from '../api';
import { Sheet } from './common';

const triggers: Record<string, string> = {
  sessionStart: 'При запуске или возобновлении сессии',
  sessionEnd: 'При завершении сессии',
  userPromptSubmit: 'Перед обработкой сообщения пользователя',
  preToolUse: 'Перед вызовом инструмента',
  postToolUse: 'После вызова инструмента',
  permissionRequest: 'При запросе разрешения',
  preCompact: 'Перед сжатием контекста',
  postCompact: 'После сжатия контекста',
  subagentStart: 'При запуске субагента',
  subagentStop: 'При завершении работы субагента',
  preModelRequest: 'Перед обращением к модели',
  postModelRequest: 'После ответа модели',
  stop: 'Перед завершением хода агента',
  interrupt: 'При прерывании хода',
};

const trusted = (hook: ProjectHook) => hook.enabled && hook.trusted;

function TrustSwitch({ label, checked, disabled, change }: {
  label: string; checked: boolean; disabled: boolean; change: (enable: boolean) => void;
}) {
  return (
    <button class="hook-switch" type="button" role="switch" aria-label={label}
      aria-checked={checked} disabled={disabled} onClick={() => change(!checked)} />
  );
}

export function ProjectHooks({ id, project, onClose }: { id: string; project: string; onClose: () => void }) {
  const [hooks, setHooks] = useState<ProjectHook[]>([]);
  const [selected, select] = useState<string>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const details = hooks.find(h => h.key === selected);
  const count = hooks.filter(trusted).length;
  const disabled = busy || !!error;

  async function load(changes: ProjectHook[] = [], enable = false) {
    setBusy(true);
    setError('');
    try {
      if (!changes.length) setHooks(await api.hooks(id));
      // Записываем только версии из показанного списка. Сервер сверяет ключ и хеш
      // перед каждой записью. При конфликте останавливаемся и показываем факт.
      for (const hook of changes) {
        const updated = await api.setHook(id, hook, enable);
        setHooks(updated);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось получить состояние хуков');
      if (changes.length) {
        try { setHooks(await api.hooks(id)); } catch { setHooks([]); }
      }
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => { select(undefined); setHooks([]); void load(); }, [id]);

  const status = (h: ProjectHook) => trusted(h) ? 'Включён' : h.enabled ? 'Требует проверки' : 'Выключен';
  const notice = error && <p class="form-error" role="alert">{error}</p>;
  const refresh = <button type="button" class="btn" disabled={busy} onClick={() => void load()}>Обновить</button>;
  if (details) {
    const manifest = details.manifest ?? {
      eventName: details.event, matcher: details.matcher, type: 'command', command: details.command,
    };
    return (
      <Sheet title="Сведения о хуке" onClose={onClose}>
        <strong class="choice__title">{details.title}</strong>
        <p class="sheet__note hook-path">{project} · Codex · {details.cwd}</p>
        <div class="group">
          <span class="group__title">Что делает</span>
          <p class="sheet__note">{details.description || 'У этой версии нет описания. Команда приведена в манифесте.'}</p>
        </div>
        <div class="group">
          <span class="group__title">Когда запускается</span>
          <p class="sheet__note">{triggers[details.event] ?? details.event}{details.matcher && ' · ' + details.matcher}</p>
        </div>
        <div class="group">
          <span class="group__title">Манифест команды {details.source && '· ' + details.source}</span>
          <pre class="perm__detail" tabIndex={0}>{JSON.stringify(manifest, null, 2)}</pre>
          <span class="choice__hint hook-path">{details.hash}</span>
        </div>
        {notice}
        {error && refresh}
        <div class="hook-row hook-trust">
          <div><strong>Доверять команде</strong>
            <span class="choice__hint" aria-live="polite">{busy ? 'Сохранение…' : status(details)} · со следующего хода</span>
          </div>
          <TrustSwitch label="Доверять команде" disabled={disabled} checked={trusted(details)}
            change={enable => void load([details], enable)} />
        </div>
        <button type="button" class="btn" onClick={() => select(undefined)}>К списку хуков</button>
      </Sheet>
    );
  }

  return (
    <Sheet title="Хуки проекта" onClose={onClose}>
      <p class="sheet__note hook-path">{project} · Codex · {hooks[0]?.cwd}</p>
      {!!hooks.length && <div class="hook-row hook-trust">
        <div><strong>Доверить все</strong>
          <span class="choice__hint" aria-live="polite">Включено {count} из {hooks.length}{busy && ' · Сохранение…'}</span>
        </div>
        <TrustSwitch label="Доверить все" checked={count === hooks.length} disabled={disabled}
          change={enable => void load(hooks.filter(h => trusted(h) !== enable), enable)} />
      </div>}
      <p class="sheet__note">Включение разрешает Codex автоматически запускать команды этого проекта со следующего хода.
        Выключение отзывает доверие. Перед включением проверьте команды и вызываемые файлы.</p>
      {notice}
      {!hooks.length && !busy && !error && <p class="hint">В этом проекте нет доступных командных хуков.</p>}
      {busy && !hooks.length && <div class="skeleton" />}
      {!!hooks.length && <div class="hook-list">
        {hooks.map(h => (
          <div class="hook-row" key={h.key}>
            <button type="button" class="hook-info" aria-label={'Подробнее о хуке ' + h.title}
              onClick={() => select(h.key)}>
              <span class="choice__title">{h.title}</span>
              <span class="choice__hint">{h.event} · {status(h)}</span>
              <span class="choice__tag">Подробнее ›</span>
            </button>
            <TrustSwitch label={h.title} checked={trusted(h)} disabled={disabled}
              change={enable => void load([h], enable)} />
          </div>
        ))}
      </div>}
      {refresh}
    </Sheet>
  );
}
