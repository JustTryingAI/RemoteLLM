import { useEffect, useState } from 'preact/hooks';
import { api } from '../api';
import { PersistentKey, PersistentTrack } from './PersistentEffort';
import { actions, useAgent } from '../store';
import type { Agent, Chat, ContextSummary, ContextUsage, EffortLevel, ModelInfo } from '../types';
import { Sheet } from './common';
import { locale, t, type Key } from '../i18n';

export const EFFORT_TEXT: Record<EffortLevel, string> = {
  low: t('modelContext.effortLow'),
  medium: t('modelContext.effortMedium'),
  high: t('modelContext.effortHigh'),
  xhigh: t('modelContext.effortXhigh'),
  max: t('modelContext.effortMax'),
  persistent: t('modelContext.effortPersistent'),
};

/** Короткое имя модели для меню: «Opus 5.5», «Sonnet 5.5 · Высокое». */
export function modelLabel(chat: Pick<Chat, 'model' | 'modelChoice' | 'effort' | 'fast'>, models?: ModelInfo[]): string {
  const choice = chat.modelChoice;
  const pick = models?.find((m) => m.value === (choice ?? 'default'));
  const actual = chat.model ? prettyId(chat.model) : pick ? shortName(pick) : '';
  const name = choice ? (pick ? shortName(pick) : actual || choice) : `${t('ui.default')}${actual ? ` · ${actual}` : ''}`;
  const speed = chat.fast ? '⚡ Fast · ' : '';
  return speed + (chat.effort ? `${name} · ${EFFORT_TEXT[chat.effort]}` : name);
}

const PERSISTENT_NOTE_MS = 2400;

/** «Opus 5.5 · For complex work…» → «Opus 5.5». */
function shortName(m: ModelInfo): string {
  const head = m.description.split('·')[0]?.trim();
  return head && /\d/.test(head) ? head : m.displayName;
}

