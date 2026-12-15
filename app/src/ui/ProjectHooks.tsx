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

export function ProjectHooks({ id, project, onClose }: { id: string; project: string; onClose: () => void }) {
  const [hooks, setHooks] = useState<ProjectHook[]>([]);
  const [details, setDetails] = useState<ProjectHook>();
  const [review, setReview] = useState<ProjectHook>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');

  async function load(hook?: ProjectHook, enabled = false) {
    setBusy(true);
    setError('');
    try {
      setHooks(await (hook ? api.setHook(id, hook, enabled) : api.hooks(id)));
      setReview(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось получить состояние хуков');
      setReview(undefined);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => { void load(); }, [id]);

  if (details) {
    const manifest = details.manifest ?? {
      eventName: details.event, matcher: details.matcher, type: 'command', command: details.command,
    };
    return (
      <Sheet title="Сведения о хуке" onClose={onClose}>
        <strong class="choice__title">{details.title}</strong>
        <p class="sheet__note">{project} · {details.trusted && details.enabled ? 'Включён' :
          details.enabled ? 'Требует проверки' : 'Выключен'}</p>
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
          <span class="choice__hint" style={{ overflowWrap: 'anywhere' }}>{details.hash}</span>
        </div>
        <button type="button" class="btn" onClick={() => setDetails(undefined)}>К списку хуков</button>
      </Sheet>
    );
  }

  if (review) return (
    <Sheet title="Доверять команде?" onClose={onClose}>
      <p class="sheet__note">{project} · {review.event}{review.matcher ? ' · ' + review.matcher : ''}</p>
      <pre class="perm__detail">{review.command}</pre>
      <p class="sheet__note">Codex сможет запускать эту команду автоматически во всех сессиях проекта. Проверьте и файлы, которые она вызывает.</p>
      <div class="sheet__actions">
        <button type="button" class="btn" disabled={busy} onClick={() => setReview(undefined)}>Назад</button>
        <button type="button" class="btn btn--primary" disabled={busy} onClick={() => void load(review, true)}>
          Доверять и включить
        </button>
      </div>
    </Sheet>
  );

  return (
    <Sheet title="Хуки проекта" onClose={onClose}>
      <p class="sheet__note">{project} · Codex. Выключение отзывает доверие к команде. Изменения действуют с нового запуска сессии.</p>
      {error && <p class="form-error" role="alert">{error}</p>}
      {!hooks.length && !busy && !error && <p class="hint">В этом проекте нет доступных командных хуков.</p>}
      {busy && <div class="skeleton" />}
      <div class="choice-list">
        {hooks.map(h => {
          const on = h.enabled && h.trusted;
          return (
            <div class="group" key={h.key}>
              <button type="button" role="switch" aria-checked={on}
                class={on ? 'choice choice--on' : 'choice'} disabled={busy || !!error}
                onClick={() => on ? void load(h, false) : setReview(h)}>
                <span class="choice__body">
                  <span class="choice__title">{h.title}</span>
                  <span class="choice__hint">{h.event} · {on ? 'Включён' : h.enabled ? 'Требует проверки' : 'Выключен'}</span>
                </span>
              </button>
              <button type="button" class="btn btn--ghost btn--small" aria-label={'Подробнее о хуке ' + h.title}
                onClick={() => setDetails(h)}>Подробнее</button>
            </div>
          );
        })}
      </div>
      <button type="button" class="btn" disabled={busy} onClick={() => void load()}>Обновить</button>
    </Sheet>
  );
}
