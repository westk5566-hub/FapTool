/**
 * Rewritten One-Click External HTTPS Tunnel Manager (Cloudflare Quick Tunnel).
 *
 * Key reliability improvements:
 * 1. Multi-strategy automatic protocol fallback:
 *    - Strategy 1: IPv4 + HTTP/2 (`--edge-ip-version 4 --protocol http2`) -> bypasses broken ISP IPv6 & UDP blocks
 *    - Strategy 2: IPv4 + QUIC   (`--edge-ip-version 4 --protocol quic`)  -> bypasses HTTP/2 ISP throttling/resets
 *    - Strategy 3: Auto          (default edge & protocol)                -> works on IPv6-only networks
 * 2. Real end-to-end readiness verification:
 *    - After cloudflared outputs a `*.trycloudflare.com` URL, actively probes `<url>/api/connect/ping`
 *      until DNS propagation & Cloudflare edge routing actually respond 200 OK from THIS FapTool instance.
 *    - Eliminates the classic "QR code scanned too early -> NXDOMAIN / 502" failure.
 * 3. Built-in official `cloudflared` binary auto-downloader into `<dataDir>/bin/`
 *    using strictly hardcoded official Cloudflare GitHub Release URLs (zero user-controlled URLs).
 * 4. Clean OS process-tree termination (Windows `taskkill /T /F` with `shell: false`) & 45s live watchdog.
 * 5. Security:
 *    - Always spawns `cloudflared` strictly with `shell: false` and hardcoded arguments.
 *    - Always targets loopback `http://127.0.0.1:<port>` exclusively.
 *    - Strictly validates parsed URLs against `https://<host>.trycloudflare.com`.
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { probeHttpPing, type PingProbeResult } from './networkManager';

export type TunnelStrategy = 'http2-v4' | 'quic-v4' | 'auto';
export type TunnelPhase = 'idle' | 'downloading' | 'spawning' | 'verifying' | 'ready' | 'error';

export interface TunnelStatus {
  running: boolean;
  starting: boolean;
  phase: TunnelPhase;
  phase_label: string;
  provider: 'cloudflare';
  protocol_used: TunnelStrategy | '';
  url: string;
  verified: boolean;
  latency_ms: number | null;
  binary_found: boolean;
  binary_name: string;
  platform: NodeJS.Platform;
  started_at: string | null;
  last_checked_at: string | null;
  error: string;
  install_hint: string;
}

const TRYCLOUDFLARE_URL_RE = /https:\/\/[a-z0-9][a-z0-9-]{1,62}\.trycloudflare\.com/i;

const STRATEGY_ORDER: TunnelStrategy[] = ['http2-v4', 'quic-v4', 'auto'];

const STRATEGY_LABELS: Record<TunnelStrategy, string> = {
  'http2-v4': 'HTTP/2 (IPv4)',
  'quic-v4': 'QUIC (IPv4)',
  auto: '自動協定',
};

/**
 * Builds the exact hardcoded CLI argument vector for Cloudflare Quick Tunnel.
 * Target is strictly restricted to loopback `127.0.0.1` on the validated integer port.
 */
