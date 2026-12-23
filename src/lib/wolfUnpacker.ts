/**
 * Automatic WOLF RPG Editor (`.wolf` / DXArchive) Unpacker & Archive Backup Manager.
 *
 * Automates the entire `Data.wolf` -> `Data/` unpacking workflow on Windows so users
 * never need to manually hunt for WolfDec / DXExtract or rename `Data.wolf` by hand:
 *
 * 1. Auto-installs official open-source `UberWolfCli.exe` (`Sinflower/UberWolf`, supports
 *    WOLF RPG v2.01–v3.5+, WolfPro protection keys, and WolfX) into `<toolsDir>/UberWolf/`,
 *    with automatic fallback to `WolfDec.exe` (`Sinflower/WolfDec`).
 * 2. Validates download host allowlist (`github.com` / `githubusercontent.com`) and Windows PE
 *    magic bytes (`MZ`) before writing executables atomically.
 * 3. Runs unpacker safely (`execFile`, `shell: false`, `windowsHide: true`, strict timeout)
 *    against `Game.exe`/`GamePro.exe` first (for WolfPro key discovery) and falls back to
 *    direct `.wolf` archive extraction.
 * 4. Normalizes extracted directory layouts (`Data/Data/BasicData` or root `BasicData/` ->
 *    standard `Data/BasicData/` + `Data/MapData/`).
 * 5. Moves original `.wolf` archives safely into `faptool_wolf_backup/archives/` (recorded in
 *    `faptool_wolf_backup/manifest.json`) ONLY AFTER verifying extracted `Data/` is valid, so
 *    `Game.exe` reads translated `Data/` immediately and `restoreWolfGame()` restores everything.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { findPrimaryGameExe } from './localeFixer';
import {
  WOLF_BACKUP_DIR_NAME,
  inspectWolfGame,
  type WolfBackupManifest,
} from './wolfParser';

export type WolfUnpackToolKind = 'UberWolfCli' | 'WolfDec';

export interface WolfUnpackToolStatus {
  installed: boolean;
  tool: WolfUnpackToolKind | 'none';
  tool_path: string;
  uberwolf_path: string;
  wolfdec_path: string;
  platform_supported: boolean;
}

export interface WolfUnpackResult {
  ok: boolean;
  already_unpacked?: boolean;
  tool_used: WolfUnpackToolKind | 'backup_only' | 'none';
  map_count: number;
  db_count: number;
  has_common_event: boolean;
  archived_backups: string[];
  normalized_moves: number;
  detected_encoding: 'utf8' | 'shift_jis';
  version_hint: 'v3-utf8' | 'v2-ansi';
  protection_key?: string;
}

export type ExecToolFn = (
  exePath: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);

const TOOL_REPOS: Record<WolfUnpackToolKind, { repo: string; exeName: string; subdir: string }> = {
  UberWolfCli: {
    repo: 'Sinflower/UberWolf',
    exeName: 'UberWolfCli.exe',
    subdir: 'UberWolf',
  },
  WolfDec: {
    repo: 'Sinflower/WolfDec',
    exeName: 'WolfDec.exe',
    subdir: 'WolfDec',
  },
};

function isAllowedGithubDownloadUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return ALLOWED_DOWNLOAD_HOSTS.has(host) || host.endsWith('.githubusercontent.com');
  } catch {
    return false;
  }
}

function isWindowsPeExecutable(buf: Buffer): boolean {
  // Standard Windows PE header starts with "MZ" (0x4D 0x5A) and executables are > 16 KB
  return buf.length >= 16 * 1024 && buf[0] === 0x4d && buf[1] === 0x5a;
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const rel = path.relative(baseDir, targetPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Detects whether `UberWolfCli.exe` or `WolfDec.exe` is already installed in FapTool's
 * managed `toolsDir` or common local system directories.
 */
