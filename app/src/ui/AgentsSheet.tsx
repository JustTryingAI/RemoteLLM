import { useEffect, useState } from 'preact/hooks';
import { api, ApiError } from '../api';
import { t } from '../i18n';
import type { AgentStatus } from '../types';
import { Sheet, type SheetNavigation } from './common';
import './agents.css';

/**
 * «Агенты»: что запускает сервер, выполнен ли вход и есть ли версия новее. С телефона здесь ничего
 * не устанавливается: команду можно скопировать и выполнить на компьютере.
 */
export function AgentsSheet({ onClose, onBack }: SheetNavigation) {
  const [list, setList] = useState<AgentStatus[]>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function load() {
    setBusy(true);
    setError('');
    try {
      setList(await api.agentStatus());
    } catch (err) {
      // 404 — на компьютере ещё старая версия сервера.
      setError(err instanceof ApiError && err.status === 404 ? t('folders.outdated') : err instanceof Error ? err.message : String(err));
    }
    setBusy(false);
  }
  useEffect(() => void load(), []);

  return (
    <Sheet title={t('agents.title')} onClose={onClose} onBack={onBack}>
      <div class="agents" aria-busy={busy}>
        {error && <p class="form-error" role="alert">{error}</p>}
        {!list && !error && (
          <>
            <p class="hint">{t('agents.checking')}</p>
            <div class="skeleton" />
            <div class="skeleton" />
          </>
        )}
        {list?.map((agent) => <AgentCard key={agent.id} agent={agent} />)}
        <button type="button" class="btn btn--block" disabled={busy} onClick={() => void load()}>
          {t(busy ? 'agents.checking' : 'agents.check')}
        </button>
      </div>
    </Sheet>
  );
}

function AgentCard({ agent }: { agent: AgentStatus }) {
  const { state, version, latest, outdated } = agent;
  const signIn = state === 'ready' ? agent.account ?? t('agents.signedIn') : t(state === 'signedOut' ? 'agents.signedOut' : 'agents.unavailable');
  return (
    <section class="agent" aria-label={agent.name}>
      <div class="agent__head">
        <h3>{agent.name}</h3>
        {agent.isDefault && <span class="tag">{t('agents.isDefault')}</span>}
      </div>
      <dl>
        <dt>{t('agents.signIn')}</dt>
        <dd class={`agent__dot agent__dot--${state === 'ready' ? 'ok' : 'bad'}`}>{signIn}</dd>
        {version && (
          <>
            <dt>{t('agents.version')}</dt>
            <dd>{version}</dd>
            <dt>{t('agents.update')}</dt>
            <dd class={latest && `agent__dot agent__dot--${outdated ? 'new' : 'ok'}`}>
              {latest ? (outdated ? latest : t('agents.latest')) : t('agents.unknown')}
            </dd>
          </>
        )}
      </dl>
      {state === 'signedOut' && agent.loginCommand && (
        <Command hint={t('agents.loginHint', { name: agent.name })} command={agent.loginCommand} />
      )}
      {outdated && (agent.updateCommand
        ? <Command hint={t('agents.updateHint')} command={agent.updateCommand} />
        : <p>{t('agents.bundled')}</p>)}
    </section>
  );
}

function Command({ hint, command }: { hint: string; command: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      setTimeout(setCopied, 1500, false);
    } catch {
      // Буфер недоступен (например, сайт открыт без HTTPS): команду видно, её можно выделить.
    }
  }
  return (
    <>
      <p>{hint}</p>
      <div class="agent__command">
        <code>{command}</code>
        <button type="button" class="btn btn--small" onClick={() => void copy()}>{t(copied ? 'agents.copied' : 'agents.copy')}</button>
      </div>
    </>
  );
}
