import { actions } from '../store';
import type { Agent } from '../types';
import { t } from '../i18n';

/** Кто ведёт новый чат. Выбор есть, когда на компьютере готовы хотя бы два агента. */
export function AgentChoice({ agents, value, disabled }: { agents: Agent[]; value: string; disabled: boolean }) {
  if (agents.length < 2) return null;
  return (
    <fieldset class="group">
      <legend class="group__title">{t('newChat.agent')}</legend>
      <div class="agent-choice" role="radiogroup" aria-label={t('newChat.agent')}>
        {agents.map((a) => (
          <button
            key={a.id}
            type="button"
            role="radio"
            aria-checked={a.id === value}
            class={`choice choice--single${a.id === value ? ' choice--on' : ''}`}
            disabled={disabled}
            onClick={() => actions.pickAgent(a.id)}
          >
            <span class="choice__radio" aria-hidden="true" />
            <span class="choice__body">
              <span class="choice__title">{a.name}</span>
            </span>
          </button>
        ))}
      </div>
    </fieldset>
  );
}
