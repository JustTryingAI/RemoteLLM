import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ConnState } from '../api';
import { go, type Route } from '../router';
import type { Agent, ChatStatus, PermissionMode } from '../types';
import { t } from '../i18n';

// --- Иконки (inline SVG, без внешних ресурсов) ---------------------------------

const PATHS: Record<string, string> = {
  panel: 'M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2M9 3v18',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h.5M3 12h.5M3 18h.5',
  indicators: 'M12 3a9 9 0 1 1-9 9M12 7a5 5 0 1 1-5 5M12 11a1 1 0 1 1-1 1',
  bell: 'M6 10a6 6 0 0 1 12 0c0 5 2 5 2 7H4c0-2 2-2 2-7M10 20q2 3 4 0M12 2v2',
  speaker: 'M4 9h4l5-4v14l-5-4H4zM16 9q3 3 0 6M19 6q6 6 0 12',
  hook: 'M17.5 5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M15 7.5V16a5 5 0 0 1-10 0v-4l3.5 3.5',
  back: 'M15 18l-6-6 6-6',
  plus: 'M12 5v14M5 12h14',
  send: 'M5 12h13M13 6l6 6-6 6',
  // Залитые иконки (см. FILLED): квадрат «стоп» и три точки «ещё».
  stop: 'M8 6h8a2 2 0 012 2v8a2 2 0 01-2 2H8a2 2 0 01-2-2V8a2 2 0 012-2z',
  more: 'M12 3.6a2.2 2.2 0 110 4.4 2.2 2.2 0 010-4.4zM12 9.8a2.2 2.2 0 110 4.4 2.2 2.2 0 010-4.4zM12 16a2.2 2.2 0 110 4.4 2.2 2.2 0 010-4.4z',
  copy: 'M9 10a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2zM15 5V4a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h1',
  chevron: 'M9 6l6 6-6 6',
  down: 'M6 9l6 6 6-6',
  terminal: 'M4 17l6-6-6-6M12 19h8',
  file: 'M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8zM14 3v5h5',
  edit: 'M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4',
  search: 'M11 4a7 7 0 100 14 7 7 0 000-14zM20 20l-4-4',
  globe: 'M12 3a9 9 0 100 18 9 9 0 000-18zM3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18',
  agent: 'M12 3l2.5 5 5.5.8-4 3.9.9 5.5L12 15.6 7.1 18.2 8 12.7 4 8.8 9.5 8z',
  tool: 'M14 7l3-3 3 3-3 3M17 4l-9 9M8 13l-4 4 3 3 4-4',
  check: 'M5 12l5 5 9-10',
  x: 'M6 6l12 12M18 6L6 18',
  alert: 'M12 4l9 16H3zM12 10v4M12 17h.01',
  archive: 'M4 5h16v4H4zM5 9v10h14V9M10 13h4',
  restore: 'M4 12a8 8 0 108-8 8 8 0 00-6 2.7M4 4v4h4',
  link: 'M10 14a4 4 0 006 0l3-3a4 4 0 00-6-6l-1 1M14 10a4 4 0 00-6 0l-3 3a4 4 0 006 6l1-1',
  shield: 'M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z',
  clock: 'M12 3a9 9 0 100 18 9 9 0 000-18zM12 7v5l3 2',
  eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 9a3 3 0 100 6 3 3 0 000-6z',
  gear: 'M12 9a3 3 0 100 6 3 3 0 000-6zM19.4 15a1.7 1.7 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.8-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 01-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.8 1.7 1.7 0 00-1.5-1H3a2 2 0 010-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.8.3H9a1.7 1.7 0 001-1.5V3a2 2 0 014 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.8V9a1.7 1.7 0 001.5 1H21a2 2 0 010 4h-.1a1.7 1.7 0 00-1.5 1z',
  plane: 'M22 2L11 13M22 2l-7 20-4-9-9-4z',
  image: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15 9h.01',
  brain: 'M12 5.2a3.1 3.1 0 0 0-6.2.1A3.8 3.8 0 0 0 3.1 11a4.2 4.2 0 0 0 1.8 7 3.6 3.6 0 0 0 7.1.5Zm0 0a3.1 3.1 0 0 1 6.2.1 3.8 3.8 0 0 1 2.7 5.7 4.2 4.2 0 0 1-1.8 7 3.6 3.6 0 0 1-7.1.5M5.8 5.3q0 2 1.8 2.6M18.2 5.3q0 2-1.8 2.6M4.9 18q-.2-2.8 2.6-3.5M19.1 18q.2-2.8-2.6-3.5M12 13q0-2.5-2.5-2.8M12 13q0-2.5 2.5-2.8',
  attach: 'M20 11.5l-8 8a5 5 0 01-7-7l8.5-8.5a3.5 3.5 0 015 5L10 17.5a2 2 0 01-3-3L14.5 7',
  chip: 'M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4',
  layers: 'M12 3l9 5-9 5-9-5zM3 13l9 5 9-5',
  talk: 'M20 11a7 7 0 0 1-7 7H6l-3 3V11a7 7 0 0 1 7-7h3a7 7 0 0 1 7 7zM8 9.5h7M8 13h4',
  download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  qr: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 14h2v2h-2zM14 18h2v2h-2zM18 18h2v2h-2z',
  phone: 'M8 2h8a2 2 0 012 2v16a2 2 0 01-2 2H8a2 2 0 01-2-2V4a2 2 0 012-2zM11 18h2',
  monitor: 'M4 4h16a1 1 0 011 1v10a1 1 0 01-1 1H4a1 1 0 01-1-1V5a1 1 0 011-1zM8 20h8M12 16v4',
  eyeOff: 'M3 3l18 18M10.6 5.1A10.8 10.8 0 0112 5c6.5 0 10 7 10 7a17.6 17.6 0 01-3 3.9M6.6 6.6A17.3 17.3 0 002 12s3.5 7 10 7a10.6 10.6 0 005.4-1.5M9.9 9.9a3 3 0 004.2 4.2',
};