export function detectWolfUnpackTool(
  toolsDir: string,
  platform: NodeJS.Platform = process.platform,
): WolfUnpackToolStatus {
  const platformSupported = platform === 'win32';
  const managedUber = path.resolve(toolsDir, 'UberWolf', 'UberWolfCli.exe');
  const managedWolfDec = path.resolve(toolsDir, 'WolfDec', 'WolfDec.exe');

  const envLocalAppData = process.env.LOCALAPPDATA || '';
  const extraUberCandidates = [
    managedUber,
    ...(envLocalAppData ? [path.join(envLocalAppData, 'UberWolf', 'UberWolfCli.exe')] : []),
    'C:\\Tools\\UberWolf\\UberWolfCli.exe',
  ];
  const extraWolfDecCandidates = [
    managedWolfDec,
    ...(envLocalAppData ? [path.join(envLocalAppData, 'WolfDec', 'WolfDec.exe')] : []),
    'C:\\Tools\\WolfDec\\WolfDec.exe',
  ];

  const findExisting = (candidates: string[]): string => {
    for (const c of candidates) {
      try {
        if (c && fs.existsSync(c) && fs.statSync(c).isFile()) {
          return path.resolve(c);
        }
      } catch {
        // ignore permission errors
      }
    }
    return '';
  };

  const uberPath = findExisting(extraUberCandidates);
  const wolfDecPath = findExisting(extraWolfDecCandidates);

  if (uberPath) {
    return {
      installed: true,
      tool: 'UberWolfCli',
      tool_path: uberPath,
      uberwolf_path: uberPath,
      wolfdec_path: wolfDecPath,
      platform_supported: platformSupported,
    };
  }
  if (wolfDecPath) {
    return {
      installed: true,
      tool: 'WolfDec',
      tool_path: wolfDecPath,
      uberwolf_path: '',
      wolfdec_path: wolfDecPath,
      platform_supported: platformSupported,
    };
  }
  return {
    installed: false,
    tool: 'none',
    tool_path: '',
    uberwolf_path: '',
    wolfdec_path: '',
    platform_supported: platformSupported,
  };
}

/**
 * Downloads and installs official `UberWolfCli.exe` (or `WolfDec.exe`) from GitHub Releases
 * into `<toolsDir>/<subdir>/` with strict HTTPS host allowlist, Zip-Slip confinement, and
 * Windows PE (`MZ`) header verification.
 */
