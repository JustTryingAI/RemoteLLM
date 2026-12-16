import { useEffect, useState } from 'preact/hooks';
import { api } from '../api';
import { actions, useAgent } from '../store';
import type { Chat, ContextUsage, EffortLevel, ModelInfo } from '../types';
import { Sheet } from './common';

export const EFFORT_TEXT: Record<EffortLevel, string> = {
  low: 'Низкое',
  medium: 'Среднее',
  high: 'Высокое',
  xhigh: 'Очень высокое',
  max: 'Максимум',
};

/** Короткое имя модели для меню: «Opus 5.5», «Sonnet 5.5 · Высокое». */
export function modelLabel(chat: Pick<Chat, 'model' | 'modelChoice' | 'effort' | 'fast'>, models?: ModelInfo[]): string {
  const choice = chat.modelChoice;
  const pick = models?.find((m) => m.value === (choice ?? 'default'));
  const actual = chat.model ? prettyId(chat.model) : pick ? shortName(pick) : '';
  const name = choice ? (pick ? shortName(pick) : actual || choice) : `По умолчанию${actual ? ` · ${actual}` : ''}`;
  const speed = chat.fast ? '⚡ Fast · ' : '';
  return speed + (chat.effort ? `${name} · ${EFFORT_TEXT[chat.effort]}` : name);
}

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

const HINT_RU: Record<string, string> = {
  'for complex work and everyday tasks': 'Для сложной и повседневной работы',
  'for your toughest challenges': 'Для самых трудных задач',
  'most efficient for simpler tasks': 'Экономнее всего для простых задач',
  'fastest for quick answers': 'Самая быстрая — для коротких ответов',
};

