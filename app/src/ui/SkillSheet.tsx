import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api } from '../api';
import { t } from '../i18n';
import { Icon, Sheet } from './common';
import './skills.css';

type Skills = Awaited<ReturnType<typeof api.skills>>;

function SkillRow({ command, description, disabled, onPick }: {
  command: string; description: string; disabled: boolean; onPick: (command: string) => void;
}) {
  const copy = useRef<HTMLSpanElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [height, setHeight] = useState(0);
  const long = height > 0;
  useLayoutEffect(() => {
    const el = copy.current!;
    const measure = () => setHeight(el.scrollHeight > 2 * parseFloat(getComputedStyle(el).lineHeight) + 1 ? el.scrollHeight : 0);
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [description]);

  return (
    <div class="skill-row" data-expanded={long && expanded}>
      <button type="button" class="skill-run" disabled={disabled} onClick={() => onPick(command)}>
        <span class="skill-name"><b>{command[0]}</b>{command.slice(1)}<Icon name="send" size={18} /></span>
        <span class="skill-copy" style={{ maxHeight: expanded && long ? height + 'px' : undefined }}>
          <span ref={copy}>{description}</span>
        </span>
      </button>
      {long && (
        <button type="button" class="skill-toggle" aria-label={t(expanded ? 'skills.less' : 'skills.more') + ' ' + command} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {t(expanded ? 'skills.less' : 'skills.more')}<Icon name="down" size={16} />
        </button>
      )}
    </div>
  );
}

export function SkillSheet({ chatId, engine, disabled, onPick, onClose }: {
  chatId: string; engine: string; disabled: boolean; onPick: (command: string) => void; onClose: () => void;
}) {
  const [skills, setSkills] = useState<Skills | null>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let closed = false;
    setSkills(undefined);
    api.skills(chatId).then(list => {
      if (!closed) setSkills(list);
    }, () => {
      if (!closed) setSkills(null);
    });
    return () => { closed = true; };
  }, [chatId, attempt]);

  return (
    <Sheet title={t('skills.title')} onClose={onClose}>
      {skills === null ? (
        <div>
          <p role="alert" class="form-error">{t('skills.failed')}</p>
          <button type="button" class="btn" onClick={() => setAttempt(attempt + 1)}>{t('skills.retry')}</button>
        </div>
      ) : !skills || !skills.length ? (
        <p class="sheet__note" role="status">{t(skills ? 'skills.empty' : 'skills.loading')}</p>
      ) : (
        <div class="menu skill-list">
          <p class="sheet__note">{t('skills.hint')}</p>
          {skills.map(({ name, description }) => (
            <SkillRow key={name} command={(engine === 'codex' ? '$' : '/') + name}
              description={description} disabled={disabled} onPick={onPick} />
          ))}
        </div>
      )}
    </Sheet>
  );
}