export async function installWolfUnpackTool(
  toolsDir: string,
  tool: WolfUnpackToolKind = 'UberWolfCli',
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: boolean; tool: WolfUnpackToolKind; tool_path: string; version: string }> {
  const spec = TOOL_REPOS[tool];
  const destDir = path.resolve(toolsDir, spec.subdir);
  const destExe = path.join(destDir, spec.exeName);
  if (fs.existsSync(destExe) && fs.statSync(destExe).isFile()) {
    return { ok: true, tool, tool_path: destExe, version: 'existing' };
  }

  const apiUrl = `https://api.github.com/repos/${spec.repo}/releases/latest`;
  const relResp = await fetchFn(apiUrl, {
    headers: {
      'User-Agent': 'FapTool-WolfUnpacker/2.10',
      Accept: 'application/vnd.github+json',
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!relResp.ok) {
    throw new Error(`無法取得官方 ${tool} 發行資訊 (HTTP ${relResp.status})`);
  }

  const relJson = (await relResp.json()) as {
    tag_name?: string;
    assets?: Array<{ name?: string; browser_download_url?: string }>;
  };
  const version = String(relJson.tag_name || 'latest');
  const assets = Array.isArray(relJson.assets) ? relJson.assets : [];

  // Prefer direct matching executable first, then ZIP bundle
  const exeAsset = assets.find(
    (a) =>
      typeof a.name === 'string' &&
      a.name.toLowerCase() === spec.exeName.toLowerCase() &&
      typeof a.browser_download_url === 'string',
  );
  const zipAsset = !exeAsset
    ? assets.find(
        (a) =>
          typeof a.name === 'string' &&
          /\.zip$/i.test(a.name) &&
          typeof a.browser_download_url === 'string',
      )
    : undefined;

  const chosen = exeAsset || zipAsset;
  if (!chosen?.browser_download_url) {
    throw new Error(`在官方 ${spec.repo} 發行頁面找不到 ${spec.exeName} 下載檔案`);
  }
  if (!isAllowedGithubDownloadUrl(chosen.browser_download_url)) {
    throw new Error(`拒絕非官方 GitHub 下載來源：${chosen.browser_download_url}`);
  }

  const binResp = await fetchFn(chosen.browser_download_url, {
    headers: { 'User-Agent': 'FapTool-WolfUnpacker/2.10' },
    signal: AbortSignal.timeout(60000),
  });
  if (!binResp.ok) {
    throw new Error(`下載 ${spec.exeName} 失敗 (HTTP ${binResp.status})`);
  }
  const rawBuf = Buffer.from(await binResp.arrayBuffer());
  fs.mkdirSync(destDir, { recursive: true });

  if (exeAsset) {
    if (!isWindowsPeExecutable(rawBuf)) {
      throw new Error(`下載的 ${spec.exeName} 檔案格式異常（非有效 Windows 執行檔），已中止安裝`);
    }
    const tmpExe = `${destExe}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpExe, rawBuf);
    fs.renameSync(tmpExe, destExe);
    return { ok: true, tool, tool_path: destExe, version };
  }

  // ZIP extraction fallback with strict Zip-Slip confinement
  const zip = await JSZip.loadAsync(rawBuf);
  let extractedTarget = '';
  for (const [entryName, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    const cleanRel = entryName.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanRel || cleanRel.includes('..')) continue;
    const outPath = path.resolve(destDir, cleanRel);
    if (!isInsideDir(destDir, outPath)) {
      throw new Error(`偵測到不安全的壓縮檔路徑：${entryName}`);
    }
    const bytes = await entry.async('nodebuffer');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, bytes);
    if (path.basename(outPath).toLowerCase() === spec.exeName.toLowerCase()) {
      extractedTarget = outPath;
    }
  }

  if (!extractedTarget || !fs.existsSync(extractedTarget)) {
    throw new Error(`解壓縮後找不到 ${spec.exeName}`);
  }
  const verifyBuf = fs.readFileSync(extractedTarget);
  if (!isWindowsPeExecutable(verifyBuf)) {
    try {
      fs.unlinkSync(extractedTarget);
    } catch {
      // ignore
    }
    throw new Error(`解壓縮的 ${spec.exeName} 非有效 Windows 執行檔`);
  }
  if (path.resolve(extractedTarget) !== path.resolve(destExe)) {
    fs.copyFileSync(extractedTarget, destExe);
  }
  return { ok: true, tool, tool_path: destExe, version };
}

function mergeDirInto(srcDir: string, dstDir: string, rootGuard: string): number {
  let moved = 0;
  if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) return 0;
  if (!isInsideDir(rootGuard, srcDir) || !isInsideDir(rootGuard, dstDir)) return 0;
  fs.mkdirSync(dstDir, { recursive: true });

  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const from = path.join(srcDir, ent.name);
    const to = path.join(dstDir, ent.name);
    if (!isInsideDir(rootGuard, from) || !isInsideDir(rootGuard, to)) continue;
    if (ent.isDirectory()) {
      moved += mergeDirInto(from, to, rootGuard);
      try {
        if (fs.readdirSync(from).length === 0) fs.rmdirSync(from);
      } catch {
        // ignore non-empty
      }
    } else if (ent.isFile()) {
      if (!fs.existsSync(to)) {
        fs.renameSync(from, to);
        moved++;
      } else {
        // Keep newer/larger unpacked file when replacing empty placeholder
        const sStat = fs.statSync(from);
        const dStat = fs.statSync(to);
        if (dStat.size === 0 && sStat.size > 0) {
          fs.renameSync(from, to);
          moved++;
        }
      }
    }
  }
  try {
    if (fs.existsSync(srcDir) && fs.readdirSync(srcDir).length === 0) {
      fs.rmdirSync(srcDir);
    }
  } catch {
    // ignore
  }
  return moved;
}

/**
 * Normalizes quirky unpacker output layouts so WOLF RPG Engine & FapTool always find
 * `Data/BasicData/*.dat` and `Data/MapData/*.mps`:
 * - Flattens nested `Data/Data/BasicData` -> `Data/BasicData` (occurs when `Data.wolf`
 *   already contains a top-level `Data/` prefix and is extracted into `Data/`).
 * - Moves root-level `BasicData/` or `MapData/` into `Data/BasicData/` and `Data/MapData/`.
 */
export function normalizeUnpackedWolfLayout(gameDir: string): number {
  const root = path.resolve(gameDir);
  const dataDir = path.join(root, 'Data');
  let moves = 0;

  // Case 1: Nested Data/Data/{BasicData,MapData,...}
  const nestedDataDir = path.join(dataDir, 'Data');
  if (
    fs.existsSync(nestedDataDir) &&
    fs.statSync(nestedDataDir).isDirectory() &&
    (fs.existsSync(path.join(nestedDataDir, 'BasicData')) ||
      fs.existsSync(path.join(nestedDataDir, 'MapData')))
  ) {
    moves += mergeDirInto(nestedDataDir, dataDir, root);
  }

  // Case 2: Root-level BasicData/ or MapData/ (some legacy WolfDec versions)
  const hasDataBasic = fs.existsSync(path.join(dataDir, 'BasicData'));
  const hasDataMap = fs.existsSync(path.join(dataDir, 'MapData'));
  if (!hasDataBasic && !hasDataMap) {
    const knownWolfSubdirs = ['BasicData', 'MapData', 'CharaChip', 'MapChip', 'Picture', 'BGM', 'BGS', 'SE', 'ME', 'SystemFile'];
    const rootHasBasicOrMap =
      fs.existsSync(path.join(root, 'BasicData')) || fs.existsSync(path.join(root, 'MapData'));
    if (rootHasBasicOrMap) {
      fs.mkdirSync(dataDir, { recursive: true });
      for (const sub of knownWolfSubdirs) {
        const srcSub = path.join(root, sub);
        if (fs.existsSync(srcSub) && fs.statSync(srcSub).isDirectory()) {
          moves += mergeDirInto(srcSub, path.join(dataDir, sub), root);
        }
      }
    }
  }

  // Case 3: WolfPro v1 `UberWolfCli -u` writes decrypted `.dat` files into `Data/unprotected/`
  // (or `<root>/unprotected/`) instead of overwriting `Data/BasicData/*.dat` in-place.
  const basicDataDir = path.join(dataDir, 'BasicData');
  for (const unprotDir of [path.join(dataDir, 'unprotected'), path.join(root, 'unprotected')]) {
    if (!fs.existsSync(unprotDir) || !fs.statSync(unprotDir).isDirectory()) continue;
    if (!isInsideDir(root, unprotDir)) continue;
    fs.mkdirSync(basicDataDir, { recursive: true });
    for (const ent of fs.readdirSync(unprotDir, { withFileTypes: true })) {
      if (!ent.isFile() || !/\.dat$/i.test(ent.name)) continue;
      const srcFile = path.join(unprotDir, ent.name);
      const dstFile = path.join(basicDataDir, ent.name);
      if (!isInsideDir(root, srcFile) || !isInsideDir(root, dstFile)) continue;
      const tmpDst = `${dstFile}.tmp.${process.pid}.${Date.now()}`;
      fs.copyFileSync(srcFile, tmpDst);
      fs.renameSync(tmpDst, dstFile);
      try {
        fs.unlinkSync(srcFile);
      } catch {
        // ignore
      }
      moves++;
    }
    try {
      if (fs.readdirSync(unprotDir).length === 0) {
        fs.rmdirSync(unprotDir);
      }
    } catch {
      // ignore
    }
  }

  return moves;
}

/**
 * Moves original `.wolf` archive files safely into `faptool_wolf_backup/archives/` and records
 * them in `faptool_wolf_backup/manifest.json` so:
 * 1. `Game.exe` reads the unpacked & translated loose `Data/` files instead of the stale `.wolf`.
 * 2. Clicking 「還原備份」(`restoreWolfGame`) restores all original `.wolf` archives byte-for-byte.
 */
export function backupUnpackedWolfArchives(
  gameDir: string,
  archivePaths: string[],
): string[] {
  const root = path.resolve(gameDir);
  if (archivePaths.length === 0) return [];

  const backupRoot = path.join(root, WOLF_BACKUP_DIR_NAME);
  const archivesBakDir = path.join(backupRoot, 'archives');
  const manifestPath = path.join(backupRoot, 'manifest.json');

  let manifest: WolfBackupManifest = {
    version: 1,
    createdFiles: [],
    patchedFiles: [],
    archivedWolfFiles: [],
  };
  if (fs.existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        manifest = {
          version: Number(parsed.version) || 1,
          createdFiles: Array.isArray(parsed.createdFiles) ? parsed.createdFiles : [],
          patchedFiles: Array.isArray(parsed.patchedFiles) ? parsed.patchedFiles : [],
          archivedWolfFiles: Array.isArray(parsed.archivedWolfFiles) ? parsed.archivedWolfFiles : [],
        };
      }
    } catch {
      // ignore corrupted manifest
    }
  }

  const movedRels: string[] = [];
  for (const rawArchive of archivePaths) {
    const absArchive = path.resolve(rawArchive);
    if (!isInsideDir(root, absArchive)) continue;
    if (!fs.existsSync(absArchive) || !fs.statSync(absArchive).isFile()) continue;

    const rel = path.relative(root, absArchive).replace(/\\/g, '/');
    const dstBak = path.resolve(archivesBakDir, rel);
    if (!isInsideDir(archivesBakDir, dstBak)) continue;

    fs.mkdirSync(path.dirname(dstBak), { recursive: true });
    if (fs.existsSync(dstBak)) {
      // Original archive backup already exists — remove duplicate active archive safely
      fs.unlinkSync(absArchive);
    } else {
      fs.renameSync(absArchive, dstBak);
    }
    if (!manifest.archivedWolfFiles) manifest.archivedWolfFiles = [];
    if (!manifest.archivedWolfFiles.includes(rel)) {
      manifest.archivedWolfFiles.push(rel);
    }
    movedRels.push(rel);
  }

  if (movedRels.length > 0) {
    fs.mkdirSync(backupRoot, { recursive: true });
    const tmp = `${manifestPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf8');
    fs.renameSync(tmp, manifestPath);
  }

  return movedRels;
}

function defaultExecTool(
  exePath: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    execFile(
      exePath,
      args,
      {
        cwd,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const code =
          err && typeof (err as NodeJS.ErrnoException & { code?: number | string }).code === 'number'
            ? Number((err as NodeJS.ErrnoException & { code?: number }).code)
            : err
              ? 1
              : 0;
        resolve({
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          exitCode: code,
        });
      },
    );
  });
}

function parseProtectionKeyFromOutput(output: string): string | undefined {
  const m = /Protection\s+key\s*:\s*([^\r\n]+)/i.exec(output);
  return m && m[1] ? m[1].trim() : undefined;
}

/**
 * Fully automatic WOLF RPG `Data.wolf` / `Data/*.wolf` unpacker pipeline:
 * 1. Inspects `gameDir`.
 * 2. Downloads `UberWolfCli.exe` automatically if missing (with `WolfDec.exe` fallback).
 * 3. Runs unpacker against `Game.exe` (for WolfPro auto-key) and/or `.wolf` files directly.
 * 4. Normalizes extracted `Data/` folder layout.
 * 5. Safely backs up original `.wolf` archives into `faptool_wolf_backup/archives/` so `Game.exe`
 *    reads the unpacked & translated `Data/` directory immediately.
 */
export async function unpackWolfGameArchives(
  gameDir: string,
  toolsDir: string,
  options: {
    backupArchives?: boolean;
    archiveBackupOnly?: boolean;
    onLog?: (msg: string) => void;
    fetchFn?: typeof fetch;
    execToolFn?: ExecToolFn;
    platform?: NodeJS.Platform;
    timeoutMs?: number;
  } = {},
): Promise<WolfUnpackResult> {
  const root = path.resolve(gameDir);
  const initial = inspectWolfGame(root);
  if (!initial) {
    throw new Error(`找不到有效的 WOLF RPG Editor 遊戲目錄：${gameDir}`);
  }

  const log = options.onLog || (() => {});
  const backupArchives = options.backupArchives !== false;
  const platform = options.platform ?? process.platform;
  const fetchFn = options.fetchFn ?? fetch;
  const execTool = options.execToolFn ?? defaultExecTool;
  const timeoutMs = options.timeoutMs ?? 120_000;

  // If already unpacked: move any lingering .wolf archives, and if BasicData/*.dat is still WolfPro-protected
  // on Windows (e.g. from an earlier single-pass unpack when Data.wolf masked WolfPro detection), run unprotect pass.
  if (!initial.unpackedDataRequired) {
    const moved =
      backupArchives && initial.wolfArchives.length > 0
        ? backupUnpackedWolfArchives(root, initial.wolfArchives)
        : [];
    let normMoves = normalizeUnpackedWolfLayout(root);
    let post = inspectWolfGame(root) || initial;
    let unprotKey: string | undefined;
    let usedTool: WolfUnpackToolKind | 'backup_only' | 'none' = moved.length > 0 ? 'backup_only' : 'none';

    if (!options.archiveBackupOnly && platform === 'win32' && post.hasProtectedDatFiles) {
      let uberExe = detectWolfUnpackTool(toolsDir, platform).uberwolf_path;
      if (!uberExe) {
        try {
          const inst = await installWolfUnpackTool(toolsDir, 'UberWolfCli', fetchFn);
          uberExe = inst.tool_path;
        } catch {
          uberExe = '';
        }
      }
      const primaryExe = uberExe ? findPrimaryGameExe(root) : null;
      if (uberExe && primaryExe) {
        log(`WOLF RPG 自動解密：使用 UberWolfCli 解除 ${path.basename(primaryExe)} 的 WolfPro BasicData 保護...`);
        const ru = await execTool(uberExe, ['-o', '-u', '-x', primaryExe], root, timeoutMs);
        unprotKey = parseProtectionKeyFromOutput(`${ru.stdout}\n${ru.stderr}`);
        normMoves += normalizeUnpackedWolfLayout(root);
        post = inspectWolfGame(root) || post;
        usedTool = 'UberWolfCli';
      }
    }

    return {
      ok: true,
      already_unpacked: usedTool !== 'UberWolfCli',
      tool_used: usedTool,
      map_count: post.mapFiles.length,
      db_count: post.dbFiles.length,
      has_common_event: Boolean(post.commonEventFile),
      archived_backups: moved,
      normalized_moves: normMoves,
      detected_encoding: post.detectedEncoding,
      version_hint: post.wolfVersionHint,
      ...(unprotKey ? { protection_key: unprotKey } : {}),
    };
  }

  if (options.archiveBackupOnly) {
    throw new Error('目前尚未解出 Data/BasicData/*.dat 或 Data/MapData/*.mps，無法直接移除封包；請先執行自動解包。');
  }

  if (platform !== 'win32') {
    throw new Error(
      '自動解包 Data.wolf（UberWolfCli / WolfDec）僅支援在 Windows 電腦本機執行；請於 Windows 版 FapTool 點擊「掃描」或「一鍵自動解包」即可全自動完成。',
    );
  }

  const originalArchives = [...initial.wolfArchives];
  let totalNormalizedMoves = 0;
  let toolUsed: WolfUnpackToolKind = 'UberWolfCli';
  let protectionKey: string | undefined;
  let lastErrorDetail = '';

  const tryVerifySuccess = () => {
    totalNormalizedMoves += normalizeUnpackedWolfLayout(root);
    const after = inspectWolfGame(root);
    return after && !after.unpackedDataRequired ? after : null;
  };

  // --- Stage 1: Primary tool UberWolfCli (supports WOLF v2.x, v3.x, WolfPro & WolfX) ---
  let status = detectWolfUnpackTool(toolsDir, platform);
  let uberPath = status.uberwolf_path;
  if (!uberPath) {
    try {
      log('WOLF RPG 自動解包：正在從官方 GitHub 下載 UberWolfCli.exe...');
      const inst = await installWolfUnpackTool(toolsDir, 'UberWolfCli', fetchFn);
      uberPath = inst.tool_path;
      log(`WOLF RPG 自動解包：UberWolfCli (${inst.version}) 下載完成`);
    } catch (err) {
      lastErrorDetail = err instanceof Error ? err.message : String(err);
      log(`WOLF RPG 自動解包：下載 UberWolfCli 失敗（${lastErrorDetail}），將嘗試備援 WolfDec`);
    }
  }

  let verified = null;
  if (uberPath) {
    const primaryExe = findPrimaryGameExe(root);
    // Attempt 1A: Pass Game.exe / GamePro.exe so UberWolfCli auto-discovers WolfPro keys & unpacks all archives
    if (primaryExe) {
      log(`WOLF RPG 自動解包：使用 UberWolfCli 解包 ${path.basename(primaryExe)} 與封包...`);
      const r1 = await execTool(uberPath, ['-o', '-u', '-x', primaryExe], root, timeoutMs);
      protectionKey = parseProtectionKeyFromOutput(`${r1.stdout}\n${r1.stderr}`) || protectionKey;
      verified = tryVerifySuccess();
      if (!verified && (r1.stderr || r1.stdout)) {
        lastErrorDetail = (r1.stderr || r1.stdout).trim().slice(0, 260);
      }
    }

    // Attempt 1B: Pass .wolf archive files directly if Game.exe mode didn't unpack them
    if (!verified && originalArchives.length > 0) {
      log(`WOLF RPG 自動解包：直接以 UberWolfCli 解包 ${originalArchives.map((p) => path.basename(p)).join(', ')}...`);
      const r2 = await execTool(uberPath, ['-o', '-u', '-x', ...originalArchives], root, timeoutMs);
      protectionKey = parseProtectionKeyFromOutput(`${r2.stdout}\n${r2.stderr}`) || protectionKey;
      verified = tryVerifySuccess();
      if (!verified && (r2.stderr || r2.stdout)) {
        lastErrorDetail = (r2.stderr || r2.stdout).trim().slice(0, 260);
      }
    }
  }

  // --- Stage 2: Fallback tool WolfDec (Sinflower/WolfDec) ---
  if (!verified) {
    status = detectWolfUnpackTool(toolsDir, platform);
    let wolfDecPath = status.wolfdec_path;
    if (!wolfDecPath) {
      try {
        log('WOLF RPG 自動解包：正在從官方 GitHub 下載備援工具 WolfDec.exe...');
        const inst = await installWolfUnpackTool(toolsDir, 'WolfDec', fetchFn);
        wolfDecPath = inst.tool_path;
        log(`WOLF RPG 自動解包：WolfDec (${inst.version}) 下載完成`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        lastErrorDetail = lastErrorDetail ? `${lastErrorDetail}；備援 WolfDec 失敗：${msg}` : msg;
      }
    }

    if (wolfDecPath && originalArchives.length > 0) {
      toolUsed = 'WolfDec';
      log(`WOLF RPG 自動解包：使用備援 WolfDec 解包 ${originalArchives.map((p) => path.basename(p)).join(', ')}...`);
      const r3 = await execTool(wolfDecPath, originalArchives, root, timeoutMs);
      verified = tryVerifySuccess();
      if (!verified && (r3.stderr || r3.stdout)) {
        lastErrorDetail = (r3.stderr || r3.stdout).trim().slice(0, 260);
      }
    }
  }

  if (!verified) {
    throw new Error(
      `自動解包 ${originalArchives.map((p) => path.basename(p)).join(', ')} 未能解出 Data/BasicData/*.dat 或 Data/MapData/*.mps` +
        (lastErrorDetail ? `（${lastErrorDetail}）` : '（可能是特製加密金鑰封包）'),
    );
  }

  // Only back up/move original .wolf files AFTER confirming valid unpacked Data/ exists!
  const archivedBackups = backupArchives
    ? backupUnpackedWolfArchives(root, originalArchives)
    : [];

  // Two-pass WolfPro unprotect fix:
  // When `<root>/Data.wolf` existed during Pass 1, `UberWolfCli` treated `<root>` as `m_dataAsFile = true`,
  // which prevented `WolfPro` from seeing the newly extracted `Data/` key files and skipped `-u` / `-x`!
  // Now that `<root>/Data.wolf` has been moved to `faptool_wolf_backup/archives/`, run Pass 2 if needed.
  let postArchiveInfo = inspectWolfGame(root) || verified;
  if (uberPath && (postArchiveInfo.hasProtectedDatFiles || postArchiveInfo.wolfArchives.length > 0)) {
    const primaryExe = findPrimaryGameExe(root);
    if (primaryExe) {
      log(`WOLF RPG 自動解密：正在解除 WolfPro 資料表保護與內部封包 (${path.basename(primaryExe)})...`);
      const rPass2 = await execTool(uberPath, ['-o', '-u', '-x', primaryExe], root, timeoutMs);
      protectionKey = parseProtectionKeyFromOutput(`${rPass2.stdout}\n${rPass2.stderr}`) || protectionKey;
      totalNormalizedMoves += normalizeUnpackedWolfLayout(root);
      const afterPass2 = inspectWolfGame(root);
      if (afterPass2 && backupArchives && afterPass2.wolfArchives.length > 0) {
        archivedBackups.push(...backupUnpackedWolfArchives(root, afterPass2.wolfArchives));
      }
      postArchiveInfo = inspectWolfGame(root) || afterPass2 || postArchiveInfo;
    }
  }

  const finalInfo = postArchiveInfo;
  log(
    `WOLF RPG 自動解包完成 [${toolUsed}]：共解出地圖 ${finalInfo.mapFiles.length} 個、資料庫 ${finalInfo.dbFiles.length} 個` +
      (archivedBackups.length > 0
        ? `，已自動備份原封包 (${archivedBackups.join(', ')}) 至 ${WOLF_BACKUP_DIR_NAME}/archives/ 以讓遊戲直接讀取繁體 Data/`
        : ''),
  );

  return {
    ok: true,
    tool_used: toolUsed,
    map_count: finalInfo.mapFiles.length,
    db_count: finalInfo.dbFiles.length,
    has_common_event: Boolean(finalInfo.commonEventFile),
    archived_backups: archivedBackups,
    normalized_moves: totalNormalizedMoves,
    detected_encoding: finalInfo.detectedEncoding,
    version_hint: finalInfo.wolfVersionHint,
    ...(protectionKey ? { protection_key: protectionKey } : {}),
  };
}