/** Описание модели без её имени, по-русски, если знаем перевод. */
function modelHint(m: ModelInfo): string {
  const parts = m.description.split('·');
  const hint = (parts.length > 1 ? parts.slice(1).join('·') : m.description).trim();
  return HINT_RU[hint.toLowerCase()] ?? hint;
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
  const options: (EffortLevel | '')[] = ['', ...levels];
  const index = Math.max(0, options.indexOf(value));
  const selected = options[index];
  const label = selected ? EFFORT_TEXT[selected] : 'По умолчанию';
  return (
    <div class="effort">
      {onFast && (
        <button type="button" class="effort__fast" disabled={disabled} aria-pressed={fast}
          aria-label="Ускорение Fast" aria-describedby="fast-note"
          title={fast ? 'Выключить Fast' : 'Включить Fast'} onClick={() => onFast(!fast)}>
          <svg width="25" height="25" viewBox="0 0 24 24" fill={fast ? 'currentColor' : 'none'} stroke="currentColor"
            stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M14 2 4 14h7l-1 8 10-12h-7z" />
          </svg>
        </button>
      )}
      <strong class="effort__value">{levels.length ? label : model}</strong>
      {levels.length > 0 && <span class="effort__model">{model}</span>}
      {onFast && (
        <div id="fast-note" class="effort__notice" aria-live="polite">
          {fast ? 'Fast включён · повышенный расход лимита' : 'Fast ускоряет ответ и расходует больше лимита'}
        </div>
      )}
      {levels.length > 0 && (
        <div class="effort__slider" style={{ '--progress': (index / levels.length) * 100 + '%' }}>
          <div class="effort__track" aria-hidden="true">
            <div class="effort__ticks">
              {options.map(level => <span key={level} />)}
            </div>
          </div>
          <input type="range" min={0} max={levels.length} step={1} value={index} disabled={disabled}
            aria-label="Уровень рассуждений" aria-valuetext={label}
            onInput={e => onChange(options[e.currentTarget.valueAsNumber])} />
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
  value: string;
  effort: EffortLevel | '';
  offline: boolean;
  note?: string;
  fast?: boolean;
  onApply: (model: string, effort: EffortLevel | '', fast?: boolean) => Promise<void> | void;
  onClose: () => void;
}) {
  const agent = useAgent(props.chat);
  const [models, setModels] = useState<ModelInfo[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [model, setModel] = useState(props.value || 'default');
  const [speed, setSpeed] = useState(props.fast);
  const [choice, setEffort] = useState<EffortLevel | ''>(props.effort);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  function load() {
    setLoadError('');
    actions.models(props.chat).then(setModels, (err) => setLoadError(err instanceof Error ? err.message : String(err)));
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
      setError(`Не удалось сменить модель: ${err instanceof Error ? err.message : err}`);
      setBusy(false);
    }
  }

  return (
    <Sheet title="Модель" onClose={props.onClose}>
      {loadError ? (
        <div class="rows">
          <p class="form-error" role="alert">
            Не удалось получить список моделей: {loadError}
          </p>
          <button type="button" class="btn" onClick={load}>
            Попробовать ещё раз
          </button>
        </div>
      ) : !models ? (
        <div class="rows" aria-label="Загружаем модели…">
          <p class="hint">Спрашиваю у {agent.product} список моделей…</p>
          <div class="skeleton" />
          <div class="skeleton" />
        </div>
      ) : (
        <>
          {current && (levels.length > 0 || supportsFast) && (
            <EffortSlider levels={levels} value={effort} model={shortName(current)} disabled={busy} onChange={setEffort}
              fast={!!fast} onFast={supportsFast ? setSpeed : undefined} />
          )}
          <div class="choice-list model-options" role="radiogroup" aria-label="Модель">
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
                    <span class="choice__title">{m.value === 'default' ? `По умолчанию · ${shortName(m)}` : shortName(m)}</span>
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
          Отмена
        </button>
        <button type="button" class="btn btn--primary" onClick={apply} disabled={busy || props.offline || !models}>
          {busy ? 'Применяю…' : 'Применить'}
        </button>
      </div>
    </Sheet>
  );
}

const CATEGORY_TEXT: Record<string, string> = {
  system_prompt: 'Системный промпт',
  system_tools: 'Инструменты',
  system_tools_deferred: 'Инструменты (по запросу)',
  mcp_tools: 'Инструменты MCP',
  mcp_tools_deferred: 'Инструменты MCP (по запросу)',
  mcp_instructions: 'Инструкции MCP',
  custom_agents: 'Агенты',
  memory_files: 'Файлы памяти (CLAUDE.md)',
  skills: 'Навыки',
  messages: 'Переписка',
  autocompact_buffer: 'Запас для автосжатия',
  compact_buffer: 'Запас для сжатия',
  free_space: 'Свободно',
};

function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace('.', ',')} млн`;
  if (n >= 1000) return `${Math.round(n / 1000)} тыс.`;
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
    <div class={`meter meter--${level}`} role="meter" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Заполненность контекста">
      <div class="meter__fill" style={{ width: `${pct}%` }} />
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

  async function compact() {
    setBusy(true);
    try {
      await actions.send(chat.id, '/compact');
      props.onClose();
    } catch (err) {
      setError(`Не удалось сжать: ${err instanceof Error ? err.message : err}`);
      setBusy(false);
    }
  }

  return (
    <Sheet title="Контекст" onClose={props.onClose}>
      {summary ? (
        <div class="ctx">
          <div class="ctx__head">
            <span class="ctx__pct">{summary.percentage}%</span>
            <span class="hint">
              {tokens(summary.totalTokens)} из {tokens(summary.maxTokens)} токенов
            </span>
          </div>
          <ContextMeter percentage={summary.percentage} />
        </div>
      ) : (
        !error && usage && <p class="sheet__note">Данных пока нет — они появятся после первого ответа {ctxAgent.name} в этом чате.</p>
      )}
      {!usage && !error && <div class="skeleton" />}

      {usage?.live ? (
        <>
          <ul class="ctx__list" aria-label="Чем занят контекст">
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
              <span class="group__title">Файлы памяти</span>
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
          {usage.isAutoCompactEnabled && (
            <p class="sheet__note">Автосжатие включено: когда контекст заполнится, {ctxAgent.name} сам перескажет старую историю коротко.</p>
          )}
        </>
      ) : (
        usage && (
          <p class="sheet__note">
            Подробности по категориям видны, пока чат активен — после сообщения{summary ? '. Выше — итог после последнего хода' : ''}.
          </p>
        )
      )}

      {error && (
        <p class="form-error" role="alert">
          {error}
        </p>
      )}

      {confirm ? (
        <div class="ctx__confirm">
          <p class="sheet__note">
            {ctxAgent.name} перескажет историю чата коротко и продолжит с этим пересказом. Мелкие детали старых сообщений забудутся. Сжатие —
            это один ход.
          </p>
          <div class="sheet__actions">
            <button type="button" class="btn" onClick={() => setConfirm(false)}>
              Назад
            </button>
            <button type="button" class="btn btn--primary" onClick={compact} disabled={busy || props.offline || working}>
              {busy ? 'Отправляю…' : 'Сжать контекст'}
            </button>
          </div>
        </div>
      ) : (
        <div class="sheet__actions">
          <button type="button" class="btn" onClick={load}>
            Обновить
          </button>
          <button
            type="button"
            class="btn btn--primary"
            onClick={() => setConfirm(true)}
            disabled={props.offline || working || !chat.started}
            title={working ? 'Сначала дождитесь конца хода' : undefined}
          >
            Сжать…
          </button>
        </div>
      )}
    </Sheet>
  );
}
