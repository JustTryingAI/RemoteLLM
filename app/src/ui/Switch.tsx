import { useId } from 'preact/hooks';

export type SwitchProps = {
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
};

/** Состояние задаёт владелец настройки. Вся строка доступна для касания. */
export function Switch({ label, hint, checked, disabled, onChange }: SwitchProps) {
  const hintId = useId();
  return (
    <button type="button" class={checked ? 'choice choice--on' : 'choice'} role="switch"
      aria-label={label} aria-describedby={hint ? hintId : undefined}
      aria-checked={checked} disabled={disabled} onClick={() => onChange(!checked)}>
      <span class="choice__body">
        <span class="choice__title">{label}</span>
        {hint && <span class="choice__hint" id={hintId}>{hint}</span>}
      </span>
    </button>
  );
}
