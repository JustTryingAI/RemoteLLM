// Демо-режим (только `npm run dev`, адрес с ?demo): примерные чаты без сервера — чтобы смотреть экраны.
import { loadDemoState } from './store';
import type { Chat, Entry, Project, StoredEntry } from './types';

const now = Date.now();
const ago = (min: number) => new Date(now - min * 60_000).toISOString();

const projects: Project[] = [
  { id: 'space-game', name: 'space-game', path: 'C:\\Projects\\space-game' },
  { id: 'sprite-tool', name: 'sprite-tool', path: 'C:\\Projects\\sprite-tool' },
  { id: 'remotellm', name: 'RemoteLLM', path: 'C:\\Projects\\RemoteLLM' },
];

function chat(id: string, projectId: string, title: string, min: number, patch: Partial<Chat> = {}): Chat {
  return {
    id,
    projectId,
    title,
    sessionId: id,
    started: true,
    permissionMode: 'acceptEdits',
    model: 'claude-opus-5-5',
    apiKeySource: 'none',
    archived: false,
    status: 'idle',
    unread: false,
    createdAt: ago(min + 30),
    updatedAt: ago(min),
    costUsd: 0.42,
    lastSeq: 0,
    live: false,
    pendingPermissions: [],
    ...patch,
  };
}

function feed(startMin: number, list: Entry[]): StoredEntry[] {
  return list.map((e, i) => ({ ...e, seq: i + 1, at: ago(startMin - i * 0.3) }) as StoredEntry);
}

const tool = (id: string, name: string, summary: string, preview = 'ok', isError = false): Entry[] => [
  { kind: 'tool_use', toolUseId: id, name, summary },
  { kind: 'tool_result', toolUseId: id, isError, preview },
];

