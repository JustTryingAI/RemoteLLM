import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

export type Launch = (cwd: string) => ChildProcessWithoutNullStreams;
export const launch: Launch = (cwd) =>
  spawn(process.platform === 'win32' ? 'codex.exe' : 'codex', ['app-server', '--listen', 'stdio://'], {
    cwd, windowsHide: true, stdio: 'pipe',
  });

export type Id = string | number;
export type Message = { id?: Id; method: string; params: Record<string, unknown> };
type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };

// Codex присылает и ответы, и собственные запросы. Их id могут совпадать.
export class Rpc {
  private next = 0;
  private pending = new Map<number, Pending>();
  private closing = false;
  private failure?: Error;
  private killTimer?: NodeJS.Timeout;
  readonly done: Promise<void>;

  constructor(private child: ChildProcessWithoutNullStreams, onMessage: (msg: Message) => void) {
    this.done = new Promise((resolve, reject) => {
      child.once('close', (code) => {
        clearTimeout(this.killTimer);
        if (!this.closing) this.fail(new Error(`Codex CLI завершился (код ${code}). Проверьте вход через codex login.`));
        if (this.failure) reject(this.failure);
        else resolve();
      });
    });
    child.on('error', (err) => this.fail(new Error(`Не удалось запустить Codex CLI. Проверьте установку и PATH: ${err.message}`)));
    child.stdin.on('error', (err) => { if (!this.closing) this.fail(err); });
    // Диагностика процесса может содержать личные данные. Не отправляем её в чат.
    child.stderr.resume();
    void this.read(onMessage).catch(() => this.fail(new Error('Не удалось обработать сообщение Codex CLI')));
  }

  private async read(onMessage: (msg: Message) => void): Promise<void> {
    // Ответ на turn/start и первые события часто приходят одним блоком stdout.
    // Между строками даём обработчику Promise записать id хода.
    const lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    for await (const line of lines) {
      if (this.closing || !line.trim()) continue;
      const msg = JSON.parse(line);
      if (typeof msg.method === 'string') {
        onMessage({ id: msg.id, method: msg.method, params: msg.params ?? {} });
        continue;
      }
      const p = this.pending.get(msg.id);
      if (!p) continue;
      clearTimeout(p.timer);
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(String(msg.error.message ?? 'Ошибка Codex CLI')));
      else p.resolve(msg.result);
    }
  }

  private write(msg: object): void {
    if (!this.closing) this.child.stdin.write(JSON.stringify(msg) + '\n');
  }

  async initialize(): Promise<void> {
    await this.call('initialize', { clientInfo: { name: 'remotellm', version: '0.1.0' } });
    this.write({ method: 'initialized' });
  }

  call<T>(method: string, params: object): Promise<T> {
    if (this.closing) return Promise.reject(this.failure ?? new Error('Сессия закрыта'));
    const id = ++this.next;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new Error(`Codex CLI не ответил на ${method}`)), 30_000);
      this.pending.set(id, { resolve: (v) => resolve(v as T), reject, timer });
      this.write({ method, id, params });
    });
  }

  reply(id: Id, result: object): void {
    this.write({ id, result });
  }

  unsupported(id: Id): void {
    this.write({ id, error: { code: -32601, message: 'Unsupported Codex request' } });
  }

  fail(error: Error): void {
    if (this.closing) return;
    this.failure = error;
    this.close(0);
  }

  close(graceMs: number): void {
    if (this.closing) return;
    this.closing = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(this.failure ?? new Error('Сессия закрыта'));
    }
    this.pending.clear();
    this.child.stdin.end();
    if (this.child.exitCode !== null || !this.child.pid) return;
    if (graceMs === 0) this.child.kill();
    else this.killTimer = setTimeout(() => this.child.kill(), graceMs);
  }
}
