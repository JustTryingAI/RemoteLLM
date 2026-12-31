import type { AskQuestion } from '../../engine.js';
import { t, textsOf, type Lang, type Text } from '../../i18n/index.js';
import type { Entry } from '../../store.js';

const PREVIEW_MAX = 1500;
const SUMMARY_MAX = 300;

type Block = { type?: unknown; [key: string]: unknown };

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + '…' : text;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

/**
 * Вопросы из входа AskUserQuestion. Если формат незнакомый (SDK поменялся), undefined —
 * тогда это покажется обычным запросом разрешения, а не карточкой с вариантами.
 */
export function askQuestions(input: Record<string, unknown>): AskQuestion[] | undefined {
  if (!Array.isArray(input.questions) || !input.questions.length) return undefined;
  const out: AskQuestion[] = [];
  for (const raw of input.questions) {
    const q = (raw ?? {}) as Record<string, unknown>;
    const question = str(q.question)?.trim();
    if (!question || !Array.isArray(q.options) || !q.options.length) return undefined;
    const options: AskQuestion['options'] = [];
    for (const rawOption of q.options) {
      const o = (rawOption ?? {}) as Record<string, unknown>;
      const label = str(o.label)?.trim();
      if (!label) return undefined;
      options.push({ label, description: str(o.description) ?? '' });
    }
    out.push({ question, header: str(q.header) ?? '', options, multiSelect: q.multiSelect === true });
  }
  return out;
}

/** Короткое описание вызова инструмента для списка и запроса разрешения. */
export function summarizeTool(name: string, input: Record<string, unknown>): string {
  if (name === 'AskUserQuestion') {
    const questions = askQuestions(input);
    if (questions) return clip(questions.map((q) => q.question).join(' · '), SUMMARY_MAX);
  }
  const pick =
    (name === 'SendMessage' ? str(input.summary) : undefined) ??
    str(input.command) ??
    str(input.file_path) ??
    str(input.notebook_path) ??
    str(input.url) ??
    str(input.query) ??
    str(input.pattern) ??
    str(input.description) ??
    str(input.prompt);
  if (pick) return clip(pick, SUMMARY_MAX);
  try {
    return clip(JSON.stringify(input), SUMMARY_MAX);
  } catch {
    return name;
  }
}

const DETAIL_MAX = 4000;

function lines(text: string, prefix: string): string {
  return text
    .split('\n')
    .map((l) => prefix + l)
    .join('\n');
}

/**
 * Что показать в запросе разрешения: не только путь, но и что именно будет сделано —
 * текст нового файла, правку «было/стало», команду с пояснением Claude.
 */
export function permissionDetail(name: string, input: Record<string, unknown>, description?: string): Text {
  const summary = summarizeTool(name, input);
  const parts: (string | ((lang: Lang) => string))[] = [summary];
  const content = typeof input.content === 'string' ? input.content : undefined;
  const oldText = typeof input.old_string === 'string' ? input.old_string : undefined;
  const newText = typeof input.new_string === 'string' ? input.new_string : undefined;
  if (content !== undefined && str(input.file_path)) {
    parts.push(content ? clip(content, DETAIL_MAX) : (lang) => t(lang, 'emptyFile'));
  } else if (oldText !== undefined && newText !== undefined) {
    parts.push(clip(`${lines(oldText, '- ')}\n${lines(newText, '+ ')}`, DETAIL_MAX));
  } else if (Array.isArray(input.edits)) {
    const n = input.edits.length;
    parts.push((lang) => t(lang, 'fileEdits', { n }));
  }
  const note = description?.trim();
  if (note && !parts.some((p) => typeof p === 'string' && p.includes(note))) parts.push(note);
  // Целиком на каждом языке, только если есть переведённая часть: diff дублировать незачем.
  if (parts.every((p) => typeof p === 'string')) return (parts as string[]).join('\n\n');
  return textsOf((lang) => parts.map((p) => (typeof p === 'string' ? p : p(lang))).join('\n\n'));
}

function blocks(content: unknown): Block[] {
  return Array.isArray(content) ? (content.filter((b) => b && typeof b === 'object') as Block[]) : [];
}

