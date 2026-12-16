import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';

/** Что известно про Tailscale на этом компьютере — чтобы показать телефону правильный адрес. */
export type TailscaleInfo = {
  /** missing — не установлен, stopped — установлен, но не подключён, running — работает. */
  state: 'missing' | 'stopped' | 'running';
  /** Имя компьютера в сети Tailscale, например computer.tail1234.ts.net. */
  dnsName?: string;
  /** Адрес, по которому `tailscale serve` отдаёт этот сервер, например https://computer.tail1234.ts.net. */
  serveUrl?: string;
};

const CANDIDATES = ['tailscale', 'C:\\Program Files\\Tailscale\\tailscale.exe', '/usr/bin/tailscale', '/usr/local/bin/tailscale'];

function run(exe: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(exe, args, { timeout: 5000, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

async function findExe(): Promise<string | undefined> {
  for (const exe of CANDIDATES) {
    if (exe.includes('\\') || exe.includes('/')) {
      if (existsSync(exe)) return exe;
      continue;
    }
    try {
      await run(exe, ['version']);
      return exe;
    } catch {
      /* нет в PATH */
    }
  }
  return undefined;
}

/** Находит адрес, на котором `tailscale serve` проксирует на наш порт. */
function serveUrlFor(serveJson: unknown, port: number): string | undefined {
  const web = (serveJson as { Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }> } | null)?.Web;
  if (!web) return undefined;
  for (const [hostPort, cfg] of Object.entries(web)) {
    // Proxy выглядит как "http://127.0.0.1:8787" — сравниваем порт.
    const proxies = Object.values(cfg.Handlers ?? {}).map((h) => h.Proxy ?? '');
    if (!proxies.some((p) => /:(\d+)\/?$/.exec(p)?.[1] === String(port))) continue;
    const [host, p] = hostPort.split(':');
    return p && p !== '443' ? `https://${host}:${p}` : `https://${host}`;
  }
  return undefined;
}

export async function tailscaleInfo(port: number): Promise<TailscaleInfo> {
  const exe = await findExe();
  if (!exe) return { state: 'missing' };
  let status: { BackendState?: string; Self?: { DNSName?: string } };
  try {
    status = JSON.parse(await run(exe, ['status', '--json']));
  } catch {
    return { state: 'stopped' };
  }
  if (status.BackendState !== 'Running') return { state: 'stopped' };
  const dnsName = status.Self?.DNSName?.replace(/\.$/, '') || undefined;
  let serveUrl: string | undefined;
  try {
    serveUrl = serveUrlFor(JSON.parse(await run(exe, ['serve', 'status', '--json'])), port);
  } catch {
    /* serve не настроен */
  }
  return { state: 'running', ...(dnsName ? { dnsName } : {}), ...(serveUrl ? { serveUrl } : {}) };
}
