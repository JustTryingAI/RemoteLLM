import { useEffect, useState } from 'preact/hooks';
import { byRecentUse } from '../projects';
import { back, go } from '../router';
import { actions, useAgent, useApp } from '../store';
import type { SessionInfo } from '../types';
import { Empty, Icon, IconButton, TopBar } from './common';

function fullDate(ms: number): string {
  return new Date(ms).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

export function ImportScreen({ projectId: initialProject }: { projectId: string }) {
  const agent = useAgent();
  const chats = useApp((s) => s.chats);
  const projects = byRecentUse(useApp((s) => s.projects), chats);
  const conn = useApp((s) => s.conn);
  const [projectId, setProjectId] = useState(initialProject);
  const [sessions, setSessions] = useState<SessionInfo[] | null>(null);
  const [picked, setPicked] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  function load() {
    setSessions(null);
    setPicked('');
    setError('');
    actions.sessions(projectId).then(
      (list) => setSessions([...list].sort((a, b) => b.lastModified - a.lastModified)),
      () => setError('Не удалось загрузить сессии. Попробуйте ещё раз'),
    );
  }
  useEffect(load, [projectId]);

  async function doImport() {
    if (!picked) return;
    setBusy(true);
    setError('');
    try {
      const chat = await actions.importSession(projectId, picked);
      go({ name: 'chat', id: chat.id }, true);
    } catch {
      setError('Не удалось импортировать сессию. Попробуйте ещё раз');
      setBusy(false);
    }
  }

  return (
    <main class="screen">
      <TopBar left={<IconButton icon="back" label="Назад" onClick={back} />} title="Сессии с компьютера" />
      <div class="scroll form-screen__body">
        <div class="project-picker rows" role="radiogroup" aria-label="Проект">
          <div style={{ display: 'flex', gap: 'var(--space-2)', flexWrap: 'wrap' }}>
            {projects.map((p) => (
              <button
                type="button"
                role="radio"
                aria-checked={p.id === projectId}
                class={`btn btn--small${p.id === projectId ? ' btn--primary' : ''}`}
                onClick={() => setProjectId(p.id)}
              >
                {p.name}
              </button>
            ))}
          </div>
        </div>
        <p class="hint">Продолжите чат с историей {agent.product}. Не пишите в одну сессию одновременно отсюда и на компьютере.</p>

        {error && (
          <p class="form-error" role="alert">
            {error}
          </p>
        )}
        {sessions === null && !error && (
          <div class="rows" aria-label="Ищем сессии…">
            <p class="hint">Ищем сессии…</p>
            <div class="skeleton" />
            <div class="skeleton" />
            <div class="skeleton" />
          </div>
        )}
        {sessions?.length === 0 && (
          <Empty title="Сессий пока нет" text={`Запустите ${agent.product} в этом проекте на компьютере`}>
            <button class="btn" onClick={load}>
              Обновить
            </button>
          </Empty>
        )}
        <div class="rows" role="radiogroup" aria-label="Сессии">
          {sessions?.map((s) =>
            s.chatId ? (
              <button type="button" class="session-row" onClick={() => go({ name: 'chat', id: s.chatId! }, true)}>
                <Icon name="check" />
                <span class="session-row__body">
                  <span class="session-row__title">{s.title}</span>
                  <span class="session-row__meta">
                    {fullDate(s.lastModified)} <span class="tag">Уже в чатах</span>
                  </span>
                </span>
                <span class="hint">Открыть чат</span>
              </button>
            ) : (
              <button
                type="button"
                role="radio"
                aria-checked={picked === s.sessionId}
                class={`session-row${picked === s.sessionId ? ' session-row--on' : ''}`}
                onClick={() => setPicked(s.sessionId)}
              >
                <span class={`choice__radio${picked === s.sessionId ? ' choice__radio--on' : ''}`} aria-hidden="true" />
                <span class="session-row__body">
                  <span class="session-row__title">{s.title}</span>
                  <span class="session-row__meta">{fullDate(s.lastModified)}</span>
                </span>
              </button>
            ),
          )}
        </div>
      </div>
      <div class="bottom-action">
        <button class="btn btn--primary btn--block" disabled={!picked || busy || conn !== 'online'} onClick={doImport}>
          {busy ? 'Импортируем историю…' : 'Импортировать сессию'}
        </button>
      </div>
    </main>
  );
}
