/**
 * One-Click External HTTPS Tunnel Manager (Cloudflare Quick Tunnel).
 *
 * Security design:
 * - Spawns `cloudflared` strictly with `shell: false` and hardcoded arguments.
 * - Always binds exclusively to loopback `http://127.0.0.1:<port>` (never accepts arbitrary URLs).
 * - Strictly validates parsed public URLs against `https://<host>.trycloudflare.com`.
 * - Terminates child process cleanly on stop or server shutdown.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface TunnelStatus {
  running: boolean;
  starting: boolean;
  provider: 'cloudflare';
  url: string;
  binary_found: boolean;
  binary_name: string;
  platform: NodeJS.Platform;
  started_at: string | null;
  error: string;
  install_hint: string;
}

const TRYCLOUDFLARE_URL_RE = /https:\/\/[a-z0-9][a-z0-9-]{1,62}\.trycloudflare\.com/i;

/**
 * Builds the exact hardcoded CLI argument vector for Cloudflare Quick Tunnel.
 * Target is strictly restricted to loopback `127.0.0.1` on the validated integer port.
 */
export function buildCloudflaredArgs(port: number): string[] {
  const safePort = Math.floor(Number(port));
  if (!Number.isFinite(safePort) || safePort < 1 || safePort > 65535) {
    throw new Error('無效的本機服務埠號');
  }
  // Use --protocol http2 (TCP 443) so Windows firewalls / home routers blocking UDP QUIC connect reliably
  return ['tunnel', '--url', `http://127.0.0.1:${safePort}`, '--protocol', 'http2', '--no-autoupdate'];
}

/**
 * Extracts and validates a Cloudflare Quick Tunnel HTTPS origin from cloudflared output.
 */
