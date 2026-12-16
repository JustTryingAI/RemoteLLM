import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Agent, AskQuestion, StoredEntry } from '../types';
import { Icon } from './common';

type PermEntry = Extract<StoredEntry, { kind: 'permission' }>;
type Step = 'start' | 'confirm' | 'deny' | 'always';

type CardProps = {
  onCheck: () => Promise<boolean>;
  confirmations?: { double: boolean; scroll: boolean };
  /** Как называть агента: «Комментарий для Claude». */
  agent?: Agent;
  perm: PermEntry;
  index: number;
  total: number;
  offline: boolean;
  onDecide: (decision: 'allow' | 'deny', always: boolean, message?: string, answers?: Record<string, string>) => Promise<void>;
};

/** Ошибка отправки решения — понятным текстом. */
function decideError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return /не найден|обработан/i.test(msg) ? 'Запрос уже закрыт на компьютере' : 'Не удалось отправить решение. Запрос ещё открыт';
}

/** Запрос от агента: вопрос с вариантами или разрешение на действие. */
export function PermissionCard(props: CardProps) {
  const questions = props.perm.questions;
  return questions?.length ? <QuestionCard {...props} questions={questions} /> : <ApprovalCard {...props} />;
}

/**
 * Вопросы агента с вариантами (AskUserQuestion). Ответ уходит только по кнопке «Ответить»,
 * когда ответ есть на каждый вопрос. Свой ответ — текстом вместо вариантов или вместе с ними.
 */
