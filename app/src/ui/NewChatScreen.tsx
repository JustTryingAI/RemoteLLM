import { onMessageKey } from '../messageKeys';
import { useMessageDraft } from '../messageDraft';
import { useEffect, useLayoutEffect, useState } from 'preact/hooks';
import { useAttachments } from '../attachments';
import { byRecentUse } from '../projects';
import { back, go, href } from '../router';
import { actions, engineParam, useApp, useNewChatAgent } from '../store';
import type { Agent, EffortLevel, ModelInfo, PermissionMode } from '../types';
import { AUTO_MODES, Icon, IconButton, modeInfo, MODES, ModeSheet, TopBar, dismissSheet } from './common';
import { AgentChoice } from './AgentChoice';
import { AttachButton, AttachmentStrip } from './Images';
import { ModelSheet, modelLabel } from './ModelContext';
import { t } from '../i18n';

const LAST_PROJECT = 'remotellm.lastProject';
const LAST_MODEL = 'remotellm.lastModel';
const LAST_EFFORT = 'remotellm.lastEffort';
const LAST_MODE = 'remotellm.lastMode';

// Сохраняем ключи старого клиента для Claude.
const preferenceKey = (key: string, agentId: string) => agentId === 'claude' ? key : key + '.' + agentId;

/** Запомнить модель и усилие: новые чаты откроются с ними же. '' — по умолчанию. */
function rememberModel(agentId: string, model: string, effort: EffortLevel | ''): void {
  if (model) localStorage.setItem(preferenceKey(LAST_MODEL, agentId), model);
  else localStorage.removeItem(preferenceKey(LAST_MODEL, agentId));
  if (effort) localStorage.setItem(preferenceKey(LAST_EFFORT, agentId), effort);
  else localStorage.removeItem(preferenceKey(LAST_EFFORT, agentId));
}

type AutoScope = keyof typeof AUTO_MODES;

function lastAuto(agent: Agent): AutoScope | undefined {
  const saved = localStorage.getItem(preferenceKey(LAST_MODE, agent.id));
  if (saved === 'full-access') return 'full';
  if (saved === 'full-auto') return 'project';
}

function lastMode(agent: Agent): PermissionMode {
  const saved = localStorage.getItem(preferenceKey(LAST_MODE, agent.id));
  return (agent.modes ?? MODES).find((m) => m.id === saved)?.id ?? agent.defaultMode ?? 'acceptEdits';
}

const lastModel = (agent: Agent) => localStorage.getItem(preferenceKey(LAST_MODEL, agent.id)) ?? '';
const lastEffort = (agent: Agent) => (localStorage.getItem(preferenceKey(LAST_EFFORT, agent.id)) as EffortLevel | null) ?? '';

