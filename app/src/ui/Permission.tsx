import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Agent, StoredEntry } from '../types';
import { Icon } from './common';

type PermEntry = Extract<StoredEntry, { kind: 'permission' }>;
type Step = 'start' | 'confirm' | 'deny' | 'always';

/**
 * Карточка разрешения. Первое нажатие никогда не отправляет решение:
 * «Разрешить» → подтверждение с той же командой → «Подтвердить разрешение»
 * в другом ряду (DESIGN.md → «Карточка разрешения»).
 */
export function PermissionCard(props: {
  /** Как называть агента: «Комментарий для Claude». */
  agent?: Agent;
  perm: PermEntry;
  index: number;
  total: number;
  offline: boolean;
  onDecide: (decision: 'allow' | 'deny', always: boolean, message?: string) => Promise<void>;
}) {
  const { perm } = props;
  const [step, setStep] = useState<Step>('start');
  const [comment, setComment] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [readToEnd, setReadToEnd] = useState(true);
  const detailRef = useRef<HTMLPreElement>(null);

  // Длинную команду на шаге подтверждения нужно дочитать до конца.
  useLayoutEffect(() => {
    if (step !== 'confirm') return;
    const el = detailRef.current;
    if (!el) return;
    const check = () => setReadToEnd(el.scrollTop + el.clientHeight >= el.scrollHeight - 4);
    check();
    el.addEventListener('scroll', check, { passive: true });
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(check) : null;
    if (observer) observer.observe(el);
    else window.addEventListener('resize', check);
    return () => {
      el.removeEventListener('scroll', check);
      if (observer) observer.disconnect();
      else window.removeEventListener('resize', check);
    };
  }, [step, perm.requestId]);

  async function decide(decision: 'allow' | 'deny', always = false) {
    setSending(true);
    setError('');
    try {
      await props.onDecide(decision, always, decision === 'deny' ? comment.trim() || undefined : undefined);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(/не найден|обработан/i.test(msg) ? 'Запрос уже закрыт на ноутбуке' : 'Не удалось отправить решение. Запрос ещё открыт');
      setSending(false);
    }
  }

  const disabled = sending || props.offline;
  const detail = (
    <pre class="perm__detail" ref={detailRef} tabIndex={0} aria-label="Подробности запроса">
      {perm.detail}
    </pre>
  );

  return (
    <section class="perm" aria-label="Нужно разрешение" aria-live="polite">
      <div class="perm__top">
        <span class="perm__label">
          <Icon name="alert" size={16} />
          Нужно разрешение
        </span>
        {props.total > 1 && (
          <span class="perm__count">
            {props.index + 1} из {props.total}
          </span>
        )}
      </div>
      <p class="perm__title">{perm.title}</p>

      {step === 'start' && (
        <>
          {detail}
          <div class="perm__row">
            <button type="button" class="btn btn--danger" disabled={disabled} onClick={() => setStep('deny')}>
              Запретить
            </button>
            <button type="button" class="btn btn--primary" disabled={disabled} onClick={() => setStep('confirm')}>
              Разрешить
            </button>
          </div>
          {perm.canAlways && perm.always && (
            <button type="button" class="btn btn--ghost btn--block" disabled={disabled} onClick={() => setStep('always')}>
              Разрешать всегда…
            </button>
          )}
        </>
      )}

      {step === 'confirm' && (
        <>
          <p class="perm__question">Разрешить это один раз?</p>
          {detail}
          {!readToEnd && <p class="perm__note">Прокрутите, чтобы прочитать всю команду</p>}
          <button type="button" class="btn btn--block" disabled={sending} onClick={() => setStep('start')}>
            Назад
          </button>
          <button
            type="button"
            class="btn btn--primary btn--block"
            disabled={disabled || !readToEnd}
            aria-disabled={!readToEnd}
            onClick={() => decide('allow')}
          >
            {sending ? 'Отправляем решение…' : 'Подтвердить разрешение'}
          </button>
        </>
      )}

      {step === 'always' && perm.always && (
        <>
          <p class="perm__question">Разрешать по правилу</p>
          <pre class="perm__detail">{perm.always.rule}</pre>
          <p class="perm__rule">Где действует: {perm.always.scope}.</p>
          <p class="perm__note">Будущие запросы по этому правилу будут разрешаться без подтверждения.</p>
          <button type="button" class="btn btn--block" disabled={sending} onClick={() => setStep('start')}>
            Назад
          </button>
          <button type="button" class="btn btn--primary btn--block" disabled={disabled} onClick={() => decide('allow', true)}>
            {sending ? 'Отправляем решение…' : 'Сохранить правило и разрешить'}
          </button>
        </>
      )}

      {step === 'deny' && (
        <>
          {detail}
          {props.agent?.canDenyWithMessage !== false && (
            <label class="field">
              <span class="field__label">Комментарий для {props.agent?.name ?? 'агента'} (необязательно)</span>
              <textarea
                class="input"
                rows={2}
                placeholder="Нет, сделай иначе: …"
                value={comment}
                onInput={(e) => setComment((e.target as HTMLTextAreaElement).value)}
              />
            </label>
          )}
          <div class="perm__row">
            <button type="button" class="btn" disabled={sending} onClick={() => setStep('start')}>
              Назад
            </button>
            <button type="button" class="btn btn--danger" disabled={disabled} onClick={() => decide('deny')}>
              {sending ? 'Отправляем…' : 'Запретить'}
            </button>
          </div>
        </>
      )}

      {props.offline && <p class="perm__note">Дождитесь связи с ноутбуком.</p>}
      {error && (
        <p class="form-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
