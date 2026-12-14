import { EFFORT_LEVELS, type ModelView, type PermissionMode, type SessionEvents } from '../../engine.js';

export type Model = {
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  hidden?: boolean;
  supportedReasoningEfforts: { reasoningEffort: string }[];
};

export function modelView(m: Model): ModelView {
  return {
    value: m.model,
    displayName: m.displayName || m.model,
    description: m.description || '',
    resolvedModel: m.model,
    // Новые уровни CLI не подменяем ближайшими значениями.
    effortLevels: EFFORT_LEVELS.filter((level) => m.supportedReasoningEfforts.some((e) => e.reasoningEffort === level)),
  };
}

export const modes = [
  { id: 'default', title: 'Чтение с запросами', hint: 'Codex читает проект. Для выхода за пределы песочницы требуется ваше согласие.' },
  { id: 'plan', title: 'Только чтение', hint: 'Без записи в проект и без запросов на расширение прав.' },
  { id: 'acceptEdits', title: 'Работа в проекте', hint: 'Codex может менять файлы проекта. Команды вне доверенного списка требуют согласия.' },
] as const;

export function policy(mode: PermissionMode, fullAuto = false, fullAccess = false) {
  if (!modes.some((m) => m.id === mode)) throw new Error(`Режим ${mode} недоступен для Codex`);
  if (fullAuto && fullAccess) {
    return {
      sandbox: 'danger-full-access',
      sandboxPolicy: { type: 'dangerFullAccess' },
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
    };
  }
  const write = fullAuto || mode === 'acceptEdits';
  return {
    sandbox: write ? 'workspace-write' : 'read-only',
    sandboxPolicy: write
      ? { type: 'workspaceWrite', networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true }
      : { type: 'readOnly', networkAccess: false },
    approvalPolicy: fullAuto || mode === 'plan' ? 'never' : write ? 'untrusted' : 'on-request',
    approvalsReviewer: 'user',
  };
}

export type Item = {
  id: string;
  type: string;
  text?: string;
  command?: string;
  cwd?: string;
  aggregatedOutput?: string;
  exitCode?: number | null;
  changes?: { path: string; diff: string }[];
  server?: string;
  tool?: string;
  status?: string;
};

function toolDetail(item: Item): string {
  if (item.type === 'commandExecution') return [item.cwd, item.command].filter(Boolean).join('\n');
  if (item.type === 'fileChange') return (item.changes ?? []).map((c) => c.path + '\n' + c.diff).join('\n');
  return [item.server, item.tool].filter(Boolean).join(' / ');
}

/** Временные фрагменты живут только в WebSocket. В историю попадает итоговое сообщение. */
export class Items {
  private tools = new Map<string, Item>();
  private completed = new Set<string>();

  constructor(private events: SessionEvents) {}

  detail(id: unknown): string {
    const item = this.tools.get(String(id));
    return item ? toolDetail(item) : '';
  }

  update(item: Item, done: boolean): void {
    if (this.completed.has(item.id)) return;
    if (done) this.completed.add(item.id);
    if (item.type === 'agentMessage') {
      if (done && item.text) this.events.entry({ kind: 'assistant', text: item.text });
      return;
    }
    const name = item.type === 'commandExecution' ? 'Shell'
      : item.type === 'fileChange' ? 'Edit' : item.type === 'mcpToolCall' ? 'MCP' : undefined;
    if (!name) return;
    if (!this.tools.has(item.id)) {
      this.events.entry({ kind: 'tool_use', toolUseId: item.id, name, summary: toolDetail(item).slice(0, 1000) });
    }
    this.tools.set(item.id, item);
    if (done) {
      this.events.entry({
        kind: 'tool_result', toolUseId: item.id,
        isError: ['failed', 'declined', 'cancelled'].includes(item.status ?? '') || !!item.exitCode,
        preview: (item.aggregatedOutput || item.status || '').slice(0, 2000),
      });
      this.tools.delete(item.id);
    }
  }
}
