/**
 * Реестр движков. Чтобы подключить свой: реализовать Engine (engine.ts) по образцу
 * engines/claude/ и добавить строку сюда. Какой движок у новых чатов — "engine" в config.json.
 */
import type { Engine, EngineContext } from '../engine.js';
import { ClaudeEngine } from './claude/index.js';
import { CodexEngine } from './codex/index.js';

export const ENGINES: Record<string, (ctx: EngineContext) => Engine> = {
  claude: (ctx) => new ClaudeEngine(ctx),
  codex: (ctx) => new CodexEngine(ctx),
};
