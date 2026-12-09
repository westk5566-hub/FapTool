/**
 * Private Dual-Track Auto-Updater for Portable Windows FapTool.
 *
 * Security & Architecture guarantees:
 * 1. Private-Only: Authenticates exclusively against the user's private GitHub repo
 *    using a personal Fine-grained PAT (Contents: Read-only) stored locally in
 *    data/config.json or FAPTOOL_GITHUB_TOKEN env var. Never returns raw tokens to the UI.
 * 2. Dual-Track Portable Updates (No Installer):
 *    - Track 1 (`core`, ~2 MB): Swaps `<installRoot>/app` atomically when `runtime_version`
 *      matches, keeping `app.bak` for automatic rollback on error, then signals exit code 42.
 *    - Track 2 (`full`): Stages full portable bundle to `<installRoot>/.update_full_stage`
 *      and writes `.update_full_pending.json` when `runtime_version` changes, then signals
 *      exit code 43 for `FapTool.exe` to swap while strictly preserving `./data/` and `portable.flag`.
 * 3. User-Confirmed Only: Checking for updates NEVER applies changes automatically.
 * 4. Integrity & Safety: Mandatory SHA-256 verification, strict GitHub CDN redirect host
 *    allowlist (without forwarding Bearer tokens to CDN), and Zip-Slip + protected data guard.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';

export const APP_VERSION = '2.6.0';
export const RUNTIME_VERSION = '1';

export type UpdateTrack = 'none' | 'core' | 'full';

export interface InstalledVersionInfo {
  version: string;
  runtime_version: string;
}

export interface UpdateTrackAsset {
  asset_name: string;
  sha256: string;
  size: number;
}

export interface UpdateManifest {
  version: string;
  runtime_version: string;
  published_at?: string;
  notes?: string;
  core?: UpdateTrackAsset;
  full?: UpdateTrackAsset;
}

export interface GitHubReleaseAsset {
  id: number;
  name: string;
  size: number;
  url: string;
}

export interface GitHubReleasePayload {
  tag_name: string;
  name?: string;
  body?: string;
  published_at?: string;
  html_url?: string;
  assets?: GitHubReleaseAsset[];
}

export interface UpdateCheckResult {
  checked_at: number;
  current_version: string;
  current_runtime_version: string;
  latest_version: string;
  latest_runtime_version: string;
  update_available: boolean;
  track: UpdateTrack;
  asset_name: string;
  asset_id: number;
  asset_size: number;
  expected_sha256: string;
  release_notes: string;
  published_at: string;
  dismissed: boolean;
}

export interface UpdatePublicStatus {
  configured: boolean;
  repo: string;
  has_token: boolean;
  token_masked: string;
  token_source: 'env' | 'config' | 'none';
  auto_check: boolean;
  dismissed_version: string;
  packaged_portable: boolean;
  current_version: string;
  current_runtime_version: string;
  checking: boolean;
  applying: boolean;
  apply_stage: string;
  last_error: string;
  last_checked_at: number;
  available: UpdateCheckResult | null;
}

export interface UpdateApplyResult {
  ok: boolean;
  track: 'core' | 'full';
  target_version: string;
  restart_code: 42 | 43;
  message: string;
}

const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

const PROTECTED_TOP_SEGMENTS = new Set([
  'data',
  '.env',
  '.env.local',
  'config.json',
  'library.json',
  'trusted_devices.json',
  'portable.flag',
]);

export function validateGithubRepo(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  const cleaned = trimmed
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  if (!GITHUB_REPO_RE.test(cleaned) || cleaned.includes('..')) {
    throw new Error('倉庫格式不正確，請輸入「擁有者/倉庫名稱」，例如：myname/faptool-private');
  }
  return cleaned;
}

export function maskSecretToken(raw: string): string {
  const token = String(raw || '').trim();
  if (!token) return '';
  if (token.length <= 10) return '••••••';
  return `${token.slice(0, 6)}••••••${token.slice(-4)}`;
}

function parseSemverParts(raw: string): [number, number, number] {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^v/i, '')
    .split('-')[0]
    .split('+')[0];
  const parts = cleaned.split('.').map((p) => {
    const n = Number.parseInt(p, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  });
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

/**
 * Returns >0 if a > b, <0 if a < b, 0 if equal.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

export function selectUpdateTrack(
  installed: InstalledVersionInfo,
  manifest: UpdateManifest,
): { track: UpdateTrack; asset: UpdateTrackAsset | null } {
  if (compareSemver(manifest.version, installed.version) <= 0) {
    return { track: 'none', asset: null };
  }
  const sameRuntime =
    String(manifest.runtime_version || '1').trim() ===
    String(installed.runtime_version || '1').trim();

  if (sameRuntime && manifest.core && manifest.core.asset_name && manifest.core.sha256) {
    return { track: 'core', asset: manifest.core };
  }
  if (manifest.full && manifest.full.asset_name && manifest.full.sha256) {
    return { track: 'full', asset: manifest.full };
  }
  if (manifest.core && manifest.core.asset_name && manifest.core.sha256) {
    return { track: 'core', asset: manifest.core };
  }
  return { track: 'none', asset: null };
}

export function computeSha256Hex(buf: Buffer | Uint8Array): string {
  return crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
}

export function verifySha256(buf: Buffer | Uint8Array, expectedHex: string): boolean {
  const expected = String(expectedHex || '').trim().toLowerCase();
  if (!SHA256_HEX_RE.test(expected)) return false;
  const actual = computeSha256Hex(buf);
  const a = Buffer.from(actual, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function isAllowedDownloadUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'api.github.com' ||
      host === 'github.com' ||
      host.endsWith('.github.com') ||
      host.endsWith('.githubusercontent.com')
    );
  } catch {
    return false;
  }
}

export async function safeExtractZipToDir(
  zipBuffer: Buffer,
  destDir: string,
  options: { rejectProtectedData?: boolean } = {},
): Promise<string[]> {
  const rejectProtected = options.rejectProtectedData !== false;
  const zip = await JSZip.loadAsync(zipBuffer);
  const resolvedDest = path.resolve(destDir);
  fs.mkdirSync(resolvedDest, { recursive: true });

  const extracted: string[] = [];
  const entries = Object.values(zip.files);

  for (const entry of entries) {
    const rawOriginal = String(
      (entry as { unsafeOriginalName?: string }).unsafeOriginalName || entry.name || '',
    ).replace(/\\/g, '/');
    const rawName = String(entry.name || '').replace(/\\/g, '/');
    if (!rawName || rawName === '/') continue;

    // Strict Zip-Slip & invalid path guard (inspect both raw ZIP header name and normalized name)
    for (const candidate of [rawOriginal, rawName]) {
      if (
        candidate.startsWith('/') ||
        candidate.includes(':') ||
        candidate.includes('\0') ||
        candidate.split('/').some((seg) => seg === '..')
      ) {
        throw new Error(`更新包包含不安全路徑，已拒絕解壓：${candidate}`);
      }
    }

    const normalizedRel = rawName.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!normalizedRel) continue;

    const topSegment = normalizedRel.split('/')[0].toLowerCase();
    if (rejectProtected && PROTECTED_TOP_SEGMENTS.has(topSegment)) {
      throw new Error(`更新包嘗試覆寫受保護的個人資料路徑（${topSegment}），已拒絕套用`);
    }

    const targetPath = path.resolve(resolvedDest, normalizedRel);
    const relCheck = path.relative(resolvedDest, targetPath);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new Error(`更新包路徑越界，已拒絕解壓：${rawName}`);
    }

    if (entry.dir) {
      fs.mkdirSync(targetPath, { recursive: true });
      continue;
    }

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const content = await entry.async('nodebuffer');
    fs.writeFileSync(targetPath, content);
    extracted.push(normalizedRel);
  }

  return extracted;
}

/**
 * Atomically swaps `<installRoot>/app` with `<stagedAppDir>`, keeping `<installRoot>/app.bak`
 * and rolling back automatically if the replacement fails.
 */