export function startDemo(): void {
  const chats = [
    chat('gold', 'space-game', 'Баланс золота на 150+ уровнях', 2, {
      status: 'waiting',
      unread: true,
      pendingPermissions: ['perm-1'],
      permissionMode: 'default',
      lastPreview: 'Таблица наград пересчитана',
    }),
    chat('anim', 'space-game', 'Анимации ударов', 0, { status: 'working', unread: true, lastPreview: 'Правлю hit_frames…' }),
    chat('wall', 'space-game', 'Блокировка игрока стеной', 60, {
      unread: true,
      lastPreview: 'Готово: игрок больше не проходит сквозь стену на уровне 3',
    }),
    chat('raven', 'sprite-tool', 'Новый боец: Ворон', 26 * 60, { lastPreview: 'Лист удара 3×3 готов, кадры нарезаны' }),
    chat('web', 'remotellm', 'Сборка веб-версии', 15, { status: 'error', lastPreview: 'Процесс Claude завершился посреди хода' }),
    chat('old', 'space-game', 'Прогресс проекта', 3 * 24 * 60, { archived: true, lastPreview: 'Итоги недели' }),
  ];

  const entries: Record<string, StoredEntry[]> = {
    anim: feed(12, [
      { kind: 'user', text: 'Сделай удар волка быстрее и добавь тряску камеры' },
      { kind: 'assistant', text: 'Посмотрю, как устроены кадры удара у волка.' },
      ...tool('a1', 'Grep', 'hit_frames'),
      ...tool('a2', 'Read', 'C:\\Projects\\space-game\\bosses\\boss_wolf.tres'),
      ...tool('a3', 'Read', 'C:\\Projects\\space-game\\scripts\\combat\\hit.gd'),
      ...tool('a4', 'Edit', 'C:\\Projects\\space-game\\bosses\\boss_wolf.tres'),
      ...tool('a5', 'Edit', 'C:\\Projects\\space-game\\scripts\\camera\\shake.gd'),
      ...tool('a6', 'Bash', 'godot --headless --script tools/check_frames.gd', 'frames ok: 6\nhit window: 0.18s'),
      {
        kind: 'assistant',
        text: 'Сократил `hit_frames` с 9 до 6 и добавил `camera_shake(0.2)` в момент попадания.\n\n| было | стало |\n|---|---|\n| 9 кадров | 6 кадров |\n| 0.30 с | 0.18 с |',
      },
      ...tool('b1', 'Bash', 'godot --headless --export-release Web build/web', 'Exporting… 100%'),
      ...tool('b2', 'Bash', 'python tools/size_report.py build/web', 'index.pck 41.2 MB'),
      { kind: 'tool_use', toolUseId: 'b3', name: 'Bash', summary: 'npx serve build/web -l 8060' },
    ]),
    gold: feed(10, [
      { kind: 'user', text: 'Пересчитай золото и опыт для уровней 150+, вариант 4' },
      ...tool('g1', 'Read', 'C:\\Projects\\space-game\\design\\economy.md'),
      ...tool('g2', 'Edit', 'C:\\Projects\\space-game\\sim\\rewards.json'),
      ...tool('g3', 'Bash', 'python sim/run.py --levels 150-300', 'avg gold/level: 1840 → 2210\nok'),
      ...tool('g4', 'Bash', 'git commit -am "Баланс золота 150+"', '[feature/gold-balance 3f2a1c9]'),
      { kind: 'assistant', text: 'Таблица наград пересчитана, симуляция прошла. Осталось отправить изменения.' },
      { kind: 'tool_use', toolUseId: 'g5', name: 'Bash', summary: 'git push origin feature/gold-balance' },
      {
        kind: 'permission',
        requestId: 'perm-1',
        toolName: 'Bash',
        title: 'Claude хочет использовать Bash',
        detail: 'git push origin feature/gold-balance',
        canAlways: true,
        always: { rule: 'Bash(git push:*)', scope: 'в этом проекте, только на этом компьютере' },
      },
    ]),
    wall: feed(70, [
      { kind: 'user', text: 'Игрок проходит сквозь стену на уровне 3, почини' },
      ...tool('w1', 'Grep', 'collision_layer'),
      ...tool('w2', 'Edit', 'C:\\Projects\\space-game\\valley\\level_03.tscn'),
      ...tool('w3', 'Bash', 'godot --headless --script tools/walk_test.gd', 'FAIL: player at x=812 inside wall', true),
      ...tool('w4', 'Edit', 'C:\\Projects\\space-game\\scripts\\player\\move.gd'),
      ...tool('w5', 'Bash', 'godot --headless --script tools/walk_test.gd', 'PASS: 40/40'),
      {
        kind: 'assistant',
        text: 'Готово: игрок больше не проходит сквозь стену на уровне 3.\n\nПричина — у стены был слой коллизии `2`, а игрок проверял только `1`. Исправил маску в `move.gd`:\n\n```gdscript\ncollision_mask = 1 | 2\n```',
      },
      { kind: 'result', ok: true, subtype: 'success', costUsd: 0.42, durationMs: 102_000, numTurns: 18 },
    ]),
    raven: feed(26 * 60 + 5, [
      { kind: 'user', text: 'Сделай лист удара для Ворона 3×3' },
      ...tool('r1', 'Bash', 'forge anim raven hit --tries 2', 'variant v01 ok\nvariant v02 ok'),
      { kind: 'assistant', text: 'Лист удара 3×3 готов, кадры нарезаны. Лучший — `v02`.' },
      { kind: 'result', ok: true, subtype: 'success', costUsd: 0.31, durationMs: 245_000, numTurns: 7 },
    ]),
    web: feed(20, [
      { kind: 'user', text: 'Собери веб-версию и выложи в build/site' },
      ...tool('x1', 'Bash', 'godot --headless --export-release Web build/web', 'ERROR: export template not found', true),
      { kind: 'error', text: 'Процесс Claude завершился посреди хода.' },
    ]),
  };
  for (const c of chats) c.lastSeq = entries[c.id]?.length ?? 0;

  loadDemoState({
    projects,
    chats: Object.fromEntries(chats.map((c) => [c.id, c])),
    entries,
    streaming: { anim: { text: 'Собираю веб-версию, чтобы проверить удар в браузере' } },
    activity: {},
    demoModels: [
      { value: 'default', displayName: 'Default (recommended)', description: 'Opus 5.5 · For complex work and everyday tasks', resolvedModel: 'claude-opus-5-5', effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { value: 'fable', displayName: 'Fable', description: 'Fable 5.2 · For your toughest challenges', resolvedModel: 'claude-fable-5-2', effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { value: 'sonnet', displayName: 'Sonnet', description: 'Sonnet 5.5 · Most efficient for simpler tasks', resolvedModel: 'claude-sonnet-5-5', effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { value: 'haiku', displayName: 'Haiku', description: 'Haiku 5.5 · Fastest for quick answers', resolvedModel: 'claude-haiku-5-5', effortLevels: [] },
    ],
    demoSessions: [
      { sessionId: 's1', title: 'Прогресс проекта', lastModified: now - (40) * 60_000, chatId: null },
      { sessionId: 's2', title: 'Баланс золота на 150+ уровнях', lastModified: now - (2) * 60_000, chatId: 'gold' },
      { sessionId: 's3', title: 'Почему босс-волк не атакует после стана', lastModified: now - (3 * 60) * 60_000, chatId: null },
      { sessionId: 's4', title: 'Экспорт на Android: подпись и иконки', lastModified: now - (28 * 60) * 60_000, chatId: null },
    ],
  });
}