const FILLED = new Set(['stop', 'more']);

export function Icon({ name, size = 20 }: { name: keyof typeof PATHS | string; size?: number }) {
  const filled = FILLED.has(name);
  return (
    <svg
      class="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? 'currentColor' : 'none'}
      stroke={filled ? 'none' : 'currentColor'}
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[name] ?? PATHS.tool} transform={name === 'hook' ? 'rotate(-20 12 12) translate(24 0) scale(-1 1)' : undefined} />
    </svg>
  );
}

export function toolIcon(name: string): string {
  if (name === 'Hook') return 'hook';
  if (name === 'ImageView') return 'eye';
  if (name === 'ImageGeneration') return 'image';
  if (name === 'Bash' || name === 'PowerShell') return 'terminal';
  if (name === 'Read' || name === 'NotebookRead') return 'file';
  if (name === 'Edit' || name === 'Write' || name === 'NotebookEdit' || name === 'MultiEdit') return 'edit';
  if (name === 'Grep' || name === 'Glob' || name === 'ToolSearch') return 'search';
  if (name === 'WebFetch' || name === 'WebSearch') return 'globe';
  if (name === 'Task' || name === 'Agent' || name === 'Skill' || name === 'AskUserQuestion') return 'agent';
  return 'tool';
}

// --- Статусы ------------------------------------------------------------------

export const STATUS_TEXT: Record<ChatStatus, string> = {
  working: t('ui.statusWorking'),
  waiting: t('ui.statusWaiting'),
  error: t('common.error'),
  idle: t('common.done'),
};