export function extractQuickTunnelUrl(chunk: string): string | null {
  const match = TRYCLOUDFLARE_URL_RE.exec(chunk);
  if (!match) return null;
  try {
    const parsed = new URL(match[0]);
    if (parsed.protocol !== 'https:') return null;
    if (!parsed.hostname.toLowerCase().endsWith('.trycloudflare.com')) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export interface FindBinaryOptions {
  installRoot: string;
  appRoot: string;
  dataDir: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  existsSync?: (p: string) => boolean;
}

export function findCloudflaredBinary(opts: FindBinaryOptions): string | null {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const exists = opts.existsSync ?? fs.existsSync;
  const binName = platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';

  const candidates: string[] = [];

  const envBin = (env.FAPTOOL_CLOUDFLARED_PATH || '').trim();
  if (envBin) candidates.push(path.resolve(envBin));

  // Bundled locations (Scheme A Windows package / portable folder / data dir)
  candidates.push(
    path.join(opts.installRoot, 'bin', binName),
    path.join(opts.appRoot, 'bin', binName),
    path.join(opts.dataDir, 'bin', binName),
    path.join(opts.installRoot, binName),
  );

  // Common system install directories
  if (platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    candidates.push(
      path.join(pf, 'cloudflared', 'cloudflared.exe'),
      path.join(pf86, 'cloudflared', 'cloudflared.exe'),
    );
  } else {
    candidates.push('/usr/local/bin/cloudflared', '/usr/bin/cloudflared', '/opt/homebrew/bin/cloudflared');
  }

  // Scan PATH directories
  const pathEnv = env.PATH || env.Path || '';
  const delim = platform === 'win32' ? ';' : ':';
  for (const dir of pathEnv.split(delim)) {
    const clean = dir.trim().replace(/^"|"$/g, '');
    if (clean) {
      candidates.push(path.join(clean, binName));
    }
  }

  const seen = new Set<string>();
  for (const cand of candidates) {
    const norm = path.resolve(cand);
    if (seen.has(norm)) continue;
    seen.add(norm);
    try {
      if (exists(norm)) return norm;
    } catch {
      // ignore
    }
  }
  return null;
}

export class TunnelManager {
  private readonly findOpts: FindBinaryOptions;
  private child: ChildProcess | null = null;
  private starting = false;
  private activeUrl = '';
  private startedAt: string | null = null;
  private lastError = '';
  private startPromise: Promise<TunnelStatus> | null = null;
  private cancelStartFn: ((reason?: string) => void) | null = null;

  constructor(opts: FindBinaryOptions) {
    this.findOpts = opts;
  }

  private getInstallHint(): string {
    const platform = this.findOpts.platform ?? process.platform;
    if (platform === 'win32') {
      return 'winget install --id Cloudflare.cloudflared';
    }
    if (platform === 'darwin') {
      return 'brew install cloudflared';
    }
    return 'curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o ~/.local/bin/cloudflared && chmod +x ~/.local/bin/cloudflared';
  }

  getActiveUrl(): string {
    return this.child && this.activeUrl ? this.activeUrl : '';
  }

  getStatus(): TunnelStatus {
    const binPath = findCloudflaredBinary(this.findOpts);
    const platform = this.findOpts.platform ?? process.platform;
    return {
      running: Boolean(this.child && this.activeUrl),
      starting: this.starting,
      provider: 'cloudflare',
      url: this.getActiveUrl(),
      binary_found: Boolean(binPath),
      binary_name: binPath ? path.basename(binPath) : platform === 'win32' ? 'cloudflared.exe' : 'cloudflared',
      platform,
      started_at: this.startedAt,
      error: this.lastError,
      install_hint: this.getInstallHint(),
    };
  }

  async start(port: number, timeoutMs = 30000): Promise<TunnelStatus> {
    if (this.child && this.activeUrl) {
      return this.getStatus();
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    const binPath = findCloudflaredBinary(this.findOpts);
    if (!binPath) {
      this.lastError =
        '尚未偵測到 cloudflared 執行檔（Windows 正式隨身版已內建；開發環境可複製下方指令安裝）';
      throw new Error(this.lastError);
    }

    const args = buildCloudflaredArgs(port);
    this.starting = true;
    this.lastError = '';
    this.activeUrl = '';
    this.startedAt = null;

    this.startPromise = new Promise<TunnelStatus>((resolve, reject) => {
      let settled = false;
      const stderrLines: string[] = [];

      const finishOk = (url: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.starting = false;
        this.activeUrl = url;
        this.startedAt = new Date().toISOString();
        this.lastError = '';
        this.startPromise = null;
        this.cancelStartFn = null;
        resolve(this.getStatus());
      };

      const finishErr = (message: string, skipStop = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.starting = false;
        this.lastError = message;
        this.startPromise = null;
        this.cancelStartFn = null;
        if (!skipStop) {
          this.killChild();
        }
        reject(new Error(message));
      };

      this.cancelStartFn = (reason = '已取消開啟外網通道') => {
        finishErr(reason, true);
      };

      const timer = setTimeout(() => {
        const hint = stderrLines.length > 0 ? `（${stderrLines[stderrLines.length - 1].slice(0, 140)}）` : '';
        finishErr(`外網 HTTPS 通道啟動逾時，請確認網路連線或防火牆是否允許連線 Cloudflare${hint}`);
      }, timeoutMs);

      let proc: ChildProcess;
      try {
        proc = spawn(binPath, args, {
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        finishErr(`無法啟動 cloudflared：${err instanceof Error ? err.message : String(err)}`);
        return;
      }

      this.child = proc;

      let recentOutput = '';
      const onOutput = (buf: Buffer) => {
        const text = buf.toString('utf8');
        for (const rawLine of text.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (line && /(err|error|failed|unable|refused|timeout|denied)/i.test(line)) {
            stderrLines.push(line.replace(/\s+/g, ' ').slice(0, 180));
            if (stderrLines.length > 6) stderrLines.shift();
          }
        }
        if (!this.activeUrl) {
          recentOutput = (recentOutput + text).slice(-4096);
          const parsedUrl = extractQuickTunnelUrl(recentOutput);
          if (parsedUrl) {
            finishOk(parsedUrl);
          }
        }
      };

      proc.stdout?.on('data', onOutput);
      proc.stderr?.on('data', onOutput);

      proc.on('error', (err) => {
        finishErr(`外網通道啟動失敗：${err.message}`);
      });

      proc.on('exit', (code) => {
        if (this.child === proc) {
          this.child = null;
          this.activeUrl = '';
          this.startedAt = null;
        }
        if (!settled) {
          const detail = stderrLines.length > 0 ? `：${stderrLines[stderrLines.length - 1].slice(0, 140)}` : '';
          finishErr(`外網通道啟動中斷 (code=${String(code ?? 'null')})${detail}`);
        }
      });
    });

    return this.startPromise;
  }

  private killChild(): void {
    const proc = this.child;
    this.child = null;
    this.activeUrl = '';
    this.startedAt = null;
    if (proc) {
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          if (!proc.killed) proc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 1500).unref();
    }
  }

  stop(): TunnelStatus {
    const cancel = this.cancelStartFn;
    this.cancelStartFn = null;
    this.starting = false;
    this.startPromise = null;
    this.killChild();
    if (cancel) {
      cancel('已取消開啟外網通道');
      // Clear error after user-initiated cancel so UI stays clean
      this.lastError = '';
    }
    return this.getStatus();
  }
}