export function atomicSwapAppDirectory(installRoot: string, stagedAppDir: string): void {
  const resolvedRoot = path.resolve(installRoot);
  const currentApp = path.join(resolvedRoot, 'app');
  const backupApp = path.join(resolvedRoot, 'app.bak');
  const resolvedStage = path.resolve(stagedAppDir);

  if (!fs.existsSync(path.join(resolvedStage, 'server.cjs'))) {
    throw new Error('更新暫存目錄缺少 app/server.cjs，已中止套用');
  }

  // Clear previous backup before swapping
  if (fs.existsSync(backupApp)) {
    fs.rmSync(backupApp, { recursive: true, force: true });
  }

  let movedCurrentToBackup = false;
  try {
    if (fs.existsSync(currentApp)) {
      fs.renameSync(currentApp, backupApp);
      movedCurrentToBackup = true;
    }
    fs.renameSync(resolvedStage, currentApp);
  } catch (err) {
    // Automatic rollback if swap fails mid-way
    if (movedCurrentToBackup && !fs.existsSync(currentApp) && fs.existsSync(backupApp)) {
      try {
        fs.renameSync(backupApp, currentApp);
      } catch {
        // best-effort rollback
      }
    }
    throw err;
  }
}

export function readInstalledVersionInfo(appRoot: string): InstalledVersionInfo {
  const fallback: InstalledVersionInfo = {
    version: APP_VERSION,
    runtime_version: RUNTIME_VERSION,
  };
  try {
    const versionJsonPath = path.join(appRoot, 'version.json');
    if (fs.existsSync(versionJsonPath)) {
      const parsed = JSON.parse(fs.readFileSync(versionJsonPath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        return {
          version: String(parsed.version || fallback.version),
          runtime_version: String(parsed.runtime_version || fallback.runtime_version),
        };
      }
    }
  } catch {
    // fallback below
  }
  return fallback;
}

export interface PrivateUpdaterOptions {
  appRoot: string;
  installRoot: string;
  isPackagedPortable: boolean;
  getConfig: () => {
    update_repo: string;
    update_token: string;
    update_auto_check: boolean;
    update_dismissed_version: string;
  };
  saveConfigPatch: (patch: {
    update_repo?: string;
    update_token?: string;
    update_auto_check?: boolean;
    update_dismissed_version?: string;
  }) => void;
  fetchFn?: typeof fetch;
}

export class PrivateUpdater {
  private readonly opts: PrivateUpdaterOptions;
  private checking = false;
  private applying = false;
  private applyStage = '';
  private lastError = '';
  private lastCheckedAt = 0;
  private lastResult: UpdateCheckResult | null = null;

  constructor(opts: PrivateUpdaterOptions) {
    this.opts = opts;
  }

  private getEffectiveCredentials(): {
    repo: string;
    token: string;
    tokenSource: 'env' | 'config' | 'none';
    autoCheck: boolean;
    dismissedVersion: string;
  } {
    const cfg = this.opts.getConfig();
    const envRepo = String(process.env.FAPTOOL_UPDATE_REPO || '').trim();
    const envToken = String(process.env.FAPTOOL_GITHUB_TOKEN || '').trim();
    const cfgRepo = String(cfg.update_repo || '').trim();
    const cfgToken = String(cfg.update_token || '').trim();

    const repo = envRepo || cfgRepo;
    const token = envToken || cfgToken;
    const tokenSource: 'env' | 'config' | 'none' = envToken
      ? 'env'
      : cfgToken
        ? 'config'
        : 'none';

    return {
      repo,
      token,
      tokenSource,
      autoCheck: cfg.update_auto_check !== false,
      dismissedVersion: String(cfg.update_dismissed_version || '').trim(),
    };
  }

  getPublicStatus(): UpdatePublicStatus {
    const installed = readInstalledVersionInfo(this.opts.appRoot);
    const creds = this.getEffectiveCredentials();
    const available = this.lastResult
      ? {
          ...this.lastResult,
          dismissed:
            Boolean(creds.dismissedVersion) &&
            this.lastResult.latest_version === creds.dismissedVersion,
        }
      : null;

    return {
      configured: Boolean(creds.repo && creds.token),
      repo: creds.repo,
      has_token: Boolean(creds.token),
      token_masked: maskSecretToken(creds.token),
      token_source: creds.tokenSource,
      auto_check: creds.autoCheck,
      dismissed_version: creds.dismissedVersion,
      packaged_portable: this.opts.isPackagedPortable,
      current_version: installed.version,
      current_runtime_version: installed.runtime_version,
      checking: this.checking,
      applying: this.applying,
      apply_stage: this.applyStage,
      last_error: this.lastError,
      last_checked_at: this.lastCheckedAt,
      available,
    };
  }

  dismissVersion(version: string): void {
    const clean = String(version || '').trim();
    this.opts.saveConfigPatch({ update_dismissed_version: clean });
    if (this.lastResult && this.lastResult.latest_version === clean) {
      this.lastResult = { ...this.lastResult, dismissed: true };
    }
  }

  private async fetchGithubJson<T>(url: string, token: string): Promise<T> {
    const fetchImpl = this.opts.fetchFn || fetch;
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': `FapTool/${APP_VERSION}`,
      },
      signal: AbortSignal.timeout(20000),
    });

    if (res.status === 401 || res.status === 403) {
      throw new Error('GitHub 私人 Token 無效或權限不足（請確認具備該私人倉庫 Contents: Read-only 權限）');
    }
    if (res.status === 404) {
      throw new Error('找不到該私人倉庫或尚未發佈任何 Release（請確認倉庫名稱與 Token 權限）');
    }
    if (!res.ok) {
      throw new Error(`查詢私人 Release 失敗（HTTP ${res.status}）`);
    }
    return (await res.json()) as T;
  }

  /**
   * Downloads a private GitHub Release asset securely:
   * Step 1 calls GitHub API with Bearer token and `redirect: 'manual'`.
   * Step 2 validates redirect target against GitHub CDN allowlist and fetches WITHOUT Bearer header.
   */
  private async downloadPrivateReleaseAsset(
    repo: string,
    assetId: number,
    token: string,
    maxBytes = 250 * 1024 * 1024,
  ): Promise<Buffer> {
    const fetchImpl = this.opts.fetchFn || fetch;
    const apiUrl = `https://api.github.com/repos/${repo}/releases/assets/${assetId}`;

    const firstRes = await fetchImpl(apiUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'application/octet-stream',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': `FapTool/${APP_VERSION}`,
      },
      signal: AbortSignal.timeout(60000),
    });

    let payloadRes = firstRes;
    if (firstRes.status >= 300 && firstRes.status < 400) {
      const location = firstRes.headers.get('location') || '';
      if (!location || !isAllowedDownloadUrl(location)) {
        throw new Error('更新下載重導向網址未通過安全白名單驗證，已中止下載');
      }
      payloadRes = await fetchImpl(location, {
        method: 'GET',
        redirect: 'follow',
        headers: {
          'User-Agent': `FapTool/${APP_VERSION}`,
        },
        signal: AbortSignal.timeout(180000),
      });
    }

    if (!payloadRes.ok) {
      throw new Error(`下載更新檔失敗（HTTP ${payloadRes.status}）`);
    }

    const contentLength = Number(payloadRes.headers.get('content-length') || 0);
    if (contentLength > maxBytes) {
      throw new Error('更新檔大小超出安全上限，已中止下載');
    }

    const ab = await payloadRes.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error('更新檔實際大小超出安全上限，已中止下載');
    }
    return Buffer.from(ab);
  }

  async checkForUpdate(options: { manual?: boolean } = {}): Promise<UpdateCheckResult> {
    if (this.checking) {
      throw new Error('目前正在檢查更新中，請稍候');
    }
    const creds = this.getEffectiveCredentials();
    if (!creds.repo || !creds.token) {
      throw new Error('尚未設定私人 GitHub 倉庫或存取 Token');
    }

    const repo = validateGithubRepo(creds.repo);
    this.checking = true;
    this.lastError = '';
    try {
      const installed = readInstalledVersionInfo(this.opts.appRoot);
      const release = await this.fetchGithubJson<GitHubReleasePayload>(
        `https://api.github.com/repos/${repo}/releases/latest`,
        creds.token,
      );

      const assets = Array.isArray(release.assets) ? release.assets : [];
      const manifestAsset = assets.find((a) => a.name === 'update-manifest.json');
      if (!manifestAsset) {
        throw new Error('最新 Release 缺少 update-manifest.json，請使用新版打包腳本發佈');
      }

      const manifestBuf = await this.downloadPrivateReleaseAsset(
        repo,
        manifestAsset.id,
        creds.token,
        2 * 1024 * 1024,
      );
      const manifest = JSON.parse(manifestBuf.toString('utf8')) as UpdateManifest;
      if (!manifest || !manifest.version) {
        throw new Error('update-manifest.json 格式不正確');
      }

      const picked = selectUpdateTrack(installed, manifest);
      let matchedAsset: GitHubReleaseAsset | undefined;
      if (picked.track !== 'none' && picked.asset) {
        matchedAsset = assets.find((a) => a.name === picked.asset?.asset_name);
        if (!matchedAsset) {
          throw new Error(`最新 Release 找不到更新檔：${picked.asset.asset_name}`);
        }
      }

      const updateAvailable = picked.track !== 'none' && Boolean(matchedAsset && picked.asset);
      const dismissed =
        !options.manual &&
        Boolean(creds.dismissedVersion) &&
        manifest.version === creds.dismissedVersion;

      const result: UpdateCheckResult = {
        checked_at: Date.now(),
        current_version: installed.version,
        current_runtime_version: installed.runtime_version,
        latest_version: manifest.version,
        latest_runtime_version: String(manifest.runtime_version || '1'),
        update_available: updateAvailable,
        track: updateAvailable ? picked.track : 'none',
        asset_name: matchedAsset?.name || '',
        asset_id: matchedAsset?.id || 0,
        asset_size: matchedAsset?.size || picked.asset?.size || 0,
        expected_sha256: picked.asset?.sha256 || '',
        release_notes: String(manifest.notes || release.body || '').trim(),
        published_at: String(manifest.published_at || release.published_at || ''),
        dismissed,
      };

      this.lastCheckedAt = result.checked_at;
      this.lastResult = result;
      return result;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      this.checking = false;
    }
  }

  async applyCheckedUpdate(): Promise<UpdateApplyResult> {
    if (this.applying) {
      throw new Error('更新正在套用中，請勿重複點擊');
    }
    if (!this.opts.isPackagedPortable) {
      throw new Error('目前為開發預覽環境；一鍵原地更新僅適用於 Windows 免安裝隨身版（FapTool.exe）。');
    }

    const creds = this.getEffectiveCredentials();
    if (!creds.repo || !creds.token) {
      throw new Error('尚未設定私人 GitHub 倉庫或存取 Token');
    }
    const repo = validateGithubRepo(creds.repo);

    if (!this.lastResult || !this.lastResult.update_available || this.lastResult.track === 'none') {
      await this.checkForUpdate({ manual: true });
    }
    const pending = this.lastResult;
    if (!pending || !pending.update_available || pending.track === 'none' || !pending.asset_id) {
      throw new Error('目前已經是最新版本，無需更新');
    }

    this.applying = true;
    this.lastError = '';
    this.applyStage = '正在從您的私人倉庫下載更新包...';

    try {
      const zipBuf = await this.downloadPrivateReleaseAsset(
        repo,
        pending.asset_id,
        creds.token,
      );

      this.applyStage = '正在校驗 SHA-256 數位指紋...';
      if (!verifySha256(zipBuf, pending.expected_sha256)) {
        throw new Error('更新檔 SHA-256 完整性校驗失敗，已中止套用');
      }

      if (pending.track === 'core') {
        const stageDir = path.join(this.opts.installRoot, '.update_core_stage');
        fs.rmSync(stageDir, { recursive: true, force: true });

        this.applyStage = '正在安全解壓核心更新包（軌道 1）...';
        await safeExtractZipToDir(zipBuf, stageDir, { rejectProtectedData: true });

        const stagedAppDir = fs.existsSync(path.join(stageDir, 'app', 'server.cjs'))
          ? path.join(stageDir, 'app')
          : stageDir;
        if (!fs.existsSync(path.join(stagedAppDir, 'server.cjs'))) {
          fs.rmSync(stageDir, { recursive: true, force: true });
          throw new Error('核心更新包結構不完整（缺少 server.cjs），已中止套用');
        }

        this.applyStage = '正在原子替換核心程式並準備重啟...';
        atomicSwapAppDirectory(this.opts.installRoot, stagedAppDir);
        fs.rmSync(stageDir, { recursive: true, force: true });
        this.opts.saveConfigPatch({ update_dismissed_version: '' });

        return {
          ok: true,
          track: 'core',
          target_version: pending.latest_version,
          restart_code: 42,
          message: `核心程式已更新至 v${pending.latest_version}（軌道 1），背景伺服器即將自動重啟。`,
        };
      }

      // Track 2: Full portable update (preserves ./data and portable.flag via FapTool.exe swapper)
      const fullStageDir = path.join(this.opts.installRoot, '.update_full_stage');
      fs.rmSync(fullStageDir, { recursive: true, force: true });

      this.applyStage = '正在安全解壓完整隨身版更新包（軌道 2）...';
      await safeExtractZipToDir(zipBuf, fullStageDir, { rejectProtectedData: true });

      if (!fs.existsSync(path.join(fullStageDir, 'FapTool.exe')) || !fs.existsSync(path.join(fullStageDir, 'app', 'server.cjs'))) {
        fs.rmSync(fullStageDir, { recursive: true, force: true });
        throw new Error('完整更新包結構不完整（缺少 FapTool.exe 或 app/server.cjs），已中止套用');
      }

      const pendingMetaPath = path.join(this.opts.installRoot, '.update_full_pending.json');
      fs.writeFileSync(
        pendingMetaPath,
        JSON.stringify(
          {
            version: pending.latest_version,
            runtime_version: pending.latest_runtime_version,
            staged_at: new Date().toISOString(),
            stage_dir: '.update_full_stage',
            preserve: ['data', 'portable.flag'],
          },
          null,
          2,
        ),
        'utf8',
      );
      this.opts.saveConfigPatch({ update_dismissed_version: '' });
      this.applyStage = '正在交由 FapTool.exe 替換完整執行環境並重啟...';

      return {
        ok: true,
        track: 'full',
        target_version: pending.latest_version,
        restart_code: 43,
        message: `完整隨身版 v${pending.latest_version}（軌道 2）已校驗完成，正在安全替換並保留 ./data 個人資料後重啟。`,
      };
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      this.applying = false;
      this.applyStage = '';
    }
  }
}