/** Знак статуса: различается формой, не только цветом (DESIGN.md → «Статус и связь»). */
export function StatusMark({ status }: { status: ChatStatus }) {
  const common = {
    class: 'status__mark',
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 1.8,
    'stroke-linecap': 'round' as const,
    'stroke-linejoin': 'round' as const,
    'aria-hidden': true,
  };
  switch (status) {
    case 'working':
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="6" stroke-opacity=".35" />
          <path d="M8 2a6 6 0 016 6" />
        </svg>
      );
    case 'waiting':
      return (
        <svg {...common}>
          <path d="M8 1.5L14.5 8 8 14.5 1.5 8z" />
          <path d="M8 5.2v3.3M8 10.9v.01" />
        </svg>
      );
    case 'error':
      return (
        <svg {...common}>
          <path d="M5.4 1.5h5.2l3.9 3.9v5.2l-3.9 3.9H5.4l-3.9-3.9V5.4z" />
          <path d="M8 4.8v3.6M8 11.1v.01" />
        </svg>
      );
    default:
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="6.2" />
          <path d="M5.3 8.2l1.8 1.8 3.6-3.7" />
        </svg>
      );
  }
}

/** Аватарка проекта: буква, кольцо «работает», значок «!» для разрешения и ошибки. */
export function Avatar({ name, status, small }: { name: string; status?: ChatStatus; small?: boolean }) {
  const letter = (name.trim()[0] ?? '?').toUpperCase();
  return (
    <span class={`avatar${small ? ' avatar--sm' : ''}`} aria-hidden="true">
      {letter}
      {status === 'working' && <span class="avatar__ring" />}
      {status === 'waiting' && <span class="avatar__badge avatar__badge--waiting">!</span>}
      {status === 'error' && <span class="avatar__badge avatar__badge--error">!</span>}
    </span>
  );
}

export function StatusBadge({ status: own, background }: { status: ChatStatus; background?: boolean }) {
  const status = background ? 'working' : own;
  return (
    <span class={`status status--${status}`}>
      <StatusMark status={status} />
      <span class="status__text">{background ? t('ui.statusBackground') : STATUS_TEXT[status]}</span>
    </span>
  );
}

const CONN_TEXT: Record<ConnState, string> = {
  online: t('ui.connOnline'),
  connecting: t('ui.connConnecting'),
  offline: t('common.offline'),
  unauthorized: t('ui.connUnauthorized'),
};

export function ConnIndicator({ conn }: { conn: ConnState }) {
  return (
    <span class={`conn conn--${conn}`} role="status" aria-live="polite">
      <span class="conn__dot" aria-hidden="true" />
      {CONN_TEXT[conn]}
    </span>
  );
}

export function OfflineBanner({ conn, onRetry }: { conn: ConnState; onRetry?: () => void }) {
  if (conn === 'online' || conn === 'unauthorized') return null;
  const reconnecting = conn === 'connecting';
  return (
    <div class="banner" role="status" aria-live="polite">
      <div>
        <div class="banner__title">{reconnecting ? t('ui.connConnecting') : t('ui.bannerOffline')}</div>
        <div class="banner__text">{reconnecting ? t('ui.bannerReconnecting') : t('ui.bannerReadOnly')}</div>
      </div>
      {!reconnecting && onRetry && (
        <button type="button" class="btn btn--ghost btn--small" onClick={onRetry}>
          {t('common.retry')}
        </button>
      )}
    </div>
  );
}

// --- Режимы разрешений (тексты — DESIGN.md → «Лист режима») ----------------------

export const MODES: { id: PermissionMode; title: string; hint: string; chip: string }[] = [
  { id: 'default', title: t('ui.modeDefaultTitle'), hint: t('ui.modeDefaultHint'), chip: t('ui.modeDefaultChip') },
  { id: 'acceptEdits', title: t('ui.modeAcceptEditsTitle'), hint: t('ui.modeAcceptEditsHint'), chip: t('ui.modeAcceptEditsChip') },
  { id: 'plan', title: t('ui.modePlanTitle'), hint: t('ui.modePlanHint'), chip: t('ui.modePlanChip') },
  { id: 'auto', title: t('ui.modeAutoTitle'), hint: t('ui.modeAutoHint'), chip: t('ui.modeAutoChip') },
  { id: 'dontAsk', title: t('ui.modeDontAskTitle'), hint: t('ui.modeDontAskHint'), chip: t('ui.modeDontAskChip') },
];

