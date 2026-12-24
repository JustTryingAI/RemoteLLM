import { createHash } from 'node:crypto';
import type { Query, SDKHookResponseMessage, SDKHookStartedMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ProjectHook } from '../../engine.js';
import { HttpError } from '../../errors.js';
import type { Entry, HookDetails } from '../../store.js';

/** Строка из списка /hooks. Метод SDK есть, но в его типах не описан, поэтому описываем то, что читаем. */
type Listed = {
  event: string; matcher: string; source: string; sourceLabel: string; pluginName?: string;
  type: string; displayText: string; commandText: string; condition?: string; timeout?: number;
  statusMessage?: string; runsOnce?: boolean; runsInBackground?: boolean; disabled?: true;
};

const FILES: Record<string, string> = {
  projectSettings: '.claude/settings.json',
  localSettings: '.claude/settings.local.json',
  userSettings: '~/.claude/settings.json',
};

/** PreToolUse → preToolUse: так события называет Codex, и подписи в приложении общие. */
const eventId = (name: string) => name.slice(0, 1).toLowerCase() + name.slice(1);

/** Выключены ли хуки в самих файлах настроек. Метод SDK есть, но в его типах не описан. */
export async function hooksOffInFiles(q: Query): Promise<boolean> {
  type Source = { source: string; settings?: { disableAllHooks?: boolean } };
  const api = q as Query & { getSettings?: () => Promise<{ sources: Source[] }> };
  if (!api.getSettings) throw new HttpError(409, 'hooksUnsupported');
  // Источники идут от общего к частному, действует последнее заданное значение. flagSettings — наш выключатель.
  return (await api.getSettings()).sources.reduce(
    (off, s) => (s.source === 'flagSettings' ? off : s.settings?.disableAllHooks ?? off), false);
}

/**
 * Хуки, которые Claude Code запустит в этой папке, — в порядке его собственного меню /hooks.
 * Процесс для списка запущен с выключенными хуками, поэтому выключенное в файлах узнаём отдельно.
 */
export async function listHooks(q: Query): Promise<ProjectHook[]> {
  const api = q as Query & { getHooksListing?: () => Promise<{ hooks: Listed[] }> };
  if (!api.getHooksListing) throw new HttpError(409, 'hooksUnsupported');
  const off = await hooksOffInFiles(q);
  await q.applyFlagSettings({ disableAllHooks: false });
  return (await api.getHooksListing()).hooks.map((h, i) => {
    const manifest = {
      eventName: h.event, matcher: h.matcher || undefined, type: h.type, command: h.commandText, if: h.condition,
      timeoutSec: h.timeout, async: h.runsInBackground, once: h.runsOnce, statusMessage: h.statusMessage,
    };
    return {
      key: `${i}:${h.source}:${h.event}`,
      hash: 'sha256:' + createHash('sha256').update(JSON.stringify(manifest)).digest('hex'),
      title: h.displayText.replaceAll('${CLAUDE_PROJECT_DIR}/', ''),
      event: eventId(h.event),
      command: h.commandText,
      matcher: h.matcher || undefined,
      enabled: !off && !h.disabled,
      trusted: !off && !h.disabled,
      source: FILES[h.source] ?? h.pluginName ?? h.sourceLabel,
      manifest,
    };
  });
}

// Для этих событий обычный вывод хука Claude добавляет в контекст.
const OUTPUT_IS_CONTEXT = new Set(['SessionStart', 'UserPromptSubmit', 'UserPromptExpansion']);
// После действия код 2 ничего не отменяет: Claude только получает замечание.
const TOO_LATE_TO_BLOCK = /^(Post|Notification|Session|Setup|SubagentStart|PermissionDenied|StopFailure)/;

function json(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Чем закончился хук. Сам вывод не храним: в нём может быть что угодно, для ленты хватает счётчиков. */
export function hookOutcome(msg: Pick<SDKHookResponseMessage, 'hook_event' | 'stdout' | 'stderr' | 'exit_code' | 'outcome'>) {
  const out = json(msg.stdout);
  const own = (out?.hookSpecificOutput ?? {}) as Record<string, unknown>;
  const refused = msg.exit_code === 2 || out?.decision === 'block' || own.permissionDecision === 'deny';
  // Отказ после группы инструментов останавливает агента, как и continue: false.
  const stops = out?.continue === false || (refused && msg.hook_event === 'PostToolBatch');
  const status = msg.outcome === 'cancelled' || stops ? 'stopped' as const
    : refused && !TOO_LATE_TO_BLOCK.test(msg.hook_event) ? 'blocked' as const
      : msg.outcome === 'error' && !refused ? 'failed' as const : 'completed' as const;
  const counts: NonNullable<HookDetails['counts']> = {};
  if (out ? own.additionalContext : OUTPUT_IS_CONTEXT.has(msg.hook_event) && msg.stdout.trim()) counts.context = 1;
  if (out?.systemMessage) counts.warning = 1;
  if (stops) counts.stop = 1;
  if (out?.reason || own.permissionDecisionReason || (refused && msg.stderr.trim())) counts.feedback = 1;
  if (status === 'failed' && msg.stderr.trim()) counts.error = 1;
  return { status, counts };
}

/** События запуска хуков одной сессии → записи ленты. */
export class HookRuns {
  private readonly started = new Map<string, number>();

  entry(msg: SDKHookStartedMessage | SDKHookResponseMessage): Entry {
    const now = Date.now();
    const base = { kind: 'hook' as const, runId: msg.hook_id, event: eventId(msg.hook_event), title: msg.hook_name.slice(0, 200) };
    if (msg.subtype === 'hook_started') {
      this.started.set(msg.hook_id, now);
      return { ...base, status: 'running', details: { startedAt: now } };
    }
    const startedAt = this.started.get(msg.hook_id);
    this.started.delete(msg.hook_id);
    const { status, counts } = hookOutcome(msg);
    return {
      ...base, status, details: { ...(startedAt ? { startedAt } : {}), completedAt: now, counts },
      ...(startedAt ? { durationMs: now - startedAt } : {}),
    };
  }
}
