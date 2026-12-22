import './projectHooks.css';
import { useEffect, useState } from 'preact/hooks';
import { api, type ProjectHook } from '../api';
import { Sheet } from './common';
import { t } from '../i18n';
import type { Agent } from '../types';

const triggers: Record<string, string> = {
  sessionStart: t('projectHooks.trSessionStart'),
  sessionEnd: t('projectHooks.trSessionEnd'),
  userPromptSubmit: t('projectHooks.trUserPromptSubmit'),
  preToolUse: t('projectHooks.trPreToolUse'),
  postToolUse: t('projectHooks.trPostToolUse'),
  permissionRequest: t('projectHooks.trPermissionRequest'),
  preCompact: t('projectHooks.trPreCompact'),
  postCompact: t('projectHooks.trPostCompact'),
  subagentStart: t('projectHooks.trSubagentStart'),
  subagentStop: t('projectHooks.trSubagentStop'),
  preModelRequest: t('projectHooks.trPreModelRequest'),
  postModelRequest: t('projectHooks.trPostModelRequest'),
  stop: t('projectHooks.trStop'),
  interrupt: t('projectHooks.trInterrupt'),
  postToolUseFailure: t('hookRun.evPostToolUseFailure'),
  postToolBatch: t('hookRun.evPostToolBatch'),
  permissionDenied: t('hookRun.evPermissionDenied'),
  notification: t('hookRun.evNotification'),
  stopFailure: t('hookRun.evStopFailure'),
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

export function ProjectHooks({ id, project, agent, onClose }: {
  id: string; project: string; agent?: Agent; onClose: () => void;
}) {
  // Claude сам запускает все хуки и выключает их только вместе: доверия к отдельной команде у него нет.
  const together = agent?.hooks === 'all';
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
      setError(e instanceof Error ? e.message : t('projectHooks.loadFailed'));
      if (changes.length) {
        try { setHooks(await api.hooks(id)); } catch { setHooks([]); }
      }
    } finally {
      setBusy(false);
    }
  }
  async function switchAll(enable: boolean) {
    if (!together) return load(hooks.filter(h => trusted(h) !== enable), enable);
    setBusy(true);
    setError('');
    try {
      setHooks(await api.setAllHooks(id, enable));
    } catch (e) {
      setError(e instanceof Error ? e.message : t('projectHooks.loadFailed'));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => { select(undefined); setHooks([]); void load(); }, [id]);

  const status = (h: ProjectHook) =>
    trusted(h) ? t('projectHooks.statusOn') : h.enabled ? t('projectHooks.statusNeedsReview') : t('projectHooks.statusOff');
  const notice = error && <p class="form-error" role="alert">{error}</p>;
  const refresh = <button type="button" class="btn" disabled={busy} onClick={() => void load()}>{t('projectHooks.refresh')}</button>;
  if (details) {
    const manifest = details.manifest ?? {
      eventName: details.event, matcher: details.matcher, type: 'command', command: details.command,
    };
    return (
      <Sheet title={t('projectHooks.detailsTitle')} onClose={onClose}>
        <strong class="choice__title">{details.title}</strong>
        <p class="sheet__note hook-path">{project} · {agent?.name} · {details.cwd}</p>
        <div class="group">
          <span class="group__title">{t('projectHooks.whatItDoes')}</span>
          <p class="sheet__note">{details.description || t('projectHooks.noDescription')}</p>
        </div>
        <div class="group">
          <span class="group__title">{t('projectHooks.whenRuns')}</span>
          <p class="sheet__note">{triggers[details.event] ?? details.event}{details.matcher && ' · ' + details.matcher}</p>
        </div>
        <div class="group">
          <span class="group__title">{t('projectHooks.manifest')} {details.source && '· ' + details.source}</span>
          <pre class="perm__detail" tabIndex={0}>{JSON.stringify(manifest, null, 2)}</pre>
          <span class="choice__hint hook-path">{details.hash}</span>
        </div>
        {notice}
        {error && refresh}
        {together ? <div class="hook-row hook-trust">
          <div><strong>{status(details)}</strong><span class="choice__hint">{t('projectHooks.onlyTogether')}</span></div>
        </div> : <div class="hook-row hook-trust">
          <div><strong>{t('projectHooks.trustCommand')}</strong>
            <span class="choice__hint" aria-live="polite">
              {busy ? t('projectHooks.saving') : status(details)} · {t('projectHooks.fromNextTurn')}
            </span>
          </div>
          <TrustSwitch label={t('projectHooks.trustCommand')} disabled={disabled} checked={trusted(details)}
            change={enable => void load([details], enable)} />
        </div>}
        <button type="button" class="btn" onClick={() => select(undefined)}>{t('projectHooks.backToList')}</button>
      </Sheet>
    );
  }

  const switchLabel = t(together ? 'projectHooks.runAll' : 'projectHooks.trustAll');
  return (
    <Sheet title={t('projectHooks.title')} onClose={onClose}>
      <p class="sheet__note hook-path">{project} · {agent?.name} · {hooks[0]?.cwd}</p>
      {!!hooks.length && <div class="hook-row hook-trust">
        <div><strong>{switchLabel}</strong>
          <span class="choice__hint" aria-live="polite">
            {t('projectHooks.enabledCount', { count, total: hooks.length })}{busy && ' · ' + t('projectHooks.saving')}
          </span>
        </div>
        <TrustSwitch label={switchLabel} checked={count === hooks.length} disabled={disabled}
          change={enable => void switchAll(enable)} />
      </div>}
      <p class="sheet__note">{t(together ? 'projectHooks.noteTogether' : 'projectHooks.note')}</p>
      {notice}
      {!hooks.length && !busy && !error && <p class="hint">{t('projectHooks.none')}</p>}
      {busy && !hooks.length && <div class="skeleton" />}
      {!!hooks.length && <div class="hook-list">
        {hooks.map(h => (
          <div class="hook-row" key={h.key}>
            <button type="button" class="hook-info" aria-label={t('projectHooks.detailsAbout', { title: h.title })}
              onClick={() => select(h.key)}>
              <span class="choice__title">{h.title}</span>
              <span class="choice__hint">{h.event} · {status(h)}</span>
              <span class="choice__tag">{t('projectHooks.more')}</span>
            </button>
            {!together && <TrustSwitch label={h.title} checked={trusted(h)} disabled={disabled}
              change={enable => void load([h], enable)} />}
          </div>
        ))}
      </div>}
      {refresh}
    </Sheet>
  );
}