/** Сохраняет картинку из блока сообщения и возвращает её id (или undefined). */
export type SaveImage = (block: unknown) => string | undefined;

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  return blocks(content)
    .map((b) => (b.type === 'text' ? String(b.text ?? '') : ''))
    .filter(Boolean)
    .join('\n');
}

function imagesOf(content: unknown, save?: SaveImage): string[] {
  if (!save) return [];
  return blocks(content)
    .filter((b) => b.type === 'image')
    .map((b) => save(b))
    .filter((id): id is string => !!id);
}

/**
 * Ответ Claude: текст и вызовы инструментов. Размышления (thinking) не показываем.
 * Но реплики по ходу работы, в том числе ответы на уточнения, Claude тоже присылает блоками thinking.
 * SDK перечисляет их номера в narration_block_indexes — это слова человеку, показываем как текст.
 */
export function assistantEntries(content: unknown, narration: readonly number[] = []): Entry[] {
  const out: Entry[] = [];
  for (const [i, b] of blocks(content).entries()) {
    if (b.type === 'text' && str(b.text)?.trim()) {
      out.push({ kind: 'assistant', text: String(b.text) });
    } else if (b.type === 'thinking' && narration.includes(i) && str(b.thinking)?.trim()) {
      out.push({ kind: 'assistant', text: String(b.thinking).trim() });
    } else if (b.type === 'tool_use') {
      const input = (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown>;
      const name = String(b.name ?? 'tool');
      out.push({ kind: 'tool_use', toolUseId: String(b.id ?? ''), name, summary: summarizeTool(name, input) });
    }
  }
  return out;
}

/** Последний отчёт субагент отдаёт инструментом SubagentHandback. Для человека это обычный ответ. */
const report = (b: Block) => (b.type === 'tool_use' && b.name === 'SubagentHandback' ? str((b.input as { message?: unknown } | null)?.message) : undefined);

export function subagentEntries(content: unknown, narration?: readonly number[]): Entry[] {
  const list = blocks(content).map((b) => {
    const text = report(b);
    return text ? { type: 'text', text } : b;
  });
  return assistantEntries(list, narration);
}

/** Результаты инструментов, которые приходят в сообщениях с ролью user. */
export function toolResultEntries(content: unknown, save?: SaveImage): Entry[] {
  const out: Entry[] = [];
  for (const b of blocks(content)) {
    if (b.type !== 'tool_result') continue;
    const images = imagesOf(b.content, save);
    out.push({
      kind: 'tool_result',
      toolUseId: String(b.tool_use_id ?? ''),
      isError: b.is_error === true,
      preview: clip(toolResultText(b.content), PREVIEW_MAX),
      ...(images.length ? { images } : {}),
    });
  }
  return out;
}

/** Служебные вставки Claude Code в сообщениях пользователя — их в истории не показываем. */
function isInternalText(text: string): boolean {
  const t = text.trimStart();
  return (
    t.startsWith('<system-reminder>') ||
    t.startsWith('<command-') ||
    t.startsWith('<local-command-') ||
    t.startsWith('Caveat: The messages below')
  );
}

/** История существующей сессии (для импорта) → записи чата. */
export function historyEntries(type: string, message: unknown, save?: SaveImage): Entry[] {
  const msg = (message && typeof message === 'object' ? message : {}) as { content?: unknown };
  if (type === 'assistant') {
    // В сохранённой истории пометок SDK нет. Текст есть только у реплик, у размышлений он пустой.
    return subagentEntries(msg.content, blocks(msg.content).map((_, i) => i));
  }
  if (type !== 'user') return [];
  if (typeof msg.content === 'string') {
    return isInternalText(msg.content) ? [] : [{ kind: 'user', text: msg.content }];
  }
  const texts = blocks(msg.content)
    .filter((b) => b.type === 'text' && typeof b.text === 'string' && !isInternalText(b.text))
    .map((b) => String(b.text));
  const images = imagesOf(msg.content, save);
  const out: Entry[] =
    texts.length || images.length ? [{ kind: 'user', text: texts.join('\n'), ...(images.length ? { images } : {}) }] : [];
  return out.concat(toolResultEntries(msg.content, save));
}
