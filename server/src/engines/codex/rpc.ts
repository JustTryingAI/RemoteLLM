import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { LocalizedError } from '../../errors.js';

const WINDOWS_TARGETS: Record<string, string> = { x64: 'x86_64-pc-windows-msvc', arm64: 'aarch64-pc-windows-msvc' };

/**
 * Что запускать как Codex CLI, если codexPath в config.json не задан. На Windows npm кладёт в PATH
 * только codex.cmd, а сам codex.exe лежит внутри пакета. Через cmd.exe не запускаем: при остановке
 * мог бы остаться процесс codex.exe. Идём по PATH по порядку, как командная строка: в каждой папке
 * codex.exe или npm-обёртка codex.cmd. Другие установки (pnpm, yarn, своя сборка) — через codexPath.
 */
export function codexCommand(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform, arch: string = process.arch): string {
  if (platform !== 'win32') return 'codex';
  const target = WINDOWS_TARGETS[arch];
  for (const dir of (env.PATH ?? env.Path ?? '').split(';')) {
    if (!dir) continue;
    const exe = join(dir, 'codex.exe');
    if (existsSync(exe)) return exe;
    if (!target || !existsSync(join(dir, 'codex.cmd'))) continue;
    // Те же места, где ищет codex.exe сам npm-запускатель (bin/codex.js пакета @openai/codex).
    const pkg = join(dir, 'node_modules', '@openai', 'codex');
    const platformPkg = `codex-win32-${arch}`;
    for (const root of [join(pkg, 'node_modules', '@openai', platformPkg), join(dir, 'node_modules', '@openai', platformPkg), pkg]) {
      const vendored = join(root, 'vendor', target, 'bin', 'codex.exe');
      if (existsSync(vendored)) return vendored;
    }
  }
  return 'codex.exe';
}

/** env — добавка к окружению сервера (например, REMOTELLM_CHAT_ID), config — настройки Codex только для этого запуска. */
export type Launch = (cwd: string, env?: Record<string, string>, config?: string[]) => ChildProcessWithoutNullStreams;
/** command — codexPath из config.json. Без него ищем при каждом запуске: Codex могли поставить позже. */
export const launcher = (command?: string): Launch => (cwd, env, config = []) =>
  spawn(command || codexCommand(), ['app-server', '--listen', 'stdio://', ...['features.instant_interrupt=false', ...config].flatMap((c) => ['-c', c])], {
    cwd, windowsHide: true, stdio: 'pipe', ...(env ? { env: { ...process.env, ...env } } : {}),
  });
export const launch: Launch = launcher();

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
  private readonly lines: ReturnType<typeof createInterface>;
  private finish!: () => void;
  readonly done: Promise<void>;

  constructor(private child: ChildProcessWithoutNullStreams, onMessage: (msg: Message) => void) {
    this.done = new Promise((resolve, reject) => {
      const onClose = (code: number | null) => {
        if (!this.closing) this.fail(new LocalizedError('codexExited', { code: String(code) }));
        this.finish();
      };
      this.finish = () => {
        child.off('close', onClose);
        child.off('exit', this.finish);
        clearTimeout(this.killTimer);
        if (this.failure) reject(this.failure);
        else resolve();
      };
      child.once('close', onClose);
    });
    // Только код ошибки: в тексте Node полный путь к программе, а он с именем пользователя и уходит в чат.
    child.on('error', (err: NodeJS.ErrnoException) => this.fail(new LocalizedError('codexLaunchFailed', { reason: err.code ?? err.message })));
    child.stdin.on('error', (err) => { if (!this.closing) this.fail(err); });
    // Диагностика процесса может содержать личные данные. Не отправляем её в чат.
    child.stderr.resume();
    this.lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    void this.read(onMessage).catch(() => this.fail(new LocalizedError('codexBadMessage')));
  }

  private async read(onMessage: (msg: Message) => void): Promise<void> {
    // Ответ на turn/start и первые события часто приходят одним блоком stdout.
    // Между строками даём обработчику Promise записать id хода.
    for await (const line of this.lines) {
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
      if (msg.error) p.reject(msg.error.message !== undefined ? new Error(String(msg.error.message)) : new LocalizedError('codexError'));
      else p.resolve(msg.result);
    }
  }

  private write(msg: object): void {
    if (!this.closing) this.child.stdin.write(JSON.stringify(msg) + '\n');
  }

  /** «remotellm/0.178.0 (Windows …)»: здесь Codex называет свою версию. */
  userAgent = '';

  async initialize(): Promise<void> {
    const info = await this.call<{ userAgent?: string }>('initialize', {
      clientInfo: { name: 'remotellm', version: '0.1.0' },
      capabilities: { experimentalApi: true }, // для thread/settings/update
    });
    this.userAgent = info?.userAgent ?? '';
    this.write({ method: 'initialized' });
  }

  call<T>(method: string, params: object): Promise<T> {
    if (this.closing) return Promise.reject(this.failure ?? new LocalizedError('sessionClosed'));
    const id = ++this.next;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new LocalizedError('codexNoReply', { method })), 30_000);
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

  close(graceMs: number, waitFor: 'close' | 'exit' = 'close'): void {
    if (this.closing) return;
    this.closing = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(this.failure ?? new LocalizedError('sessionClosed'));
    }
    this.pending.clear();
    this.child.stdin.end();
    const exited = this.child.exitCode !== null || this.child.signalCode !== null;
    if (waitFor === 'exit') {
      // Фоновая задача из чата может продолжать писать после выхода Codex.
      // Читаем каналы без разбора RPC. Служебные команды ждут полного close.
      this.lines.close();
      this.child.stdout.resume();
      for (const stream of [this.child.stdout, this.child.stderr]) {
        if (stream instanceof Socket) stream.unref();
      }
      if (exited) return this.finish();
      if (this.child.pid) this.child.once('exit', this.finish);
    }
    if (!this.child.pid || exited) return;
    if (graceMs === 0) this.child.kill();
    else this.killTimer = setTimeout(() => this.child.kill(), graceMs);
  }
}
