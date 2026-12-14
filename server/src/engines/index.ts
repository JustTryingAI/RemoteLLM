/**
 * Реестр движков. Чтобы подключить свой: реализовать Engine (engine.ts) по образцу
 * engines/claude/ и добавить строку сюда. Какой движок у новых чатов — "engine" в config.json.
 * Свои настройки движок берёт из config (как codexPath у Codex).
 */
import type { Config } from '../config.js';
import type { Engine, EngineContext } from '../engine.js';
import { ClaudeEngine } from './claude/index.js';
import { CodexEngine } from './codex/index.js';
import { launcher } from './codex/rpc.js';

export const ENGINES: Record<string, (ctx: EngineContext, config: Config) => Engine> = {
  claude: (ctx) => new ClaudeEngine(ctx),
  codex: (ctx, config) => new CodexEngine(ctx, launcher(config.codexPath)),
};
