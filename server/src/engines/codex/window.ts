import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

type Limits = {
  slug: string;
  context_window?: number;
  max_context_window?: number;
  effective_context_window_percent?: number;
  auto_compact_token_limit?: number;
};
export type WindowConfig = {
  model_context_window?: number;
  model_auto_compact_token_limit?: number;
  model_auto_compact_token_limit_scope?: string;
};

export async function windowModels(): Promise<Limits[]> {
  try {
    const file = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'models_cache.json');
    const data = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(data.models)) return [];
    return data.models.map((m: Limits) => ({
      slug: m.slug, context_window: m.context_window, max_context_window: m.max_context_window,
      effective_context_window_percent: m.effective_context_window_percent,
      auto_compact_token_limit: m.auto_compact_token_limit,
    }));
  } catch { return []; }
}

/** Codex CLI 0.177.4, ModelInfo::auto_compact_token_limit. В уведомлении есть только доступное окно. */
export function compactAt(available: number, model?: Limits, config?: WindowConfig): number | undefined {
  if (!model || !config || (config.model_auto_compact_token_limit_scope ?? 'total') !== 'total') return;
  const percent = model.effective_context_window_percent;
  const requested = config.model_context_window ?? model.context_window ?? model.max_context_window;
  if (!percent || !requested || percent > 100 || percent <= 0) return;
  const raw = Math.min(requested, model.max_context_window ?? requested);
  // При расхождении локального каталога с фактическим окном оценка ненадёжна.
  if (!Number.isSafeInteger(raw) || Math.floor(raw * percent / 100) !== available) return;
  const cap = Math.floor(raw * 9 / 10);
  const limit = Math.min(cap, config.model_auto_compact_token_limit ?? model.auto_compact_token_limit ?? cap);
  return Number.isSafeInteger(limit) && limit > 0 && limit <= available ? limit : undefined;
}
