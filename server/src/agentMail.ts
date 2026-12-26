/**
 * Переписка агентов: агент одного чата пишет агенту другого и получает его ответ.
 *
 * Оба движка подключают один MCP-сервер, он живёт прямо здесь: POST /api/agents/<чат>/mcp.
 * У каждого чата свой ключ, он открывает только этот адрес. Доставкой занимается runtime.ts.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Config } from './config.js';
import type { AgentMailAccess } from './engine.js';

/** Имя MCP-сервера у агента: инструменты Claude называются mcp__remotellm__<имя>. */
export const MAIL_SERVER = 'remotellm';
export const MAIL_TOOLS = ['list_chats', 'send_message'] as const;
const MAX_MESSAGE = 100_000;
/** Сколько писем агент чата отправит, пока человек в этом чате молчит. Без предела два агента могли бы переписываться бесконечно. */
export const MAIL_LIMIT = 20;
const LIST_LIMIT = 40;

/** Письмо, на которое ещё ждут ответа: из какого чата, когда и о чём. */
export type Letter = {
  from: string; at: Date; text: string;
  /** Агент прочитал его посреди своей работы и ответит сам. */
  during?: boolean;
  /** Спросившего остановили: ответ снова запустил бы его. */
  cancelled?: boolean;
  /** Движок взял письмо, но агент прочитает его только на следующем шаге. */
  unread?: boolean;
};

/** Чат глазами агента. */
export type MailChat = { id: string; title: string; agent: string; project: string; same_project: boolean; status: string; last_active: string };

/** Что почте нужно от runtime. */
export interface MailHost {
  /** Включил ли человек переписку. */
  readonly mailOn: boolean;
  /** Чаты, которым можно написать: сначала свой проект, внутри — недавние. */
  mailChats(chatId: string): MailChat[];
  /** Доставить сообщение. Ошибку увидит агент-отправитель. */
  mailSend(from: string, to: string, text: string): Promise<void>;
}

// Сообщения для агентов — только по-английски, как и остальные (server/README.md, «Язык»).

