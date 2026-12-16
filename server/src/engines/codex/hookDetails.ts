import type { HookDetails } from '../../store.js';

function allowed<T extends string>(value: unknown, choices: readonly T[]): T | undefined {
  return choices.find(choice => choice === value);
}

// Different CLI versions may use seconds or milliseconds since the Unix epoch.
function timestamp(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return;
  const ms = value < 10_000_000_000 ? value * 1000 : value;
  if (ms >= Date.UTC(2000, 0) && ms < Date.UTC(2100, 0)) return ms;
}

// Never retain arbitrary keys, output text, commands, source paths or the CLI hook ID.
export function hookDetails(run: Record<string, unknown>): HookDetails | undefined {
  const details: HookDetails = {};
  const handler = allowed(run.handlerType, ['command', 'mcpTool', 'prompt', 'agent']);
  const mode = allowed(run.executionMode, ['sync', 'async']);
  const scope = allowed(run.scope, ['thread', 'turn']);
  const source = allowed(run.source, [
    'system', 'user', 'project', 'mdm', 'sessionFlags', 'plugin', 'cloudRequirements',
    'cloudManagedConfig', 'legacyManagedConfigFile', 'legacyManagedConfigMdm', 'unknown',
  ]);
  if (handler) details.handler = handler;
  if (mode) details.mode = mode;
  if (scope) details.scope = scope;
  if (source) details.source = source;
  const start = timestamp(run.startedAt);
  const end = timestamp(run.completedAt);
  if (start) details.startedAt = start;
  if (end && run.status !== 'running' && (!start || end >= start)) details.completedAt = end;
  if (run.status !== 'running' && Array.isArray(run.entries)) {
    const counts: NonNullable<HookDetails['counts']> = {};
    for (const entry of run.entries) {
      const kind = allowed(entry?.kind, ['warning', 'stop', 'feedback', 'context', 'error']) ?? 'other';
      counts[kind] = (counts[kind] ?? 0) + 1;
    }
    details.counts = counts;
  }
  return Object.keys(details).length ? details : undefined;
}
