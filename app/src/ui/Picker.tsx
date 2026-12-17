import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Icon, Sheet, type SheetNavigation } from './common';
import { t } from '../i18n';

export type PickerOption<T extends string> = { value: T; label: string; hint?: string };

/** С какой длины списка показываем поиск. */
const SEARCH_FROM = 8;
/** Сколько видна отметка у выбранной строки перед возвратом назад. */
const PICK_DELAY_MS = 250;

/**
 * Поле настройки вместо системного списка: показывает значение и открывает панель выбора.
 * returned — панель только что закрылась: фокус и прокрутка возвращаются к этому полю.
 */
export function PickerField(props: { label: string; value: string; disabled?: boolean; returned?: boolean; onOpen: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (props.returned) ref.current?.focus();
  }, []);
  return (
    <button ref={ref} type="button" class="input picker-field" disabled={props.disabled} aria-haspopup="dialog"
      aria-label={`${props.label}: ${props.value}. ${t('common.change')}`} onClick={props.onOpen}>
      <span class="picker-field__value">{props.value}</span>
      <Icon name="down" size={18} />
    </button>
  );
}

/**
 * Панель выбора одного значения — уровень нижнего листа, как «Звуки» в «Настройках».
 * Стрелка, Escape и системная «Назад» возвращают уровнем выше, «Закрыть» убирает весь лист.
 * После выбора отметка видна мгновение, затем панель возвращается назад сама.
 */
export function PickerSheet<T extends string>(props: SheetNavigation & {
  title: string;
  value: T;
  options: PickerOption<T>[];
  onPick: (value: T) => void;
  searchLabel?: string;
}) {
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState(props.value);
  const list = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const back = props.onBack ?? props.onClose;

  const q = query.trim().toLowerCase();
  const shown = q ? props.options.filter((o) => o.label.toLowerCase().includes(q)) : props.options;

  useLayoutEffect(() => {
    // Открываем список на текущем значении. Фокус на строке не вызывает клавиатуру телефона.
    const current = list.current?.querySelector<HTMLElement>('[aria-checked="true"]');
    current?.scrollIntoView({ block: 'center' });
    current?.focus({ preventScroll: true });
    return () => window.clearTimeout(timer.current);
  }, []);

  function pick(value: T) {
    window.clearTimeout(timer.current);
    setPicked(value);
    if (value !== props.value) props.onPick(value);
    timer.current = window.setTimeout(back, PICK_DELAY_MS);
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const rows = Array.from(list.current?.querySelectorAll<HTMLElement>('[role="radio"]') ?? []);
    if (!rows.length) return;
    e.preventDefault();
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const step = e.key === 'ArrowDown' ? 1 : -1;
    rows[at < 0 ? 0 : (at + step + rows.length) % rows.length].focus();
  }

  return (
    <Sheet title={props.title} onClose={props.onClose} onBack={props.onBack}>
      {props.options.length >= SEARCH_FROM && (
        <input class="input picker__search" type="search" value={query} placeholder={props.searchLabel ?? t('picker.search')}
          aria-label={props.searchLabel ?? t('picker.search')} onInput={(e) => setQuery(e.currentTarget.value)} />
      )}
      <div ref={list} class="choice-list picker" role="radiogroup" aria-label={props.title} onKeyDown={onKeyDown}>
        {shown.map((o) => {
          const on = o.value === picked;
          return (
            <button key={o.value} type="button" role="radio" aria-checked={on}
              class={`choice choice--single picker__option${on ? ' choice--on' : ''}`} onClick={() => pick(o.value)}>
              <span class="choice__body">
                <span class="choice__title">{o.label}</span>
                {o.hint && <span class="choice__hint">{o.hint}</span>}
              </span>
              <span class="choice__radio" aria-hidden="true" />
            </button>
          );
        })}
        {!shown.length && <p class="sheet__note picker__empty">{t('picker.nothingFound')}</p>}
      </div>
    </Sheet>
  );
}
