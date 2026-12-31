import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Agent, AskQuestion, StoredEntry } from '../types';
import { Icon } from './common';
import { ApiError } from '../api';
import { loc, t } from '../i18n';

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
  // 404 — запрос уже закрыт. Текст ошибки зависит от языка, поэтому смотрим на код; regex — для старых серверов.
  const msg = err instanceof Error ? err.message : String(err);
  const closed = (err instanceof ApiError && err.status === 404) || /не найден|обработан/i.test(msg);
  return closed ? t('permission.closed') : t('permission.sendFailed');
}

/** Кто спрашивает, если это субагент. */
function Asker({ perm }: { perm: PermEntry }) {
  return perm.subagent ? <p class="perm__note">{t('subagents.asks', { title: perm.subagent.title })}</p> : null;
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
  const agentName = props.agent?.name ?? t('permission.agentFallback');

  return (
    <section class="perm perm--ask" aria-label={loc(perm, 'title', perm.title)} aria-live="polite">
      <Asker perm={perm} />
      <div class="perm__top">
        <span class="perm__label perm__label--ask">
          <Icon name="agent" size={16} />
          {questions.length > 1 ? t('permission.questions') : t('permission.question')}
        </span>
        {props.total > 1 && (
          <span class="perm__count">
            {t('permission.count', { i: props.index + 1, total: props.total })}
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
                {q.multiSelect && <p class="perm__note">{t('permission.multi')}</p>}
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
                      <span class="choice__title">{t('permission.ownAnswer')}</span>
                    </span>
                  </button>
                </div>
                {ownOn[i] && (
                  <textarea
                    class="input"
                    rows={2}
                    maxLength={2000}
                    placeholder={t('permission.writeAnswer')}
                    aria-label={t('permission.ownAnswerFor', { question: q.question })}
                    value={own[i]}
                    onInput={(e) => setOwn(update(own, i, (e.target as HTMLTextAreaElement).value))}
                  />
                )}
              </fieldset>
            ))}
          </div>
          <div class="perm__row">
            <button type="button" class="btn" disabled={sending} onClick={() => setSkipping(true)}>
              {t('permission.skip')}
            </button>
            <button type="button" class="btn btn--primary" disabled={disabled || !ready} onClick={() => decide('allow')}>
              {sending ? t('permission.sendingShort') : t('permission.answer')}
            </button>
          </div>
          {!ready && <p class="perm__note">{questions.length > 1 ? t('permission.answerEach') : t('permission.pickOrWrite')}</p>}
        </>
      )}

      {skipping && (
        <>
          <p class="perm__question">{questions.length > 1 ? t('permission.skipQuestions') : t('permission.skipQuestion')}</p>
          <label class="field">
            <span class="field__label">{t('permission.commentFor', { agent: agentName })}</span>
            <textarea
              class="input"
              rows={2}
              placeholder={t('permission.decidePlaceholder')}
              value={comment}
              onInput={(e) => setComment((e.target as HTMLTextAreaElement).value)}
            />
          </label>
          <div class="perm__row">
            <button type="button" class="btn" disabled={sending} onClick={() => setSkipping(false)}>
              {t('common.back')}
            </button>
            <button type="button" class="btn btn--danger" disabled={disabled} onClick={() => decide('deny')}>
              {sending ? t('permission.sendingShort') : t('permission.skip')}
            </button>
          </div>
        </>
      )}

      {props.offline && <p class="perm__note">{t('permission.waitConnection')}</p>}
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
      if (await props.onCheck()) setNotice(t('permission.stillWaiting'));
    } catch {
      setNotice(t('permission.checkFailed'));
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
      setError(t('permission.deliveryFailed'));
      setSending(false);
    }
  }

  const disabled = sending || props.offline;
  const needsScroll = scroll && !readToEnd;
  const detail = (
    <pre class="perm__detail" ref={detailRef} tabIndex={0} aria-label={t('permission.details')}>
      {loc(perm, 'detail', perm.detail)}
    </pre>
  );

  return (
    <section class="perm" aria-label={t('permission.needed')} aria-live="polite">
      <Asker perm={perm} />
      <div class="perm__top">
        <span class="perm__label">
          <Icon name="alert" size={16} />
          {t('permission.needed')}
        </span>
        {props.total > 1 && (
          <span class="perm__count">
            {t('permission.count', { i: props.index + 1, total: props.total })}
          </span>
        )}
      </div>
      <p class="perm__title">{loc(perm, 'title', perm.title)}</p>

      {step === 'start' && (
        <>
          {detail}
          {!double && needsScroll && <p class="perm__note">{t('permission.scrollToRead')}</p>}
          <div class="perm__row">
            <button type="button" class="btn btn--danger" disabled={disabled} onClick={() => setStep('deny')}>
              {t('permission.deny')}
            </button>
            <button type="button" class="btn btn--primary" disabled={disabled || (!double && needsScroll)}
              onClick={() => double ? setStep('confirm') : void decide('allow')}>
              {double ? t('permission.allow') : t('permission.allowOnce')}
            </button>
          </div>
          {perm.canAlways && perm.always && (
            <button type="button" class="btn btn--ghost btn--block" disabled={disabled} onClick={() => setStep('always')}>
              {t('permission.alwaysAllow')}
            </button>
          )}
        </>
      )}

      {step === 'confirm' && (
        <>
          <p class="perm__question">{t('permission.allowOnceQuestion')}</p>
          {detail}
          {needsScroll && <p class="perm__note">{t('permission.scrollToRead')}</p>}
          <button type="button" class="btn btn--block" disabled={sending} onClick={() => setStep('start')}>
            {t('common.back')}
          </button>
          <button
            type="button"
            class="btn btn--primary btn--block"
            disabled={disabled || needsScroll}
            aria-disabled={needsScroll}
            onClick={() => decide('allow')}
          >
            {sending ? t('permission.sendingDecision') : t('permission.confirmAllow')}
          </button>
        </>
      )}

      {step === 'always' && perm.always && (
        <>
          <p class="perm__question">{t('permission.allowByRule')}</p>
          <pre class="perm__detail">{loc(perm, 'always.rule', perm.always.rule)}</pre>
          <p class="perm__rule">{t('permission.whereApplies', { scope: loc(perm, 'always.scope', perm.always.scope) })}</p>
          <p class="perm__note">{t('permission.futureAllowed')}</p>
          <button type="button" class="btn btn--block" disabled={sending} onClick={() => setStep('start')}>
            {t('common.back')}
          </button>
          <button type="button" class="btn btn--primary btn--block" disabled={disabled} onClick={() => decide('allow', true)}>
            {sending ? t('permission.sendingDecision') : t('permission.saveRule')}
          </button>
        </>
      )}

      {step === 'deny' && (
        <>
          {detail}
          {props.agent?.canDenyWithMessage !== false && (
            <label class="field">
              <span class="field__label">{t('permission.commentFor', { agent: props.agent?.name ?? t('permission.agentFallback') })}</span>
              <textarea
                class="input"
                rows={2}
                placeholder={t('permission.denyPlaceholder')}
                value={comment}
                onInput={(e) => setComment((e.target as HTMLTextAreaElement).value)}
              />
            </label>
          )}
          <div class="perm__row">
            <button type="button" class="btn" disabled={sending} onClick={() => setStep('start')}>
              {t('common.back')}
            </button>
            <button type="button" class="btn btn--danger" disabled={disabled} onClick={() => decide('deny')}>
              {sending ? t('permission.sendingShort') : t('permission.deny')}
            </button>
          </div>
        </>
      )}

      {/* Карточка сама проверяет статус раз в 10 секунд. Кнопка нужна, когда решение не удалось отправить. */}
      {(error || notice) && (
        <button type="button" class="btn btn--ghost btn--small" disabled={checking || props.offline} onClick={checkStatus}>
          {checking ? t('permission.checking') : t('permission.checkStatus')}
        </button>
      )}
      {notice && <p class="perm__note">{notice}</p>}
      {props.offline && <p class="perm__note">{t('permission.waitConnection')}</p>}
      {error && (
        <p class="form-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