export function buildCloudflaredArgs(port: number, strategy: TunnelStrategy = 'http2-v4'): string[] {
  const safePort = Math.floor(Number(port));
  if (!Number.isFinite(safePort) || safePort < 1 || safePort > 65535) {
    throw new Error('無效的本機服務埠號');
  }
  const base = ['tunnel', '--url', `http://127.0.0.1:${safePort}`, '--no-autoupdate'];
  if (strategy === 'http2-v4') {
    return [...base, '--edge-ip-version', '4', '--protocol', 'http2'];
  }
  if (strategy === 'quic-v4') {
    return [...base, '--edge-ip-version', '4', '--protocol', 'quic'];
  }
  return base;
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

/**
 * Translates raw cloudflared stderr/network errors into clear Traditional Chinese explanations.
 */
export function explainTunnelError(rawText: string): string {
  const text = String(rawText || '').trim();
  if (!text) return '無法連線到 Cloudflare 伺服器，請確認本機網路連線正常。';
  if (/429|too many requests|rate limit/i.test(text)) {
    return 'Cloudflare 免費通道暫時限流（429），請稍候 1 分鐘再試，或改用家裡 Wi-Fi 連線。';
  }
  if (/no such host|lookup .* failed|dns|nxdomain/i.test(text)) {
    return 'DNS 解析失敗，無法連到 Cloudflare 伺服器（請檢查網路或 DNS 設定，例如改用 1.1.1.1 / 8.8.8.8）。';
  }
  if (/context deadline exceeded|timeout|timed out|i\/o timeout/i.test(text)) {
    return '連線 Cloudflare 逾時，可能是防火牆、防毒軟體或網路環境阻擋連線。';
  }
  if (/tls|x509|certificate|handshake/i.test(text)) {
    return 'TLS 加密交握失敗，請確認電腦系統時間是否正確或是否被公司/校園網路代理攔截。';
  }
  if (/connection refused/i.test(text)) {
    return '本機服務連線被拒絕，請先確認 FapTool 背景伺服器正常運行。';
  }
  if (/enoent|not found/i.test(text)) {
    return '找不到 cloudflared 執行檔，請點擊「一鍵開外網」讓系統自動下載。';
  }
  if (/eacces|permission denied|eperm/i.test(text)) {
    return 'cloudflared 執行權限不足或被防毒軟體攔截，請將 FapTool 資料夾加入防毒白名單。';
  }
  return text.slice(0, 180);
}

/**
 * Returns the strictly hardcoded official Cloudflare GitHub Release binary URL
 * for the given OS platform and CPU architecture (never accepts user URLs).
 */
export function getOfficialCloudflaredDownloadInfo(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): { url: string; fileName: string } | null {
  const base = 'https://github.com/cloudflare/cloudflared/releases/latest/download';
  if (platform === 'win32') {
    if (arch === 'ia32') {
      return { url: `${base}/cloudflared-windows-386.exe`, fileName: 'cloudflared.exe' };
    }
    return { url: `${base}/cloudflared-windows-amd64.exe`, fileName: 'cloudflared.exe' };
  }
  if (platform === 'linux') {
    if (arch === 'arm64') {
      return { url: `${base}/cloudflared-linux-arm64`, fileName: 'cloudflared' };
    }
    if (arch === 'x64') {
      return { url: `${base}/cloudflared-linux-amd64`, fileName: 'cloudflared' };
    }
  }
  return null;
}

export interface FindBinaryOptions {
  installRoot: string;
  appRoot: string;
  dataDir: string;
  platform?: NodeJS.Platform;
  arch?: string;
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

  // Bundled & auto-downloaded locations (highest priority)
  candidates.push(
    path.join(opts.dataDir, 'bin', binName),
    path.join(opts.installRoot, 'bin', binName),
    path.join(opts.appRoot, 'bin', binName),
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

export interface TunnelStartOptions {
  timeoutMs?: number;
  instanceShort?: string;
  autoDownload?: boolean;
  skipVerify?: boolean;
  strategies?: TunnelStrategy[];
  probeFn?: (url: string, instanceShort: string, timeoutMs: number) => Promise<PingProbeResult>;
  spawnFn?: (command: string, args: string[]) => ChildProcess;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });
}

export class TunnelManager {
  private readonly findOpts: FindBinaryOptions;
  private child: ChildProcess | null = null;
  private starting = false;
  private phase: TunnelPhase = 'idle';
  private phaseLabel = '尚未開啟外網';
  private protocolUsed: TunnelStrategy | '' = '';
  private activeUrl = '';
  private verified = false;
  private latencyMs: number | null = null;
  private startedAt: string | null = null;
  private lastCheckedAt: string | null = null;
  private lastError = '';
  private startPromise: Promise<TunnelStatus> | null = null;
  private startAbort: AbortController | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private activeInstanceShort = '';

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
      running: Boolean(this.child && this.activeUrl && !this.starting),
      starting: this.starting,
      phase: this.phase,
      phase_label: this.phaseLabel,
      provider: 'cloudflare',
      protocol_used: this.protocolUsed,
      url: this.getActiveUrl(),
      verified: this.verified,
      latency_ms: this.latencyMs,
      binary_found: Boolean(binPath),
      binary_name: binPath ? path.basename(binPath) : platform === 'win32' ? 'cloudflared.exe' : 'cloudflared',
      platform,
      started_at: this.startedAt,
      last_checked_at: this.lastCheckedAt,
      error: this.lastError,
      install_hint: this.getInstallHint(),
    };
  }

  /**
   * Downloads the official cloudflared binary into `<dataDir>/bin/` when missing.
   */
  async installBinary(signal?: AbortSignal): Promise<string> {
    const existing = findCloudflaredBinary(this.findOpts);
    if (existing) return existing;

    const platform = this.findOpts.platform ?? process.platform;
    const arch = this.findOpts.arch ?? process.arch;
    const info = getOfficialCloudflaredDownloadInfo(platform, arch);
    if (!info) {
      throw new Error(`此作業系統 (${platform}/${arch}) 請手動安裝 cloudflared：${this.getInstallHint()}`);
    }

    const binDir = path.join(this.findOpts.dataDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const destPath = path.join(binDir, info.fileName);
    const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}`;

    const resp = await fetch(info.url, {
      method: 'GET',
      redirect: 'follow',
      signal,
      headers: { 'User-Agent': 'FapTool-Tunnel-Installer' },
    });
    if (!resp.ok) {
      throw new Error(`無法下載 cloudflared 元件（HTTP ${resp.status}），請檢查網路連線`);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length < 1_000_000) {
      throw new Error('下載的 cloudflared 檔案不完整，請稍後再試');
    }
    try {
      fs.writeFileSync(tmpPath, buf);
      if (platform !== 'win32') {
        fs.chmodSync(tmpPath, 0o755);
      }
      fs.renameSync(tmpPath, destPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      throw err;
    }
    return destPath;
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private startWatchdog(probeFn: (url: string, instanceShort: string, timeoutMs: number) => Promise<PingProbeResult>): void {
    this.clearWatchdog();
    this.watchdogTimer = setInterval(() => {
      if (!this.child || !this.activeUrl || this.starting) {
        this.clearWatchdog();
        return;
      }
      const urlToCheck = this.activeUrl;
      void probeFn(urlToCheck, this.activeInstanceShort, 6000)
        .then((res) => {
          if (this.activeUrl !== urlToCheck) return;
          this.lastCheckedAt = new Date().toISOString();
          if (res.reachable) {
            this.verified = true;
            this.latencyMs = res.latency_ms;
            this.lastError = '';
          } else {
            this.verified = false;
          }
        })
        .catch(() => {
          // Non-fatal single probe miss
        });
    }, 45_000);
    this.watchdogTimer.unref();
  }

  private spawnSingleAttempt(
    binPath: string,
    port: number,
    strategy: TunnelStrategy,
    spawnTimeoutMs: number,
    signal: AbortSignal,
    spawnFn?: (command: string, args: string[]) => ChildProcess,
  ): Promise<{ proc: ChildProcess; url: string }> {
    const args = buildCloudflaredArgs(port, strategy);
    return new Promise((resolve, reject) => {
      let settled = false;
      const stderrLines: string[] = [];

      let proc: ChildProcess;
      try {
        proc = spawnFn
          ? spawnFn(binPath, args)
          : spawn(binPath, args, {
              shell: false,
              windowsHide: true,
              stdio: ['ignore', 'pipe', 'pipe'],
            });
      } catch (err) {
        reject(new Error(explainTunnelError(err instanceof Error ? err.message : String(err))));
        return;
      }

      const cleanupListeners = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      };

      const fail = (msg: string) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        this.terminateProcess(proc);
        reject(new Error(msg));
      };

      const onAbort = () => {
        fail('已取消開啟外網通道');
      };

      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        const hint = stderrLines.length > 0 ? explainTunnelError(stderrLines[stderrLines.length - 1]) : '建立通道逾時';
        fail(`${STRATEGY_LABELS[strategy]} 連線逾時：${hint}`);
      }, spawnTimeoutMs);

      let recentOutput = '';
      const onOutput = (buf: Buffer) => {
        if (settled) return;
        const text = buf.toString('utf8');
        for (const rawLine of text.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (line && /(err|error|failed|unable|refused|timeout|denied|429|tls|x509)/i.test(line)) {
            stderrLines.push(line.replace(/\s+/g, ' ').slice(0, 200));
            if (stderrLines.length > 8) stderrLines.shift();
          }
        }
        recentOutput = (recentOutput + text).slice(-6144);
        const parsedUrl = extractQuickTunnelUrl(recentOutput);
        if (parsedUrl) {
          settled = true;
          cleanupListeners();
          resolve({ proc, url: parsedUrl });
        }
      };

      proc.stdout?.on('data', onOutput);
      proc.stderr?.on('data', onOutput);

      proc.on('error', (err) => {
        fail(explainTunnelError(err.message));
      });

      proc.on('exit', (code) => {
        if (!settled) {
          const detail = stderrLines.length > 0 ? explainTunnelError(stderrLines[stderrLines.length - 1]) : `進程提前結束 (code=${String(code ?? 'null')})`;
          fail(detail);
        }
      });
    });
  }

  private async verifyLiveUrl(
    url: string,
    instanceShort: string,
    proc: ChildProcess,
    signal: AbortSignal,
    probeFn: (url: string, instanceShort: string, timeoutMs: number) => Promise<PingProbeResult>,
    verifyWindowMs = 18_000,
  ): Promise<PingProbeResult> {
    const deadline = Date.now() + verifyWindowMs;
    let lastProbe: PingProbeResult = {
      url: `${url}/api/connect/ping`,
      reachable: false,
      status_code: 0,
      latency_ms: null,
      instance_matched: false,
      error: '等待 Cloudflare DNS 生效中',
    };

    // Initial short grace period so trycloudflare.com edge record registers cleanly
    await sleep(900, signal);

    while (Date.now() < deadline) {
      if (signal.aborted) {
        throw new Error('已取消開啟外網通道');
      }
      if (proc.exitCode !== null || proc.killed) {
        throw new Error('外網通道進程在驗證期間意外中斷');
      }
      const remaining = Math.max(1800, Math.min(4500, deadline - Date.now()));
      lastProbe = await probeFn(url, instanceShort, remaining);
      if (lastProbe.reachable) {
        return lastProbe;
      }
      await sleep(1200, signal);
    }

    return lastProbe;
  }

  async start(port: number, optsOrTimeout: number | TunnelStartOptions = {}): Promise<TunnelStatus> {
    const opts: TunnelStartOptions =
      typeof optsOrTimeout === 'number' ? { timeoutMs: optsOrTimeout } : optsOrTimeout;

    // Validate port immediately before doing anything
    buildCloudflaredArgs(port, 'http2-v4');

    if (this.child && this.activeUrl && !this.starting) {
      return this.getStatus();
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    const perAttemptTimeoutMs = Math.max(6000, opts.timeoutMs ?? 18000);
    const strategies = opts.strategies && opts.strategies.length > 0 ? opts.strategies : STRATEGY_ORDER;
    const probeFn = opts.probeFn ?? probeHttpPing;
    const instanceShort = opts.instanceShort ?? '';
    const autoDownload = opts.autoDownload !== false;

    const abortController = new AbortController();
    this.startAbort = abortController;
    this.starting = true;
    this.lastError = '';
    this.activeUrl = '';
    this.verified = false;
    this.latencyMs = null;
    this.protocolUsed = '';
    this.startedAt = null;
    this.activeInstanceShort = instanceShort;

    const run = async (): Promise<TunnelStatus> => {
      try {
        let binPath = findCloudflaredBinary(this.findOpts);
        if (!binPath) {
          if (autoDownload && getOfficialCloudflaredDownloadInfo(this.findOpts.platform, this.findOpts.arch)) {
            this.phase = 'downloading';
            this.phaseLabel = '首次使用，正在自動下載官方 Cloudflare 連線元件...';
            binPath = await this.installBinary(abortController.signal);
          } else {
            throw new Error(
              '尚未偵測到 cloudflared 執行檔（Windows 正式隨身版已內建；開發環境可複製下方指令安裝）',
            );
          }
        }

        const attemptErrors: string[] = [];

        for (let i = 0; i < strategies.length; i++) {
          const strategy = strategies[i];
          if (abortController.signal.aborted) {
            throw new Error('已取消開啟外網通道');
          }

          this.phase = 'spawning';
          this.protocolUsed = strategy;
          this.phaseLabel =
            i === 0
              ? `正在建立外網加密通道 (${STRATEGY_LABELS[strategy]})...`
              : `正在切換備援協定重試 (${STRATEGY_LABELS[strategy]})...`;

          let attempt: { proc: ChildProcess; url: string };
          try {
            attempt = await this.spawnSingleAttempt(
              binPath,
              port,
              strategy,
              perAttemptTimeoutMs,
              abortController.signal,
              opts.spawnFn,
            );
          } catch (err) {
            if (abortController.signal.aborted) {
              throw new Error('已取消開啟外網通道');
            }
            attemptErrors.push(`${STRATEGY_LABELS[strategy]}：${err instanceof Error ? err.message : String(err)}`);
            continue;
          }

          // Attach process to instance & verify end-to-end reachability before declaring ready
          this.child = attempt.proc;
          this.activeUrl = attempt.url;

          if (!opts.skipVerify) {
            this.phase = 'verifying';
            this.phaseLabel = '已取得外網網址，正在驗證手機是否可實際連通...';
            try {
              const probe = await this.verifyLiveUrl(
                attempt.url,
                instanceShort,
                attempt.proc,
                abortController.signal,
                probeFn,
                18_000,
              );
              if (!probe.reachable) {
                attemptErrors.push(
                  `${STRATEGY_LABELS[strategy]}：外網網址未通過實測驗證（${probe.error || 'DNS 尚未生效'}）`,
                );
                this.killChild();
                continue;
              }
              this.verified = true;
              this.latencyMs = probe.latency_ms;
              this.lastCheckedAt = new Date().toISOString();
            } catch (err) {
              this.killChild();
              if (abortController.signal.aborted) {
                throw new Error('已取消開啟外網通道');
              }
              attemptErrors.push(`${STRATEGY_LABELS[strategy]}：${err instanceof Error ? err.message : String(err)}`);
              continue;
            }
          } else {
            this.verified = true;
            this.lastCheckedAt = new Date().toISOString();
          }

          // Wire runtime exit handler so unexpected mid-session drops update UI cleanly
          const liveProc = attempt.proc;
          liveProc.on('exit', () => {
            if (this.child === liveProc) {
              this.clearWatchdog();
              this.child = null;
              this.activeUrl = '';
              this.verified = false;
              this.latencyMs = null;
              this.startedAt = null;
              this.phase = 'error';
              this.phaseLabel = '外網通道已中斷';
              this.lastError = '外網通道已意外中斷，請重新點擊「一鍵開外網」。';
            }
          });

          this.starting = false;
          this.phase = 'ready';
          this.phaseLabel = `外網已驗證可連線 (${STRATEGY_LABELS[strategy]})`;
          this.startedAt = new Date().toISOString();
          this.lastError = '';
          this.startPromise = null;
          this.startAbort = null;

          if (!opts.skipVerify) {
            this.startWatchdog(probeFn);
          }
          return this.getStatus();
        }

        const summary = attemptErrors.length > 0 ? attemptErrors[attemptErrors.length - 1] : '所有連線協定皆失敗';
        throw new Error(`外網通道無法建立：${summary}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const wasCancelled = abortController.signal.aborted;
        this.starting = false;
        this.startPromise = null;
        this.startAbort = null;
        this.killChild();
        if (wasCancelled) {
          this.phase = 'idle';
          this.phaseLabel = '尚未開啟外網';
          this.lastError = '';
        } else {
          this.phase = 'error';
          this.phaseLabel = '外網建立失敗';
          this.lastError = msg;
        }
        throw new Error(msg);
      }
    };

    this.startPromise = run();
    return this.startPromise;
  }

  private terminateProcess(proc: ChildProcess): void {
    const pid = proc.pid;
    if (process.platform === 'win32' && typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
      // Kill full process tree cleanly on Windows without shell interpolation
      execFile(
        'taskkill.exe',
        ['/PID', String(pid), '/T', '/F'],
        { shell: false, windowsHide: true, timeout: 3000 },
        () => {
          try {
            if (!proc.killed) proc.kill();
          } catch {
            // ignore
          }
        },
      );
      return;
    }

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

  private killChild(): void {
    this.clearWatchdog();
    const proc = this.child;
    this.child = null;
    this.activeUrl = '';
    this.verified = false;
    this.latencyMs = null;
    this.startedAt = null;
    this.protocolUsed = '';
    if (proc) {
      this.terminateProcess(proc);
    }
  }

  stop(): TunnelStatus {
    const abort = this.startAbort;
    this.startAbort = null;
    this.starting = false;
    this.startPromise = null;
    if (abort) {
      abort.abort();
    }
    this.killChild();
    this.phase = 'idle';
    this.phaseLabel = '尚未開啟外網';
    this.lastError = '';
    return this.getStatus();
  }
}
