import { useEffect, useState } from 'preact/hooks';
import { byRecentUse } from '../projects';
import { back, go } from '../router';
import { actions, useAgent, useApp } from '../store';
import type { SessionInfo } from '../types';
import { Empty, Icon, IconButton, TopBar } from './common';
import { locale, t } from '../i18n';

function fullDate(ms: number): string {
  return new Date(ms).toLocaleString(locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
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
      () => setError(t('importScreen.loadFailed')),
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
      setError(t('importScreen.importFailed'));
      setBusy(false);
    }
  }

  return (
    <main class="screen">
      <TopBar left={<IconButton icon="back" label={t('common.back')} onClick={back} />} title={t('importScreen.title')} />
      <div class="scroll form-screen__body">
        <div class="project-picker rows" role="radiogroup" aria-label={t('importScreen.project')}>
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
        <p class="hint">{t('importScreen.hint', { product: agent.product })}</p>

        {error && (
          <p class="form-error" role="alert">
            {error}
          </p>
        )}
        {sessions === null && !error && (
          <div class="rows" aria-label={t('importScreen.searching')}>
            <p class="hint">{t('importScreen.searching')}</p>
            <div class="skeleton" />
            <div class="skeleton" />
            <div class="skeleton" />
          </div>
        )}
        {sessions?.length === 0 && (
          <Empty title={t('importScreen.empty')} text={t('importScreen.emptyHint', { product: agent.product })}>
            <button class="btn" onClick={load}>
              {t('importScreen.refresh')}
            </button>
          </Empty>
        )}
        <div class="rows" role="radiogroup" aria-label={t('importScreen.sessions')}>
          {sessions?.map((s) =>
            s.chatId ? (
              <button type="button" class="session-row" onClick={() => go({ name: 'chat', id: s.chatId! }, true)}>
                <Icon name="check" />
                <span class="session-row__body">
                  <span class="session-row__title">{s.title}</span>
                  <span class="session-row__meta">
                    {fullDate(s.lastModified)} <span class="tag">{t('importScreen.inChats')}</span>
                  </span>
                </span>
                <span class="hint">{t('importScreen.openChat')}</span>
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
          {busy ? t('importScreen.importing') : t('importScreen.import')}
        </button>
      </div>
    </main>
  );
}