export const modeInfo = (mode: PermissionMode, agent?: Agent) => (agent?.modes ?? MODES).find((m) => m.id === mode) ?? MODES[1];

// --- Нижний лист ----------------------------------------------------------------

// Android «назад» закрывает лист, а не уводит с экрана: пока открыт хоть один лист,
// в истории есть одна запись-«лист». Лист, сменивший другой (меню → режим), её переиспользует.
let openSheets = 0;
let sheetEntry = false;

/** Сохранить экран чата для системного жеста «Назад» до отрисовки просмотра. */
export function reserveBackEntry() {
  if (sheetEntry) return;
  history.pushState({ inApp: true, sheet: true }, '');
  sheetEntry = true;
}

/** Переход на другой экран прямо из листа: запись-«лист» заменяется новым экраном. */
export function navigateFromSheet(route: Route): void {
  sheetEntry = false;
  go(route, true);
}

/** Закрытие по «назад» (Android) и Escape для листов и просмотра картинок. */
export function useBackClose(onClose: () => void): () => void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && closeRef.current();
    window.addEventListener('keydown', onKey);
    openSheets++;
    reserveBackEntry();
    const onPop = () => {
      sheetEntry = false;
      closeRef.current();
    };
    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('popstate', onPop);
      openSheets--;
      setTimeout(() => {
        if (openSheets === 0 && sheetEntry) {
          sheetEntry = false;
          history.back();
        }
      }, 0);
    };
  }, []);
  return () => closeRef.current();
}

// Решение зависит от конечного смещения, даже если палец уже пересекал порог.
const DISMISS_FRACTION = 0.30;

/** Убираем лист после анимации, в том числе при «Применить» и «Отмена». */
export function dismissSheet(done: () => void) {
  const sheet = document.querySelector<HTMLElement>('.sheet-backdrop > .sheet');
  if (!sheet || !sheet.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) return done();
  if (sheet.dataset.closing) return;
  sheet.dataset.closing = 'true';
  const timing = { duration: 190, easing: 'cubic-bezier(.4,0,.8,.4)', fill: 'forwards' } as const;
  const from = getComputedStyle(sheet).transform;
  const destination = matchMedia('(min-width: 768px)').matches
    ? { transform: 'translateY(12px) scale(.98)', opacity: 0 }
    : { transform: 'translateY(100%)' };
  const exit = sheet.animate([{ transform: from, opacity: 1 }, destination], timing);
  const backdrop = sheet.parentElement!;
  backdrop.animate([{ opacity: getComputedStyle(backdrop).opacity }, { opacity: 0 }], timing);
  exit.onfinish = () => { if (sheet.isConnected) done(); };
}

export type SheetNavigation = { onClose: () => void; onBack?: () => void };

// Preact снимает старый лист во время сравнения, а layout-эффекты нового запускает в том же
// синхронном коммите. Флаг живёт до ближайшей микрозадачи и отличает подмену листа от открытия.
let sheetJustClosed = false;

