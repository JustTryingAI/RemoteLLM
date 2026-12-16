import { EFFORT_LEVELS, type EngineContext, type ModelView, type PermissionMode, type SessionEvents } from '../../engine.js';

export type Model = {
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  hidden?: boolean;
  serviceTiers?: { id: string }[];
  supportedReasoningEfforts: { reasoningEffort: string }[];
};

export function modelView(m: Model): ModelView {
  return {
    value: m.model,
    displayName: m.displayName || m.model,
    description: m.description || '',
    resolvedModel: m.model,
    ...(m.serviceTiers?.some(tier => tier.id === 'priority') ? { supportsFast: true } : {}),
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
  path?: string;
  savedPath?: string;
  result?: string | { content?: { type: string; data?: string }[] };
  contentItems?: { type: string; imageUrl?: string }[];
  failure?: unknown;
  success?: boolean;
};

function toolDetail(item: Item): string {
  if (item.type === 'imageView') return item.path || 'Просмотр изображения';
  if (item.type === 'imageGeneration') return item.savedPath || 'Генерация изображения';
  if (item.type === 'commandExecution') return [item.cwd, item.command].filter(Boolean).join('\n');
  if (item.type === 'fileChange') return (item.changes ?? []).map((c) => c.path + '\n' + c.diff).join('\n');
  return [item.server, item.tool].filter(Boolean).join(' / ');
}

/** Временные фрагменты живут только в WebSocket. В историю попадает итоговое сообщение. */
export class Items {
  private tools = new Map<string, Item>();
  private completed = new Set<string>();
  private draft?: { id?: string; text: string };

  // После turn/steer Codex может начать другой ответ без item/completed.
  delta(id: string | undefined, text: string): void {
    if (id && this.completed.has(id)) return;
    if (id && this.draft?.id && id !== this.draft.id) this.flushDraft();
    this.draft ??= { id, text: '' };
    this.draft.id ??= id;
    this.draft.text += text;
    this.events.delta(text);
  }

  flushDraft(): void {
    const draft = this.draft;
    this.draft = undefined;
    if (draft?.text.trim()) {
      if (draft.id) this.completed.add(draft.id);
      this.events.entry({ kind: 'assistant', text: '**Ответ прерван**\n\n' + draft.text });
    }
  }

  constructor(private events: SessionEvents, private ctx: EngineContext, private cwd: string) {}

  private images(item: Item): string[] {
    const ids = new Set<string>();
    let remaining = 40 * 1024 * 1024;
    const save = (encoded?: string) => {
      if (!encoded || typeof encoded !== 'string' || encoded.length > remaining || ids.size >= 8) return;
      remaining -= encoded.length;
      const data = encoded.replace(/^data:image\/(?:png|jpeg|gif|webp);base64,/i, '');
      if (!/^[a-zA-Z0-9+/]+={0,2}$/.test(data)) return;
      const id = this.ctx.saveImage(Buffer.from(data, 'base64'));
      if (id) ids.add(id);
    };
    try {
      const file = item.type === 'imageView' ? item.path : item.type === 'imageGeneration' ? item.savedPath : undefined;
      if (file) {
        try {
          const id = this.ctx.saveImageFile?.(this.cwd, file, item.type === 'imageView' ? 'view' : 'generated');
          if (id) ids.add(id);
        } catch { /* Файл уже удалён или лежит вне разрешённых папок. */ }
      }
      if (item.type === 'imageGeneration' && !ids.size && typeof item.result === 'string') save(item.result);
      if (item.type === 'mcpToolCall' && typeof item.result === 'object') {
        for (const part of item.result?.content ?? []) if (part?.type === 'image') save(part.data);
      }
      if (item.type === 'dynamicToolCall') {
        for (const part of item.contentItems ?? []) if (part?.type === 'inputImage') save(part.imageUrl);
      }
    } catch { /* Ошибка превью не прерывает ход. */ }
    return [...ids];
  }

  detail(id: unknown): string {
    const item = this.tools.get(String(id));
    return item ? toolDetail(item) : '';
  }

  update(item: Item, done: boolean): void {
    if (this.completed.has(item.id)) return;
    if (done) this.completed.add(item.id);
    if (item.type === 'agentMessage') {
      if (this.draft?.id && this.draft.id !== item.id) this.flushDraft();
      if (!done) {
        this.draft ??= { id: item.id, text: '' };
        this.draft.id ??= item.id;
      } else if (item.text) {
        this.draft = undefined;
        this.events.entry({ kind: 'assistant', text: item.text });
      } else {
        this.flushDraft();
      }
      return;
    }
    const name = item.type === 'imageView' ? 'ImageView'
      : item.type === 'imageGeneration' ? 'ImageGeneration'
      : item.type === 'dynamicToolCall' ? 'Tool'
      : item.type === 'commandExecution' ? 'Shell'
      : item.type === 'fileChange' ? 'Edit' : item.type === 'mcpToolCall' ? 'MCP' : undefined;
    if (!name) return;
    if (!this.tools.has(item.id)) {
      this.events.entry({ kind: 'tool_use', toolUseId: item.id, name, summary: toolDetail(item).slice(0, 1000) });
    }
    this.tools.set(item.id, item);
    if (done) {
      const failed = ['failed', 'declined', 'cancelled'].includes(item.status ?? '') || !!item.exitCode || !!item.failure || item.success === false;
      const images = failed ? [] : this.images(item);
      const missing = !images.length && (item.type === 'imageView' || item.type === 'imageGeneration');
      this.events.entry({
        kind: 'tool_result', toolUseId: item.id,
        isError: failed,
        ...(images.length ? { images } : {}),
        preview: missing && !failed ? 'Превью недоступно' : (item.aggregatedOutput || item.status || '').slice(0, 2000),
      });
      this.tools.delete(item.id);
    }
  }
}