/** claude-opus-5-5 → Opus 5.5 */
function prettyId(id: string): string {
  const m = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(id);
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}.${m[3]}` : id;
}

const HINTS: Record<string, Key> = {
  'for complex work and everyday tasks': 'modelContext.hintEveryday',
  'for your toughest challenges': 'modelContext.hintToughest',
  'most efficient for simpler tasks': 'modelContext.hintSimple',
  'fastest for quick answers': 'modelContext.hintFastest',
};

/** Описание модели без её имени, по-русски, если знаем перевод. */
function modelHint(m: ModelInfo): string {
  const parts = m.description.split('·');
  const hint = (parts.length > 1 ? parts.slice(1).join('·') : m.description).trim();
  const key = HINTS[hint.toLowerCase()];
  return key ? t(key) : hint;
}

function EffortSlider({ levels, value, model, disabled, onChange, fast, onFast }: {
  fast: boolean;
  onFast?: (enabled: boolean) => void;
  levels: EffortLevel[];
  value: EffortLevel | '';
  model: string;
  disabled: boolean;
  onChange: (level: EffortLevel | '') => void;
}) {
  // «Непрерывное» — отдельная кнопка справа: на шкале его легко выбрать случайно, а лимиты уходят быстрее.
  const scale = levels.filter((level) => level !== 'persistent');
  const canPersist = scale.length < levels.length;
  const persistent = canPersist && value === 'persistent';
  const options: (EffortLevel | '')[] = ['', ...scale];
  // Куда вернётся бегунок: последний уровень на шкале.
  const [last, setLast] = useState<EffortLevel | ''>(persistent ? scale[scale.length - 1] ?? '' : value);
  const index = Math.max(0, options.indexOf(persistent ? last : value));
  const selected = persistent ? value : options[index];
  const label = selected ? EFFORT_TEXT[selected] : t('ui.default');
  const [note, setNote] = useState(false);
  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(setNote, PERSISTENT_NOTE_MS, false);
    return () => clearTimeout(timer);
  }, [note]);
  function pick(level: EffortLevel | '') {
    if (level !== 'persistent') setLast(level);
    setNote(level === 'persistent');
    onChange(level);
  }
  return (
    <div class="effort">
      {onFast && (
        <button type="button" class="effort__fast" disabled={disabled} aria-pressed={fast}
          aria-label={t('modelContext.fastLabel')} aria-describedby="fast-note"
          title={fast ? t('modelContext.fastOff') : t('modelContext.fastOn')} onClick={() => onFast(!fast)}>
          <svg width="25" height="25" viewBox="0 0 24 24" fill={fast ? 'currentColor' : 'none'} stroke="currentColor"
            stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M14 2 4 14h7l-1 8 10-12h-7z" />
          </svg>
        </button>
      )}
      <strong class="effort__value">{levels.length ? label : model}</strong>
      {levels.length > 0 && (
        <span class="effort__model" aria-live="polite" key={String(note)}>{note ? t('modelContext.persistentNote') : model}</span>
      )}
      {onFast && (
        <div id="fast-note" class="effort__notice" aria-live="polite">
          {fast ? t('modelContext.fastOnNote') : t('modelContext.fastOffNote')}
        </div>
      )}
      {levels.length > 0 && (
        <div class={`effort__slider${canPersist ? ' effort__slider--persist' : ''}${persistent ? ' effort__slider--on' : ''}`}
          style={{ '--progress': (index / scale.length) * 100 + '%', '--part': index / scale.length }}>
          <div class="effort__track" aria-hidden="true">
            <div class="effort__ticks">
              {options.map(level => <span key={level} />)}
            </div>
            {canPersist && <PersistentTrack on={persistent} />}
          </div>
          <input type="range" min={0} max={scale.length} step={1} value={index} disabled={disabled}
            aria-label={t('modelContext.effortLevel')} aria-valuetext={label}
            onInput={e => pick(options[e.currentTarget.valueAsNumber])}
            // Нажатие на прежний уровень значения не меняет, и события input нет.
            onClick={e => { if (persistent) pick(options[e.currentTarget.valueAsNumber]); }} />
          {canPersist && (
            <PersistentKey on={persistent} disabled={disabled} label={EFFORT_TEXT.persistent}
              onClick={() => pick(persistent ? last : 'persistent')} />
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Выбор модели и усилия. value/effort: '' — по умолчанию.
 * Используется и в меню чата, и при создании нового чата.
 */
export function ModelSheet(props: {
  chat?: Chat;
  /** Агент нового чата: самого чата ещё нет. */
  agent?: Agent;
  value: string;
  effort: EffortLevel | '';
  offline: boolean;
  note?: string;
  fast?: boolean;
  onApply: (model: string, effort: EffortLevel | '', fast?: boolean) => Promise<void> | void;
  onClose: () => void;
}) {
  const own = useAgent(props.chat);
  const agent = props.agent ?? own;
  const [models, setModels] = useState<ModelInfo[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [model, setModel] = useState(props.value || 'default');
  const [speed, setSpeed] = useState(props.fast);
  const [choice, setEffort] = useState<EffortLevel | ''>(props.effort);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  function load() {
    setLoadError('');
    actions.models(props.chat, agent).then(setModels, (err) => setLoadError(err instanceof Error ? err.message : String(err)));
  }
  useEffect(load, []);

  const current = models?.find((m) => m.value === model);
  const supportsFast = agent.id === 'codex' && !!current?.supportsFast;
  const fast = supportsFast ? speed : props.fast ? false : undefined;
  const levels = (Object.keys(EFFORT_TEXT) as EffortLevel[]).filter(level => current?.effortLevels.includes(level));
  // Сохранённая ранее настройка может исчезнуть из списка поддерживаемых уровней.
  const effort = choice && levels.includes(choice) ? choice : '';

  async function apply() {
    const m = model === 'default' ? '' : model;
    if (m === props.value && effort === props.effort && !!fast === !!props.fast) return props.onClose();
    setBusy(true);
    setError('');
    try {
      await props.onApply(m, effort, fast);
      props.onClose();
    } catch (err) {
      setError(t('modelContext.switchFailed', { error: err instanceof Error ? err.message : String(err) }));
      setBusy(false);
    }
  }

  return (
    <Sheet title={t('modelContext.model')} onClose={props.onClose}>
      {loadError ? (
        <div class="rows">
          <p class="form-error" role="alert">
            {t('modelContext.loadFailed', { error: loadError })}
          </p>
          <button type="button" class="btn" onClick={load}>
            {t('modelContext.tryAgain')}
          </button>
        </div>
      ) : !models ? (
        <div class="rows" aria-label={t('modelContext.loading')}>
          <p class="hint">{t('modelContext.asking', { product: agent.product })}</p>
          <div class="skeleton" />
          <div class="skeleton" />
        </div>
      ) : (
        <>
          {current && (levels.length > 0 || supportsFast) && (
            <EffortSlider levels={levels} value={effort} model={shortName(current)} disabled={busy} onChange={setEffort}
              fast={!!fast} onFast={supportsFast ? setSpeed : undefined} />
          )}
          <div class="choice-list model-options" role="radiogroup" aria-label={t('modelContext.model')}>
            {models.map((m) => {
              const hint = modelHint(m);
              return (
                <button
                  type="button"
                  role="radio"
                  aria-checked={model === m.value}
                  class={`choice${hint ? '' : ' choice--single'}${model === m.value ? ' choice--on' : ''}`}
                  disabled={busy}
                  onClick={() => {
                    setModel(m.value);
                    if (!m.supportsFast) setSpeed(false);
                    if (effort && !m.effortLevels.includes(effort)) setEffort('');
                  }}
                >
                  <span class="choice__radio" aria-hidden="true" />
                  <span class="choice__body">
                    <span class="choice__title">{m.value === 'default' ? `${t('ui.default')} · ${shortName(m)}` : shortName(m)}</span>
                    {hint && <span class="choice__hint">{hint}</span>}
                  </span>
                </button>
              );
            })}
          </div>
        </>
      )}

      {props.note && <p class="sheet__note">{props.note}</p>}
      {error && (
        <p class="form-error" role="alert">
          {error}
        </p>
      )}
      <div class="sheet__actions">
        <button type="button" class="btn" onClick={props.onClose}>
          {t('common.cancel')}
        </button>
        <button type="button" class="btn btn--primary" onClick={apply} disabled={busy || props.offline || !models}>
          {busy ? t('ui.applying') : t('ui.apply')}
        </button>
      </div>
    </Sheet>
  );
}

const CATEGORY_TEXT: Record<string, string> = {
  system_prompt: t('modelContext.catSystemPrompt'),
  system_tools: t('modelContext.catTools'),
  system_tools_deferred: t('modelContext.catToolsDeferred'),
  mcp_tools: t('modelContext.catMcpTools'),
  mcp_tools_deferred: t('modelContext.catMcpToolsDeferred'),
  mcp_instructions: t('modelContext.catMcpInstructions'),
  custom_agents: t('modelContext.catAgents'),
  memory_files: t('modelContext.catMemory'),
  skills: t('modelContext.catSkills'),
  messages: t('modelContext.catMessages'),
  autocompact_buffer: t('modelContext.catAutocompact'),
  compact_buffer: t('modelContext.catCompact'),
  free_space: t('modelContext.catFree'),
};

const oneDecimal = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });

function tokens(n: number): string {
  if (n >= 1_000_000) return t('modelContext.millions', { n: oneDecimal.format(n / 1_000_000) });
  if (n >= 1000) return t('modelContext.thousands', { n: Math.round(n / 1000) });
  return String(n);
}

function shortPath(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts.length > 3 ? `…\\${parts.slice(-3).join('\\')}` : p;
}

export function ContextMeter({ percentage }: { percentage: number }) {
  const pct = Math.max(0, Math.min(100, percentage));
  const level = pct >= 85 ? 'high' : pct >= 60 ? 'mid' : 'low';
  return (
    <div class={`meter meter--${level}`} role="meter" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={t('modelContext.contextFill')}>
      <div class="meter__fill" style={{ width: `${pct}%` }} />
    </div>
  );
}

/** Предел для выбора: «200 тыс.», «1 млн». */
const limitText = (n: number) => (n >= 1_000_000 ? t('modelContext.millions', { n: n / 1_000_000 }) : tokens(n));

/** Предел контекста чата, перед которым агент сам сжимает историю. Действует с новой сессии агента. */
function CompactWindow({ chat, windows, summary, offline }: {
  chat: Chat; windows: number[]; summary: ContextSummary | null; offline: boolean;
}) {
  const agent = useAgent(chat).name;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [changed, setChanged] = useState(false);
  const current = chat.compactWindow;
  // Не выбирали — действует настройка агента на компьютере: показываем её число.
  const shown = current ?? summary?.maxTokens;
  // Прежний сервер писал в modelWindow окно автосжатия. Если они равны, размеру модели не верим и ничего не прячем.
  const max = summary?.modelWindow !== summary?.maxTokens ? summary?.modelWindow : undefined;
  const options = [...new Set([...windows.filter((w) => !max || w <= max), ...(shown ? [shown] : [])])].sort((a, b) => a - b);
  const works = chat.status === 'working' || chat.status === 'waiting' || !!chat.background;
  // Сжатие начинается раньше предела на запас, который агент оставляет себе. Запас одинаков при любом пределе.
  const reserve = summary?.compactAt ? summary.maxTokens - summary.compactAt : 0;
  const over = !!current && !!summary && summary.totalTokens >= current - reserve;
  // Сессия ещё открыта с прежним пределом. Прежний сервер этого не сообщал: тогда судим по самому окну.
  const old = !!current && (summary?.compactWindow === undefined
    ? changed || (!!summary && summary.maxTokens > current)
    : summary.compactWindow !== current && summary.maxTokens !== current);

  // Уже выбранный предел тоже отправляем: последний выбор переходит в новые чаты.
  async function pick(window: number) {
    if (!windows.includes(window)) return;
    setBusy(true);
    setError('');
    try {
      await actions.setCompactWindow(chat.id, window);
      if (window !== current) setChanged(true);
    } catch (err) {
      setError(t('modelContext.windowFailed', { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="group">
      <span class="group__title" id="compact-window">{t('modelContext.windowTitle')}</span>
      <div class="ctx__windows" role="radiogroup" aria-labelledby="compact-window">
        {options.map((w) => {
          const on = w === shown;
          return (
            <button key={w} type="button" role="radio" aria-checked={on} class={`chip${on ? ' chip--on' : ''}`}
              disabled={busy || offline} onClick={() => pick(w)}>
              {limitText(w)}
            </button>
          );
        })}
      </div>
      <p class="sheet__note">{t('modelContext.windowNote', { agent })}</p>
      <div aria-live="polite">
        {old && (
          <p class="sheet__note">
            {t(works ? 'modelContext.windowAfterWork' : 'modelContext.windowNext', { agent })}
            {summary && ' ' + t('modelContext.windowOld', { max: limitText(summary.maxTokens) })}
          </p>
        )}
        {over && <p class="sheet__note">{t('modelContext.windowOver', { agent, used: tokens(summary.totalTokens) })}</p>}
      </div>
      {error && <p class="form-error" role="alert">{error}</p>}
    </div>
  );
}

/** Сколько занято в контексте и чем (как /context в Claude Code). */
export function ContextSheet(props: { chat: Chat; offline: boolean; onClose: () => void }) {
  const { chat } = props;
  const ctxAgent = useAgent(chat);
  const [usage, setUsage] = useState<ContextUsage | null>(null);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const working = chat.status === 'working' || chat.status === 'waiting';

  function load() {
    setError('');
    api.context(chat.id).then(setUsage, (err) => setError(err instanceof Error ? err.message : String(err)));
  }
  useEffect(load, [chat.id]);

  const summary = usage?.summary ?? chat.context ?? null;
  // Автосжатие выключено в настройках агента — предел ничего бы не менял.
  const windows = usage?.live && !usage.isAutoCompactEnabled ? undefined : ctxAgent.compactWindows;

  async function compact() {
    setBusy(true);
    try {
      await actions.send(chat.id, '/compact');
      props.onClose();
    } catch (err) {
      setError(t('modelContext.compactFailed', { error: err instanceof Error ? err.message : String(err) }));
      setBusy(false);
    }
  }

  return (
    <Sheet title={t('modelContext.context')} onClose={props.onClose}>
      {summary ? (
        <div class="ctx">
          <div class="ctx__head">
            <span class="ctx__pct">{summary.percentage}%</span>
            <span class="hint">
              {t('modelContext.tokensOf', { used: tokens(summary.totalTokens), max: tokens(summary.maxTokens) })}
            </span>
          </div>
          <ContextMeter percentage={summary.percentage} />
        </div>
      ) : (
        !error && usage && <p class="sheet__note">{t('modelContext.noDataYet', { agent: ctxAgent.name })}</p>
      )}
      {!usage && !error && <div class="skeleton" />}

      {usage?.live ? (
        <>
          <ul class="ctx__list" aria-label={t('modelContext.byCategory')}>
            {usage.categories
              .filter((c) => c.kind !== 'deferred')
              .map((c) => (
                <li class={`ctx__row ctx__row--${c.kind}`}>
                  <span>{(c.id && CATEGORY_TEXT[c.id]) || c.name}</span>
                  <span class="ctx__tokens">{tokens(c.tokens)}</span>
                </li>
              ))}
          </ul>
          {usage.memoryFiles.length > 0 && (
            <div class="group">
              <span class="group__title">{t('modelContext.memoryFiles')}</span>
              <ul class="ctx__list">
                {usage.memoryFiles.map((f) => (
                  <li class="ctx__row" title={f.path}>
                    <span class="ctx__path">{shortPath(f.path)}</span>
                    <span class="ctx__tokens">{tokens(f.tokens)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {usage.isAutoCompactEnabled && !windows && (
            <p class="sheet__note">{t('modelContext.autoCompactOn', { agent: ctxAgent.name })}</p>
          )}
        </>
      ) : (
        usage && (
          <p class="sheet__note">
            {t(summary ? 'modelContext.detailsWhenLiveSummary' : 'modelContext.detailsWhenLive')}
          </p>
        )
      )}

      {windows && <CompactWindow chat={chat} windows={windows} summary={summary} offline={props.offline} />}

      {error && (
        <p class="form-error" role="alert">
          {error}
        </p>
      )}

      {confirm ? (
        <div class="ctx__confirm">
          <p class="sheet__note">
            {t('modelContext.compactExplain', { agent: ctxAgent.name })}
          </p>
          <div class="sheet__actions">
            <button type="button" class="btn" onClick={() => setConfirm(false)}>
              {t('common.back')}
            </button>
            <button type="button" class="btn btn--primary" onClick={compact} disabled={busy || props.offline || working}>
              {busy ? t('modelContext.sending') : t('modelContext.compact')}
            </button>
          </div>
        </div>
      ) : (
        <div class="sheet__actions">
          <button type="button" class="btn" onClick={load}>
            {t('modelContext.refresh')}
          </button>
          <button
            type="button"
            class="btn btn--primary"
            onClick={() => setConfirm(true)}
            disabled={props.offline || working || !chat.started}
            title={working ? t('modelContext.waitTurn') : undefined}
          >
            {t('modelContext.compactEllipsis')}
          </button>
        </div>
      )}
    </Sheet>
  );
}
