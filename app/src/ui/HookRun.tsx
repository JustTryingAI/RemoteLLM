import { locale, t } from '../i18n';
import type { HookDetails, StoredEntry } from '../types';
import './hookRun.css';

type Hook = Extract<StoredEntry, { kind: 'hook' }>;
const events = new Map([
  ['preModelRequest', t('hookRun.evPreModelRequest')], ['postModelRequest', t('hookRun.evPostModelRequest')],
  ['preToolUse', t('hookRun.evPreToolUse')], ['postToolUse', t('hookRun.evPostToolUse')],
  ['permissionRequest', t('hookRun.evPermissionRequest')], ['userPromptSubmit', t('hookRun.evUserPromptSubmit')],
  ['preCompact', t('hookRun.evPreCompact')], ['postCompact', t('hookRun.evPostCompact')],
  ['sessionStart', t('hookRun.evSessionStart')], ['sessionEnd', t('hookRun.evSessionEnd')],
  ['subagentStart', t('hookRun.evSubagentStart')], ['subagentStop', t('hookRun.evSubagentStop')],
  ['stop', t('hookRun.evStop')], ['interrupt', t('hookRun.evInterrupt')],
  ['postToolUseFailure', t('hookRun.evPostToolUseFailure')], ['postToolBatch', t('hookRun.evPostToolBatch')],
  ['permissionDenied', t('hookRun.evPermissionDenied')], ['notification', t('hookRun.evNotification')],
  ['stopFailure', t('hookRun.evStopFailure')],
]);
const statuses = {
  running: t('hookRun.running'), completed: t('hookRun.completed'), failed: t('hookRun.failed'),
  blocked: t('hookRun.blocked'), stopped: t('hookRun.stopped'),
};
const handlers = {
  command: t('hookRun.handlerCommand'), mcpTool: t('hookRun.handlerMcpTool'),
  prompt: t('hookRun.handlerPrompt'), agent: t('hookRun.handlerAgent'),
};
const modes = { sync: t('hookRun.modeSync'), async: t('hookRun.modeAsync') };
const scopes = { turn: t('hookRun.scopeTurn'), thread: t('hookRun.scopeThread') };
const sources = {
  system: t('hookRun.srcSystem'), user: t('hookRun.srcUser'), project: t('hookRun.srcProject'), mdm: t('hookRun.srcMdm'),
  sessionFlags: t('hookRun.srcSessionFlags'), plugin: t('hookRun.srcPlugin'), cloudRequirements: t('hookRun.srcCloudRequirements'),
  cloudManagedConfig: t('hookRun.srcCloudManagedConfig'), legacyManagedConfigFile: t('hookRun.srcLegacyManagedConfigFile'),
  legacyManagedConfigMdm: t('hookRun.srcLegacyManagedConfigMdm'), unknown: t('hookRun.srcUnknown'),
};
const kinds = {
  error: t('hookRun.msgError'), warning: t('hookRun.msgWarning'), stop: t('hookRun.msgStop'),
  feedback: t('hookRun.msgFeedback'), context: t('hookRun.msgContext'), other: t('hookRun.msgOther'),
};

function Messages({ counts }: Pick<HookDetails, 'counts'>) {
  if (!counts) return <div>{t('hookRun.noMessageInfo')}</div>;
  const rows = (Object.keys(kinds) as Array<keyof typeof kinds>).filter(key => counts[key]);
  if (!rows.length) return <div>{t('hookRun.noMessages')}</div>;
  return <ul>{rows.map(key => <li key={key}>{kinds[key]} · {counts[key]}</li>)}</ul>;
}

const preciseTime = new Intl.DateTimeFormat(locale, {
  hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
});
const time = new Intl.DateTimeFormat(locale, { timeStyle: 'medium' });
function local(value: number | string | undefined) {
  const ms = typeof value === 'string' ? Date.parse(value) : value;
  if (ms == null || !Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return '';
  return typeof value === 'number' && ms % 1000 ? preciseTime.format(ms) : time.format(ms);
}

export function HookRun({ hook, firstAt }: { hook: Hook; firstAt: string }) {
  const d = hook.details;
  const handler = [d?.handler && handlers[d.handler], d?.mode && modes[d.mode]].filter(Boolean).join(' · ');
  const source = [d?.source && sources[d.source], d?.scope && scopes[d.scope]].filter(Boolean).join(' · ');
  const start = local(d?.startedAt);
  const end = local(d?.completedAt);
  const sameSecond = start && start === end && d?.startedAt === d?.completedAt;
  const running = hook.status === 'running';
  return (
    <div class="output hook-run">
      <strong>{events.get(hook.event) ?? t('hookRun.unknownEvent')}</strong>
      <div role="status" class={hook.status === 'failed' || hook.status === 'blocked' ? 'hook-run__error' : ''}>
        {statuses[hook.status]}
      </div>
      {!running && <Messages counts={d?.counts} />}
      <details>
        <summary>{t('hookRun.runData')}</summary>
        <dl>
          <dt>{t('hookRun.event')}</dt><dd><code>{hook.event}</code></dd>
          {handler && <><dt>{t('hookRun.handler')}</dt><dd>{handler}</dd></>}
          {source && <><dt>{t('hookRun.source')}</dt><dd>{source}</dd></>}
          {start && <><dt>{sameSecond ? t('hookRun.time') : t('hookRun.start')}</dt><dd>{start}</dd></>}
          {end && !sameSecond && <><dt>{t('hookRun.end')}</dt><dd>{end}</dd></>}
          {!start && !end && local(firstAt) && <><dt>{t('hookRun.chatRecord')}</dt><dd>{local(firstAt)}</dd></>}
          {hook.status !== 'completed' && hook.durationMs != null &&
            <><dt>{t('hookRun.duration')}</dt><dd>{t('feed.ms', { n: hook.durationMs })}</dd></>}
        </dl>
      </details>
    </div>
  );
}