export function Sheet(props: SheetNavigation & { title: string; children: ComponentChildren }) {
  // Escape и системная кнопка возвращают на уровень вверх. «Закрыть» убирает всю панель.
  useBackClose(props.onBack ?? props.onClose);
  const close = props.onClose;
  const backdrop = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; start: number; height: number } | null>(null);

  // Переход на соседний уровень (меню → настройки, назад) не гасит затемнение и не открывает лист заново.
  useLayoutEffect(() => {
    if (sheetJustClosed) backdrop.current!.dataset.continued = 'true';
    return () => {
      sheetJustClosed = true;
      queueMicrotask(() => { sheetJustClosed = false; });
    };
  }, []);

  function begin(e: PointerEvent) {
    const sheet = panel.current!;
    if (!e.isPrimary || e.button !== 0 || drag.current || sheet.dataset.closing ||
        (e.target as Element).closest('button')) return;
    const transform = getComputedStyle(sheet).transform;
    const offset = transform === 'none' ? 0 : new DOMMatrixReadOnly(transform).m42;
    drag.current = { id: e.pointerId, start: e.clientY - offset, height: sheet.offsetHeight };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    sheet.style.animation = 'none';
    sheet.dataset.dragging = 'true';
    move(e);
  }

  function move(e: PointerEvent) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dy = Math.max(0, e.clientY - d.start);
    panel.current!.style.transform = `translateY(${dy}px)`;
  }

  function finish(e: PointerEvent) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    const sheet = panel.current!;
    delete sheet.dataset.dragging;
    if (e.type === 'pointerup' && e.clientY - d.start > d.height * DISMISS_FRACTION) close();
    else sheet.style.transform = '';
  }

  return (
    <div ref={backdrop} class="sheet-backdrop" onClick={close}>
      <div ref={panel} class="sheet" role="dialog" aria-modal="true" aria-label={props.title} onClick={(e) => e.stopPropagation()}>
        <div class="sheet__handle" onPointerDown={begin} onPointerMove={move}
          onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}>
          <div class="sheet__grip" aria-hidden="true" />
          <div class="sheet__head">
            {props.onBack && (
              <button type="button" class="icon-btn sheet__back" aria-label={t('common.back')} title={t('common.back')} onClick={props.onBack}>
                <Icon name="back" size={24} />
              </button>
            )}
            <h2 class="sheet__title">{props.title}</h2>
            <button type="button" class="btn btn--ghost btn--small" onClick={close}>
              {t('common.close')}
            </button>
          </div>
        </div>
        <div class="sheet__body">{props.children}</div>
      </div>
    </div>
  );
}

export const AUTO_MODES = {
  project: { title: t('ui.autoProjectTitle'), hint: t('ui.autoProjectHint') },
  full: { title: t('ui.autoFullTitle'), hint: t('ui.autoFullHint') },
};