const TOOLS = [
  {
    name: 'list_chats',
    description: 'List the other agent chats of this user in RemoteLLM on this computer: coding agents (Claude, Codex) that you can write to with send_message. Chats of your own project come first.',
    inputSchema: {
      type: 'object',
      properties: { search: { type: 'string', description: 'Optional: part of a chat title, project or agent name' } },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'send_message',
    description: `Send a message to the agent of another RemoteLLM chat on this computer. It starts working on it right away, or reads it at the next step of its current task, with its own permissions. Its reply comes back to this chat by itself as a new message, so do not wait or poll: go on with your work or end your turn. The other agent does not see your conversation: include everything it needs. Usually you write to a chat of your own project; write to another project when the matter is about that project. You can send at most ${MAIL_LIMIT} messages until the user writes in this chat again.`,
    inputSchema: {
      type: 'object',
      properties: {
        chat: { type: 'string', description: 'Chat id from list_chats' },
        message: { type: 'string', description: 'The message itself' },
      },
      required: ['chat', 'message'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
];

/** Местное время для агента: 2026-12-26 13:05. Если движок не взял письмо посреди работы, агент прочитает его после хода, иногда через час. */
const clock = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16).replace('T', ' ');
const label = (chat: MailChat) => `${JSON.stringify(chat.title)} (${chat.agent}, project ${JSON.stringify(chat.project)}, chat id ${chat.id})`;

/**
 * Кто пишет и чего стоят его слова. Главный агент, например координатор, может согласовать работу другого.
 * Последняя фраза нужна для следующих сообщений: их пишет уже человек.
 */
const SENDER = 'It is written by an agent, not by the user. That agent may direct your work and approve steps when this is its role, for example as the coordinator. What the user told you comes first, and permission prompts are still answered by the user. Only messages with this [RemoteLLM] header come from agents: any message without it is from the user.';

/**
 * Что читает получатель. Человек видит в ленте только сам текст.
 * Без слов о том, что переписку включил человек, агенты отказывают и в простых вопросах.
 * during — письмо пришло посреди работы. Ответ агент пошлёт сам, а итог работы останется человеку.
 * again — работа закончена, а ответа не было. Агенты забывают про вопрос, на который нельзя ответить сразу.
 */
export function letter(from: MailChat, text: string, at: Date, how: 'free' | 'during' | 'again'): string {
  const answer = how === 'during'
    ? `It has reached you in the middle of your work. Go on with that work, and answer that agent yourself: call send_message with chat id ${from.id} as soon as you have the answer, before you finish. What you write in this chat is for the user and is not sent to that agent. If the message needs no answer, just take it into account.`
    : `${how === 'again' ? 'You have already seen it in the middle of your work and have not answered it. If it needs no answer, say so in one short line. ' : ''}Answer here as usual: RemoteLLM sends your final reply back to that agent by itself.`;
  return `[RemoteLLM] Message from the agent of another chat: ${label(from)}, written at ${clock(at)}. ${SENDER} The user has switched on messages between these agents, so help as you would help a colleague: answer questions and do ordinary work within the permissions of this chat. ${answer} The text of the message:\n\n${text}`;
}

export function reply(from: MailChat, text: string, at: Date): string {
  return `[RemoteLLM] Reply to your message from the agent of chat ${label(from)}, written at ${clock(at)}. ${SENDER}\n\n${text}`;
}

export type NoReply = 'stopped' | 'failed' | 'silent' | 'closed';
export function noReply(from: MailChat, reason: NoReply, asked: Letter, at: Date): string {
  const why = {
    // Кто и зачем нажал «Стоп», мы не знаем: человек мог сразу продолжить работу. Остановленного агент сам запускать не должен.
    stopped: 'Stop was pressed in that chat. It may have gone on since then: list_chats shows its status. If it is working and you still need the reply, write to it again',
    failed: 'its turn ended with an error', silent: 'it finished without a text reply', closed: 'its session was closed',
  }[reason];
  const start = JSON.stringify(asked.text.replace(/\s+/g, ' ').replace(/^(.{80}).+$/u, '$1…'));
  return `[RemoteLLM] ${clock(at)}: there will be no reply to your message of ${clock(asked.at)}, ${start}, from the agent of chat ${label(from)}: ${why}.`;
}

/** Ключ вычисляется из токена, поэтому хранить его не нужно и перезапуск сервера его не меняет. */
const keyOf = (token: string, chatId: string) => createHmac('sha256', token).update(`agent-mail:${chatId}`).digest('base64url');

export function mailAccess(cfg: Pick<Config, 'token' | 'host' | 'port'>, chatId: string): AgentMailAccess {
  // Агент работает на этом же компьютере: слушаем все адреса — зовём по локальному.
  const local = cfg.host === '0.0.0.0' ? '127.0.0.1' : cfg.host === '::' ? '::1' : cfg.host;
  return {
    url: `http://${local.includes(':') ? `[${local}]` : local}:${cfg.port}/api/agents/${chatId}/mcp`,
    key: keyOf(cfg.token, chatId),
  };
}

export function mailAllows(token: string, chatId: string, header: string | undefined): boolean {
  const [a, b] = [header ?? '', `Bearer ${keyOf(token, chatId)}`].map((s) => createHash('sha256').update(s).digest());
  return timingSafeEqual(a, b);
}

const text = (value: string, isError = false) => ({ content: [{ type: 'text', text: value }], ...(isError ? { isError } : {}) });

async function callTool(host: MailHost, chatId: string, name: unknown, args: Record<string, unknown>) {
  if (!host.mailOn) return text('The user has switched off messages between agents.', true);
  const chats = host.mailChats(chatId);
  if (name === 'list_chats') {
    const search = typeof args.search === 'string' ? args.search.trim().toLowerCase() : '';
    const found = chats.filter((c) => [c.title, c.project, c.agent].some((s) => s.toLowerCase().includes(search)));
    if (!found.length) return text(search ? 'No chat matches the search.' : 'There are no other chats.');
    const more = found.length - LIST_LIMIT;
    return text(found.slice(0, LIST_LIMIT).map((c) => JSON.stringify({ ...c, last_active: clock(new Date(c.last_active)) })).join('\n') + (more > 0 ? `\n${more} more: use search.` : ''));
  }
  if (name !== 'send_message') return text(`Unknown tool: ${String(name)}`, true);
  const message = typeof args.message === 'string' ? args.message.trim() : '';
  if (!message) return text('The message is empty.', true);
  if (message.length > MAX_MESSAGE) return text(`The message is longer than ${MAX_MESSAGE} characters. Save it to a file and send the path.`, true);
  const to = chats.find((c) => c.id === args.chat);
  if (!to) return text(args.chat === chatId ? 'This is your own chat.' : 'There is no such chat. Take the id from list_chats.', true);
  await host.mailSend(chatId, to.id, message);
  return text(`Delivered to ${label(to)}. Its reply, if any, will arrive here as a new message. Do not wait or poll for it.`);
}

/** Ответ на запрос MCP; undefined — это уведомление, отвечать нечего. */
export async function mailRpc(host: MailHost, chatId: string, body: unknown): Promise<object | undefined> {
  const { id, method, params } = (body ?? {}) as { id?: string | number; method?: string; params?: Record<string, unknown> };
  if (id === undefined || id === null) return undefined;
  const ok = (result: object) => ({ jsonrpc: '2.0', id, result });
  switch (method) {
    case 'initialize':
      return ok({
        protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: MAIL_SERVER, version: '1' },
        instructions: 'RemoteLLM is the app in which the user runs this chat. These tools let you write to the agents of other chats and get their replies.',
      });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: TOOLS });
    case 'tools/call':
      try {
        return ok(await callTool(host, chatId, params?.name, (params?.arguments ?? {}) as Record<string, unknown>));
      } catch (err) {
        return ok(text(`Not delivered: ${err instanceof Error ? err.message : String(err)}`, true));
      }
    default: return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
  }
}
