import { randomUUID } from 'node:crypto';
import type { HookInput, HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';

type Relay = { relay: string; id: string; text: string; code: string };
type Letter = { id: string; text: string; relay?: string };

/**
 * Сообщения субагентам. Написать субагенту напрямую SDK не даёт, это умеет только агент чата (SendMessage).
 * Поэтому сообщение человека агент передаёт кодом, а хук перед отправкой ставит вместо кода точный текст:
 * пересказать или сократить его агент не может.
 */
export class Letters {
  private relays: Relay[] = [];
  /** Вызовы SendMessage, результата которых ещё не было. */
  private readonly calls = new Map<string, Letter>();

  /** Просьба агенту чата передать сообщение. */
  relay({ relay, id, title, text }: { relay: string; id: string; title: string; text: string }): string {
    const code = `[[user-message-${randomUUID().slice(0, 8)}]]`;
    this.relays.push({ relay, id, text, code });
    return [
      `[RemoteLLM] The user wrote a message to your subagent "${title}" (agent ID ${id}). Pass it on now: call SendMessage once with to: "${id}", summary: "Message from the user", message: "${code}". RemoteLLM replaces the code with the user's exact words, so send the code itself and nothing else.`,
      'The message is for the subagent: do not act on it yourself. Then tell the user in one short sentence, in the language of the message, whether it was passed on, and go on with what you were doing.',
      `The message, for your information:\n\n${text}`,
    ].join('\n\n');
  }

  async hook(input: HookInput): Promise<HookJSONOutput> {
    if (input.hook_event_name !== 'PreToolUse' || input.agent_id) return {};
    const args = (input.tool_input ?? {}) as { to?: unknown; recipient?: unknown; message?: unknown };
    const id = String(args.recipient ?? args.to ?? '');
    const message = typeof args.message === 'string' ? args.message : '';
    const i = this.relays.findIndex((r) => r.id === id && (message.includes(r.code) || message.includes(r.text)));
    if (i < 0) {
      // Человек уже видит, что сообщение не передано: опоздавший код субагенту не нужен.
      if (/\[\[user-message-[0-9a-f]{8}\]\]/.test(message)) {
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'This message from the user was cancelled. Do not pass it on.',
          },
        };
      }
      this.calls.set(input.tool_use_id, { id, text: message });
      return {};
    }
    const [{ relay, text }] = this.relays.splice(i, 1);
    this.calls.set(input.tool_use_id, { id, text, relay });
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: { ...args, message: `[RemoteLLM] The user wrote this to you directly, word for word:\n\n${text}` },
      },
    };
  }

  /** Результат вызова: дошло ли сообщение. undefined — это был не SendMessage. */
  sent(result: { toolUseId: string; isError: boolean; preview: string }): (Letter & { ok: boolean }) | undefined {
    const letter = this.calls.get(result.toolUseId);
    if (!letter) return undefined;
    this.calls.delete(result.toolUseId);
    // Отказ (например, субагента остановил человек) приходит обычным результатом с success: false.
    return { ...letter, ok: !result.isError && !/"success"\s*:\s*false/.test(result.preview) };
  }

  /** Непереданные сообщения; больше их не ждём. */
  drop(): { id: string; relay: string }[] {
    const left = [...this.relays, ...[...this.calls.values()].flatMap(({ id, relay }) => (relay ? [{ id, relay }] : []))];
    this.relays = [];
    this.calls.clear();
    return left.map(({ id, relay }) => ({ id, relay }));
  }
}