function QuestionCard(props: CardProps & { questions: AskQuestion[] }) {
  const { perm, questions } = props;
  const [picked, setPicked] = useState<string[][]>(() => questions.map(() => []));
  const [ownOn, setOwnOn] = useState<boolean[]>(() => questions.map(() => false));
  const [own, setOwn] = useState<string[]>(() => questions.map(() => ''));
  const [skipping, setSkipping] = useState(false);
  const [comment, setComment] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');

  const update = <T,>(list: T[], i: number, value: T) => list.map((v, j) => (j === i ? value : v));
  const answerFor = (i: number) => {
    const parts = [...picked[i]];
    if (ownOn[i] && own[i].trim()) parts.push(own[i].trim());
    return parts.join(', ');
  };
  const ready = questions.every((_, i) => answerFor(i));

  function pick(i: number, label: string) {
    if (questions[i].multiSelect) {
      const has = picked[i].includes(label);
      setPicked(update(picked, i, has ? picked[i].filter((l) => l !== label) : [...picked[i], label]));
    } else {
      setPicked(update(picked, i, [label]));
      setOwnOn(update(ownOn, i, false));
    }
  }
  function toggleOwn(i: number) {
    if (questions[i].multiSelect) {
      setOwnOn(update(ownOn, i, !ownOn[i]));
    } else {
      setOwnOn(update(ownOn, i, true));
      setPicked(update(picked, i, []));
    }
  }

  async function decide(decision: 'allow' | 'deny') {
    setSending(true);
    setError('');
    try {
      if (decision === 'allow') {
        const answers = Object.fromEntries(questions.map((q, i) => [q.question, answerFor(i)]));
        await props.onDecide('allow', false, undefined, answers);
      } else {
        await props.onDecide('deny', false, comment.trim() || undefined);
      }
    } catch (err) {
      setError(decideError(err));
      setSending(false);
    }
  }

  const disabled = sending || props.offline;
  const agentName = props.agent?.name ?? 'агента';

  return (
    <section class="perm perm--ask" aria-label={perm.title} aria-live="polite">
      <div class="perm__top">
        <span class="perm__label perm__label--ask">
          <Icon name="agent" size={16} />
          {questions.length > 1 ? 'Вопросы' : 'Вопрос'}
        </span>
        {props.total > 1 && (
          <span class="perm__count">
            {props.index + 1} из {props.total}
          </span>
        )}
      </div>

      {!skipping && (
        <>
          <div class="ask">
            {questions.map((q, i) => (
              <fieldset class="ask__q" key={q.question}>
                <legend class="ask__legend">
                  {q.header && <span class="ask__chip">{q.header}</span>}
                  <span class="ask__text">{q.question}</span>
                </legend>
                {q.multiSelect && <p class="perm__note">Можно выбрать несколько</p>}
                <div class="choice-list" role={q.multiSelect ? 'group' : 'radiogroup'} aria-label={q.question}>
                  {q.options.map((o) => {
                    const on = picked[i].includes(o.label);
                    return (
                      <button
                        type="button"
                        role={q.multiSelect ? 'checkbox' : 'radio'}
                        aria-checked={on}
                        class={`choice choice--compact${on ? ' choice--on' : ''}`}
                        disabled={sending}
                        onClick={() => pick(i, o.label)}
                      >
                        <span class={`choice__radio${q.multiSelect ? ' choice__radio--check' : ''}`} aria-hidden="true" />
                        <span class="choice__body">
                          <span class="choice__title">{o.label}</span>
                          {o.description && <span class="choice__hint">{o.description}</span>}
                        </span>
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    role={q.multiSelect ? 'checkbox' : 'radio'}
                    aria-checked={ownOn[i]}
                    class={`choice choice--compact${ownOn[i] ? ' choice--on' : ''}`}
                    disabled={sending}
                    onClick={() => toggleOwn(i)}
                  >
                    <span class={`choice__radio${q.multiSelect ? ' choice__radio--check' : ''}`} aria-hidden="true" />
                    <span class="choice__body">
                      <span class="choice__title">Свой ответ</span>
                    </span>
                  </button>
                </div>
                {ownOn[i] && (
                  <textarea
                    class="input"
                    rows={2}
                    maxLength={2000}
                    placeholder="Напишите ответ"
                    aria-label={`Свой ответ: ${q.question}`}
                    value={own[i]}
                    onInput={(e) => setOwn(update(own, i, (e.target as HTMLTextAreaElement).value))}
                  />
                )}
              </fieldset>
            ))}
          </div>
          <div class="perm__row">
            <button type="button" class="btn" disabled={sending} onClick={() => setSkipping(true)}>
              Не отвечать
            </button>
            <button type="button" class="btn btn--primary" disabled={disabled || !ready} onClick={() => decide('allow')}>
              {sending ? 'Отправляем…' : 'Ответить'}
            </button>
          </div>
          {!ready && <p class="perm__note">{questions.length > 1 ? 'Ответьте на каждый вопрос' : 'Выберите вариант или напишите свой ответ'}</p>}
        </>
      )}

      {skipping && (
        <>
          <p class="perm__question">Не отвечать на {questions.length > 1 ? 'вопросы' : 'вопрос'}?</p>
          <label class="field">
            <span class="field__label">Комментарий для {agentName} (необязательно)</span>
            <textarea
              class="input"
              rows={2}
              placeholder="Реши сам: …"
              value={comment}
              onInput={(e) => setComment((e.target as HTMLTextAreaElement).value)}
            />
          </label>
          <div class="perm__row">
            <button type="button" class="btn" disabled={sending} onClick={() => setSkipping(false)}>
              Назад
            </button>
            <button type="button" class="btn btn--danger" disabled={disabled} onClick={() => decide('deny')}>
              {sending ? 'Отправляем…' : 'Не отвечать'}
            </button>
          </div>
        </>
      )}

      {props.offline && <p class="perm__note">Дождитесь связи с компьютером.</p>}
      {error && (
        <p class="form-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

/**
 * Карточка разрешения. По умолчанию первое нажатие не отправляет решение:
 * «Разрешить» → подтверждение с той же командой → «Подтвердить разрешение»
 * в другом ряду (DESIGN.md → «Карточка разрешения»). Для команд терминала
 * проект может выключить второй шаг и обязательную прокрутку (CommandSettings).
 */
function ApprovalCard(props: CardProps) {
  const { perm } = props;
  const command = /^(Shell|Bash|PowerShell)$/i.test(perm.toolName);
  const double = !command || props.confirmations?.double !== false;
  const scroll = !command || props.confirmations?.scroll !== false;
  const [step, setStep] = useState<Step>('start');
  const [comment, setComment] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState('');
  const [readToEnd, setReadToEnd] = useState(true);
  const detailRef = useRef<HTMLPreElement>(null);

  // Длинную команду на шаге подтверждения нужно дочитать до конца.
  useLayoutEffect(() => {
    if (!scroll || step !== (double ? 'confirm' : 'start')) return;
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
  }, [step, perm.requestId, double, scroll]);

  useEffect(() => {
    if (props.offline) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void props.onCheck().catch(() => {});
    }, 10000);
    return () => window.clearInterval(timer);
  }, [perm.requestId, props.offline]);

  async function checkStatus() {
    setChecking(true);
    setNotice('');
    try {
      if (await props.onCheck()) setNotice('Сервер всё ещё ждёт решения.');
    } catch {
      setNotice('Не удалось проверить статус. Попробуйте ещё раз.');
    } finally {
      setChecking(false);
    }
  }

  async function decide(decision: 'allow' | 'deny', always = false) {
    setSending(true);
    setError('');
    try {
      await props.onDecide(decision, always, decision === 'deny' ? comment.trim() || undefined : undefined);
    } catch (err) {
      setError('Не удалось подтвердить доставку решения. Проверьте статус запроса.');
      setSending(false);
    }
  }

  const disabled = sending || props.offline;
  const needsScroll = scroll && !readToEnd;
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
          {!double && needsScroll && <p class="perm__note">Прокрутите, чтобы прочитать всю команду</p>}
          <div class="perm__row">
            <button type="button" class="btn btn--danger" disabled={disabled} onClick={() => setStep('deny')}>
              Запретить
            </button>
            <button type="button" class="btn btn--primary" disabled={disabled || (!double && needsScroll)}
              onClick={() => double ? setStep('confirm') : void decide('allow')}>
              {double ? 'Разрешить' : 'Разрешить один раз'}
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
          {needsScroll && <p class="perm__note">Прокрутите, чтобы прочитать всю команду</p>}
          <button type="button" class="btn btn--block" disabled={sending} onClick={() => setStep('start')}>
            Назад
          </button>
          <button
            type="button"
            class="btn btn--primary btn--block"
            disabled={disabled || needsScroll}
            aria-disabled={needsScroll}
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

      {/* Карточка сама проверяет статус раз в 10 секунд. Кнопка нужна, когда решение не удалось отправить. */}
      {(error || notice) && (
        <button type="button" class="btn btn--ghost btn--small" disabled={checking || props.offline} onClick={checkStatus}>
          {checking ? 'Проверяем…' : 'Проверить статус'}
        </button>
      )}
      {notice && <p class="perm__note">{notice}</p>}
      {props.offline && <p class="perm__note">Дождитесь связи с компьютером.</p>}
      {error && (
        <p class="form-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
