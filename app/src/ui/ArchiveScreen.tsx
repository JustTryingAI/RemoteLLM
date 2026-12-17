import { useEffect, useState } from 'preact/hooks';
import { relTime } from '../format';
import { t } from '../i18n';
import { back, href } from '../router';
import { actions, useApp } from '../store';
import { Avatar, Empty, Icon, IconButton, TopBar } from './common';

export function ArchiveScreen() {
  const chats = useApp((s) => s.chats);
  const projects = useApp((s) => s.projects);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    actions.loadArchive().then(
      () => setLoaded(true),
      (err) => setError(err.message),
    );
  }, []);

  const archived = Object.values(chats)
    .filter((c) => c.archived)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const name = (id: string) => projects.find((p) => p.id === id)?.name ?? id;

  return (
    <main class="screen">
      <TopBar left={<IconButton icon="back" label={t('common.back')} onClick={back} />} title={t('list.archive')} />
      <div class="scroll form-screen__body">
        <p class="hint">{t('archive.hint')}</p>
        {error && (
          <p class="form-error" role="alert">
            {error}
          </p>
        )}
        {loaded && archived.length === 0 && <Empty title={t('archive.emptyTitle')} text={t('archive.emptyText')} />}
        <div class="rows">
          {archived.map((c) => (
            <div class="archive-row">
              <a class="archive-row__body" href={href({ name: 'chat', id: c.id })}>
                <Avatar name={name(c.projectId)} small />
                <span class="archive-row__text">
                  <span class="archive-row__title">{c.title}</span>
                  <span class="archive-row__meta">
                    {name(c.projectId)} · {relTime(c.updatedAt)}
                  </span>
                </span>
              </a>
              <button type="button" class="btn btn--ghost btn--small" onClick={() => actions.setArchived(c.id, false)}>
                <Icon name="restore" size={16} />
                {t('archive.restore')}
              </button>
            </div>
          ))}
        </div>
      </div>
    </main>
  );
}