export function ModeSheet(props: {
  auto?: { project: string; enabled: boolean; full?: boolean; remember?: boolean; working?: boolean; enable: (full: boolean) => Promise<void> };
  agent?: Agent;
  value: PermissionMode;
  pending: boolean;
  offline: boolean;
  onApply: (m: PermissionMode) => Promise<void>;
  onClose: () => void;
}) {
  const [picked, setPicked] = useState(props.value);
  const initial = props.auto?.enabled ? (props.auto.full ? 'full' : 'project') : undefined;
  const [automatic, setAutomatic] = useState<keyof typeof AUTO_MODES | undefined>(initial);
  const switching = automatic !== initial;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function apply() {
    if (!switching && picked === props.value) return props.onClose();
    setBusy(true);
    setError('');
    try {
      if (automatic && props.auto) await props.auto.enable(automatic === 'full');
      else await props.onApply(picked);
      props.onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('ui.modeChangeFailed'));
      setBusy(false);
    }
  }
  return (
    <Sheet title={t('ui.permissionMode')} onClose={props.onClose}>
      <ModePicker modes={props.agent?.modes} value={automatic ? undefined : picked}
        onPick={m => { setAutomatic(undefined); setPicked(m); }}>
        {props.auto && (['project', 'full'] as const).map(scope => scope === 'full' && !props.agent?.canFullAccess ? null : (
          <button key={scope} type="button" class={automatic === scope ? 'choice choice--on' : 'choice'}
            role="radio" aria-checked={automatic === scope} onClick={() => setAutomatic(scope)}>
            <span class="choice__radio" aria-hidden="true" />
            <span class="choice__body">
              <span class="choice__title">{AUTO_MODES[scope].title}</span>
              <span class="choice__hint">{AUTO_MODES[scope].hint}</span>
            </span>
          </button>
        ))}
      </ModePicker>
      {automatic && props.auto && (
        <p class="sheet__note">
          {t(automatic === 'full' ? 'ui.autoNoteFull' : 'ui.autoNoteProject', { project: props.auto.project })}{' '}
          {t(props.auto.remember ? 'ui.autoRemember' : 'ui.autoOnlyHere')}
        </p>
      )}
      {props.agent?.modes && !props.auto?.working && <p class="sheet__note">{t('ui.modeNextMessage')}</p>}
      {props.auto?.working && <p class="sheet__note">{t('ui.modeAfterTurn')}</p>}
      {props.pending && <p class="sheet__note">{t('ui.requestStaysOpen')}</p>}
      {error && (
        <p class="form-error" role="alert">
          {error}
        </p>
      )}
      <div class="sheet__actions">
        <button type="button" class="btn" onClick={props.onClose}>
          {t('common.cancel')}
        </button>
        <button type="button" class="btn btn--primary" onClick={apply} disabled={busy || props.offline}>
          {busy ? t('ui.applying') : switching && automatic === 'full' ? t('ui.grantFullAccess') :
            props.auto?.working ? t('ui.queue') : automatic && switching ? t('ui.enable') : t('ui.apply')}
        </button>
      </div>
    </Sheet>
  );
}

export function ModePicker(props: { modes?: Agent['modes']; children?: ComponentChildren; value?: PermissionMode; onPick: (m: PermissionMode) => void; defaultMode?: PermissionMode }) {
  return (
    <div class="choice-list" role="radiogroup" aria-label={t('ui.permissionMode')}>
      {(props.modes ?? MODES).map((m) => (
        <button
          type="button"
          role="radio"
          aria-checked={props.value === m.id}
          class={`choice${props.value === m.id ? ' choice--on' : ''}`}
          onClick={() => props.onPick(m.id)}
        >
          <span class="choice__radio" aria-hidden="true" />
          <span class="choice__body">
            <span class="choice__title">{m.title}</span>
            <span class="choice__hint">{m.hint}</span>
            {props.defaultMode === m.id && <span class="choice__tag">{t('ui.default')}</span>}
          </span>
        </button>
      ))}
      {props.children}
    </div>
  );
}

export function Empty(props: { title: string; text?: string; children?: ComponentChildren }) {
  return (
    <div class="empty">
      <p class="empty__title">{props.title}</p>
      {props.text && <p class="empty__text">{props.text}</p>}
      {props.children && <div class="empty__actions">{props.children}</div>}
    </div>
  );
}

export function TopBar(props: { left?: ComponentChildren; title: ComponentChildren; sub?: ComponentChildren; right?: ComponentChildren }) {
  return (
    <header class="topbar">
      <div class="topbar__side">{props.left}</div>
      <div class="topbar__center">
        <div class="topbar__title">{props.title}</div>
        {props.sub && <div class="topbar__sub">{props.sub}</div>}
      </div>
      <div class="topbar__side topbar__side--right">{props.right}</div>
    </header>
  );
}

export function IconButton(props: {
  icon: string;
  label: string;
  onClick?: () => void;
  href?: string;
  disabled?: boolean;
  size?: number;
}) {
  if (props.href)
    return (
      <a class="icon-btn" href={props.href} aria-label={props.label} title={props.label}>
        <Icon name={props.icon} size={props.size} />
      </a>
    );
  return (
    <button type="button" class="icon-btn" aria-label={props.label} title={props.label} onClick={props.onClick} disabled={props.disabled}>
      <Icon name={props.icon} size={props.size} />
    </button>
  );
}