export function NewChatScreen({ projectId: preset }: { projectId?: string }) {
  const allProjects = useApp((s) => s.projects);
  const chats = useApp((s) => s.chats);
  const projects = byRecentUse(allProjects, chats);
  const conn = useApp((s) => s.conn);
  const { agent, agents, pending } = useNewChatAgent();
  const [projectId, setProjectId] = useState(() => preset ?? localStorage.getItem(LAST_PROJECT) ?? '');
  const [mode, setMode] = useState<PermissionMode>(() => lastMode(agent));
  const draft = useMessageDraft();
  const { text, setText, sending: busy } = draft;
  const [sheet, setSheet] = useState<'none' | 'mode' | 'model'>('none');
  const [model, setModel] = useState(() => lastModel(agent));
  const [effort, setEffort] = useState<EffortLevel | ''>(() => lastEffort(agent));
  const [fast, setFast] = useState<boolean>();
  const [models, setModels] = useState<ModelInfo[]>();
  const files = useAttachments();
  const [scope, setScope] = useState<AutoScope | undefined>(() => lastAuto(agent));
  // У каждого агента свои режимы и модели: при смене подставляем его последний выбор.
  useLayoutEffect(() => {
    setMode(lastMode(agent));
    setScope(lastAuto(agent));
    setModel(lastModel(agent));
    setEffort(lastEffort(agent));
    setFast(undefined);
  }, [agent.id, agent.defaultMode]);
  useEffect(() => {
    let current = true;
    setModels(undefined);
    if (!pending) actions.models(undefined, agent).then((list) => current && setModels(list), () => undefined);
    return () => { current = false; };
  }, [agent.id, pending]);
  const [pickProject, setPickProject] = useState(false);
  const [error, setError] = useState('');

  const project = projects.find((p) => p.id === projectId) ?? projects[0];
  const offline = conn !== 'online';

  async function start(e: Event) {
    e.preventDefault();
    if (busy || pending || !project || (!text.trim() && !files.items.length) || offline || files.busy) return;
    draft.begin();
    setError('');
    try {
      const chat = await actions.createChat(project.id, mode, text, {
        engine: engineParam(agent.id),
        model: model || undefined,
        effort: effort || undefined,
        fast,
        images: files.uploads,
        autoEngine: automatic ? agent.id : undefined,
        fullAccess: automatic === 'full',
      });
      // Only a successful first send changes the next chat's defaults.
      try {
        localStorage.setItem(preferenceKey(LAST_MODE, agent.id),
          automatic === 'full' ? 'full-access' : automatic === 'project' ? 'full-auto' : mode);
        rememberModel(agent.id, model, effort);
        actions.rememberAgent(agent.id);
        localStorage.setItem(LAST_PROJECT, project.id);
      } catch {
        // Storage failure must not invite a second send.
      }
      draft.finish(true, chat.id);
      files.clear();
      if (draft.ref.current) go({ name: 'chat', id: chat.id }, true);
    } catch {
      setError(t('newChat.createFailed'));
      draft.finish(false);
    }
  }

  const automatic = agent.canFullAuto && (scope !== 'full' || agent.canFullAccess) ? scope : undefined;
  const m = automatic ? AUTO_MODES[automatic] : modeInfo(mode, agent);

  return (
    <main class="screen">
      <TopBar left={<IconButton icon="back" label={t('common.back')} onClick={back} />} title={t('newChat.title')} />
      <form class="scroll form-screen__body" onSubmit={start}>
        <fieldset class="group">
          <legend class="group__title">{t('newChat.project')}</legend>
          <div class="rows" role="radiogroup" aria-label={t('newChat.project')}>
            {(pickProject ? projects : project ? [project] : []).map((p) => {
              const on = project?.id === p.id;
              return (
                <button
                  type="button"
                  role="radio"
                  aria-checked={on}
                  aria-label={`${p.name}, ${p.path}`}
                  class={`project-card${on ? ' project-card--on' : ''}`}
                  onClick={() => (setProjectId(p.id), setPickProject(false))}
                >
                  <span class={`choice__radio${on ? ' choice__radio--on' : ''}`} aria-hidden="true" />
                  <span class="select-row__body">
                    <span class="project-card__name">{p.name}</span>
                    <span class="project-card__path">{p.path}</span>
                  </span>
                </button>
              );
            })}
          </div>
          {projects.length > 1 && (
            <button
              type="button"
              class="btn btn--small project-toggle"
              aria-expanded={pickProject}
              onClick={() => setPickProject(!pickProject)}
            >
              {pickProject ? t('newChat.collapse') : t('newChat.changeProject', { count: projects.length })}
            </button>
          )}
        </fieldset>

        <AgentChoice agents={agents} value={agent.id} disabled={busy} />

        <div class="group">
          <span class="group__title">{t('newChat.permissionMode')}</span>
          <button type="button" class="select-row" aria-label={t('newChat.modeAria', { mode: m.title })} onClick={() => setSheet('mode')}>
            <span class="select-row__body">
              <span class="select-row__title">{m.title}</span>
              <span class="select-row__hint">{m.hint}</span>
            </span>
            <Icon name="chevron" />
          </button>
        </div>

        <div class="group">
          <span class="group__title">{t('newChat.model')}</span>
          <button
            type="button"
            class="select-row"
            aria-label={t('newChat.modelAria', { model: modelLabel({ modelChoice: model || undefined, effort: effort || undefined, fast }, models) })}
            onClick={() => setSheet('model')}
          >
            <span class="select-row__body">
              <span class="select-row__title">{modelLabel({ modelChoice: model || undefined, effort: effort || undefined, fast }, models)}</span>
            </span>
            <Icon name="chevron" />
          </button>
        </div>

        <label class="group">
          <span class="group__title">{t('newChat.firstTask')}</span>
          <textarea
            ref={draft.ref}
            class="input textarea"
            rows={5}
            onKeyDown={e => {
              const form = e.currentTarget.form;
              onMessageKey(e, () => form?.requestSubmit());
            }}
            placeholder={t('newChat.placeholder')}
            value={text}
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
            onPaste={(e) => {
              const pasted = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
              if (pasted.length) {
                e.preventDefault();
                if (!busy) void files.add(pasted);
              }
            }}
          />
        </label>
        <div class="attach-row">
          <AttachButton onFiles={(f) => void files.add(f)} disabled={offline || busy} count={files.items.length} />
          <span class="hint">{files.items.length ? t('newChat.images', { count: files.items.length }) : t('newChat.attach')}</span>
        </div>
        <AttachmentStrip items={files.items} busy={files.busy} onRemove={files.remove} />
        {files.error && (
          <p class="form-error" role="alert">
            {files.error}
          </p>
        )}

        {project && agent.canImport !== false && (
          <a class="link-row" href={href({ name: 'import', projectId: project.id })}>
            <Icon name="link" />
            <span class="link-row__body">
              <span class="link-row__title">{t('newChat.continue')}</span>
              <span class="link-row__hint">{t('newChat.continueHint', { product: agent.product, project: project.name })}</span>
            </span>
            <Icon name="chevron" />
          </a>
        )}

        {error && (
          <p class="form-error" role="alert">
            {error}
          </p>
        )}
        <button
          class="btn btn--primary btn--block"
          type="submit"
          onPointerDown={e => { if (e.button === 0) e.preventDefault(); }}
          disabled={busy || pending || !project || (!text.trim() && !files.items.length) || offline || files.busy}
        >
          {busy ? t('newChat.creating') : automatic ? t('ui.createAuto', { mode: m.title }) : t('newChat.create')}
        </button>
        {offline && <p class="hint">{t('newChat.offline')}</p>}
      </form>

      {sheet === 'mode' && (
        <ModeSheet
          agent={agent}
          auto={project && agent.canFullAuto ? {
            project: project.name, enabled: !!automatic, full: automatic === 'full', remember: true,
            enable: async full => setScope(full ? 'full' : 'project'),
          } : undefined}
          value={mode}
          pending={false}
          offline={false}
          onApply={async (picked) => {
            setScope(undefined);
            setMode(picked);
          }}
          onClose={() => dismissSheet(() => setSheet('none'))}
        />
      )}
      {sheet === 'model' && (
        <ModelSheet
          agent={agent}
          value={model}
          fast={fast}
          effort={effort}
          offline={false}
          onApply={(m, e, speed) => {
            setFast(speed);
            setModel(m);
            setEffort(e);
          }}
          onClose={() => dismissSheet(() => setSheet('none'))}
        />
      )}
    </main>
  );
}
