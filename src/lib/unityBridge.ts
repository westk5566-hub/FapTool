/**
 * XUnity.AutoTranslator live CustomTranslate bridge, AutoTranslatorConfig.ini configurator,
 * and safe official BepInEx + XUnity.AutoTranslator installer for Unity games.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { getCachePath, TranslationCache } from './cache';
import { isR18Text } from './prompts';
import { translateEntries, type TranslatorConfig } from './translator';
import {
  escapeXUnityLinePart,
  exportFapToolXUnityDictionary,
  FAPTOOL_XUNITY_DICT_FILE,
  inspectUnityGame,
  normalizeXUnityLangCode,
  shouldTranslateUnityText,
} from './unityParser';

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'codeload.github.com',
  'builds.bepinex.dev',
]);

export interface UnityLiveStats {
  totalRequests: number;
  cacheHits: number;
  aiTranslated: number;
  errorCount: number;
  lastError: string;
  lastSourcePreview: string;
  lastTextPreview: string;
  lastUpdatedAt: number;
}

const LIVE_STATS_BY_GAME = new Map<string, UnityLiveStats>();
const IN_FLIGHT_TRANSLATIONS = new Map<string, Promise<string>>();

export function getUnityLiveStats(gameId: string): UnityLiveStats {
  return (
    LIVE_STATS_BY_GAME.get(gameId) ?? {
      totalRequests: 0,
      cacheHits: 0,
      aiTranslated: 0,
      errorCount: 0,
      lastError: '',
      lastSourcePreview: '',
      lastTextPreview: '',
      lastUpdatedAt: 0,
    }
  );
}

function recordUnityLiveStat(
  gameId: string,
  kind: 'cache' | 'ai',
  sourcePreview: string,
  translatedPreview: string,
): void {
  const cur = getUnityLiveStats(gameId);
  cur.totalRequests++;
  if (kind === 'cache') cur.cacheHits++;
  else cur.aiTranslated++;
  cur.lastError = '';
  cur.lastSourcePreview = sourcePreview.replace(/\s+/g, ' ').slice(0, 48);
  cur.lastTextPreview = translatedPreview.replace(/\s+/g, ' ').slice(0, 60);
  cur.lastUpdatedAt = Date.now();
  LIVE_STATS_BY_GAME.set(gameId, cur);
}

export function recordUnityLiveError(gameId: string, message: string): void {
  if (!gameId) return;
  const cur = getUnityLiveStats(gameId);
  cur.totalRequests++;
  cur.errorCount++;
  cur.lastError = String(message || '翻譯錯誤').replace(/\s+/g, ' ').slice(0, 140);
  cur.lastUpdatedAt = Date.now();
  LIVE_STATS_BY_GAME.set(gameId, cur);
}

export function computeUnityBridgeToken(instanceId: string, gameId: string): string {
  return crypto
    .createHmac('sha256', `${instanceId || 'faptool'}:unity_bridge`)
    .update(gameId, 'utf8')
    .digest('hex')
    .slice(0, 24);
}

export function verifyUnityBridgeToken(instanceId: string, gameId: string, provided: string): boolean {
  if (!provided || !gameId || !instanceId) return false;
  // Also tolerate legacy INIs where XUnity appended "?from=ja" directly onto the token query param
  const cleanProvided = provided.trim().replace(/\?.*$/, '');
  const expected = computeUnityBridgeToken(instanceId, gameId);
  const a = Buffer.from(cleanProvided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * IMPORTANT: XUnity.AutoTranslator's CustomTranslateEndpoint formats requests with:
 *   string.Format("{0}?from={1}&to={2}&text={3}", Url, from, to, text)
 * Therefore `Url` MUST NOT contain any `?` query string; gameId & token belong in the path.
 */
export function buildUnityCustomTranslateUrl(
  port: number,
  gameId: string,
  instanceId: string,
): string {
  const token = computeUnityBridgeToken(instanceId, gameId);
  return `http://127.0.0.1:${port}/api/unity/translate/${encodeURIComponent(gameId)}/${encodeURIComponent(token)}`;
}

export interface BepInExLogSummary {
  log_exists: boolean;
  bepinex_version: string;
  xunity_loaded: boolean;
  endpoint_ready: boolean;
  recent_errors: string[];
  updated_at: number;
}

export function readBepInExLogSummary(gameRoot: string): BepInExLogSummary {
  const empty: BepInExLogSummary = {
    log_exists: false,
    bepinex_version: '',
    xunity_loaded: false,
    endpoint_ready: false,
    recent_errors: [],
    updated_at: 0,
  };
  if (!gameRoot) return empty;
  const logPath = path.join(gameRoot, 'BepInEx', 'LogOutput.log');
  if (!fs.existsSync(logPath)) return empty;
  try {
    const st = fs.statSync(logPath);
    const fd = fs.openSync(logPath, 'r');
    const maxRead = 64 * 1024;
    const readLen = Math.min(st.size, maxRead);
    const buf = Buffer.alloc(readLen);
    fs.readSync(fd, buf, 0, readLen, Math.max(0, st.size - readLen));
    fs.closeSync(fd);
    const text = buf.toString('utf8');
    const verMatch = /BepInEx\s+([0-9]+\.[0-9]+\.[0-9]+[^\s\r\n]*)/i.exec(text);
    const lines = text.split(/\r?\n/);
    const xunityLoaded = lines.some(
      (l) => /XUnity\.AutoTranslator/i.test(l) && /(?:Loading|Loaded|Initializing|AutoTranslator)/i.test(l),
    );
    const endpointReady = lines.some(
      (l) => /CustomTranslate|Custom \(127\.0\.0\.1\)|CustomTranslateEndpoint/i.test(l),
    );
    const recentErrors = lines
      .filter((l) => /\[Error\s*:/i.test(l) || /\[Fatal\s*:/i.test(l))
      .slice(-4)
      .map((l) => l.trim().slice(0, 180));
    return {
      log_exists: true,
      bepinex_version: verMatch ? verMatch[1].trim() : '',
      xunity_loaded: xunityLoaded,
      endpoint_ready: endpointReady,
      recent_errors: recentErrors,
      updated_at: Math.floor(st.mtimeMs),
    };
  } catch {
    return empty;
  }
}

/**
 * Non-destructively updates INI section/key pairs while preserving all unrelated comments and keys.
 */
export function upsertIniValues(
  rawIni: string,
  updates: Record<string, Record<string, string>>,
): string {
  const eol = rawIni.includes('\r\n') ? '\r\n' : '\n';
  const lines = rawIni ? rawIni.replace(/^\uFEFF/, '').split(/\r?\n/) : [];
  const pending = new Map<string, Map<string, string>>();
  for (const [sec, kv] of Object.entries(updates)) {
    const map = new Map<string, string>();
    for (const [k, v] of Object.entries(kv)) {
      map.set(k.toLowerCase(), `${k}=${v}`);
    }
    pending.set(sec.toLowerCase(), map);
  }

  const out: string[] = [];
  let currentSec = '';

  const flushSection = (secKey: string) => {
    const rem = pending.get(secKey);
    if (!rem || rem.size === 0) return;
    for (const line of rem.values()) {
      out.push(line);
    }
    rem.clear();
  };

  for (const line of lines) {
    const secMatch = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (secMatch) {
      if (currentSec) flushSection(currentSec);
      currentSec = secMatch[1].trim().toLowerCase();
      out.push(line);
      continue;
    }
    if (currentSec) {
      const rem = pending.get(currentSec);
      if (rem) {
        const kvMatch = /^\s*([^=;#]+?)\s*=/.exec(line);
        if (kvMatch) {
          const keyLow = kvMatch[1].trim().toLowerCase();
          if (rem.has(keyLow)) {
            out.push(rem.get(keyLow)!);
            rem.delete(keyLow);
            continue;
          }
        }
      }
    }
    out.push(line);
  }

  if (currentSec) flushSection(currentSec);

  // Append any brand-new sections that did not exist in the original INI
  for (const [secName, kv] of Object.entries(updates)) {
    const rem = pending.get(secName.toLowerCase());
    if (rem && rem.size > 0) {
      if (out.length > 0 && out[out.length - 1].trim() !== '') {
        out.push('');
      }
      out.push(`[${secName}]`);
      for (const k of Object.keys(kv)) {
        const line = rem.get(k.toLowerCase());
        if (line) out.push(line);
      }
      rem.clear();
    }
  }

  return out.join(eol) + eol;
}

export interface ConfigureXUnityResult {
  config_path: string;
  endpoint_url: string;
  dict_path: string;
  exported_count: number;
  lang_code: string;
}

/**
 * Configures AutoTranslatorConfig.ini to route live translations through FapTool's
 * local CustomTranslate endpoint and syncs all validated cached translations to disk.
 */
export function configureXUnityBridge(opts: {
  gameDir: string;
  gameId: string;
  instanceId: string;
  port: number;
  targetLang: string;
}): ConfigureXUnityResult {
  const info = inspectUnityGame(opts.gameDir);
  if (!info) {
    throw new Error(`找不到 Unity 遊戲目錄：${opts.gameDir}`);
  }
  if (info.engine === 'Unity-WebGL') {
    throw new Error('Unity WebGL 網頁版遊戲不需要 BepInEx / XUnity 橋接，請直接使用靜態翻譯與瀏覽器試玩。');
  }

  const langCode = normalizeXUnityLangCode(opts.targetLang);
  const endpointUrl = buildUnityCustomTranslateUrl(opts.port, opts.gameId, opts.instanceId);
  const configPath = info.xunityConfigPath || path.join(info.rootDir, 'BepInEx', 'config', 'AutoTranslatorConfig.ini');

  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const existingIni = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  const overrideFont = langCode === 'zh-CN' ? 'Microsoft YaHei' : 'Microsoft JhengHei';

  const updatedIni = upsertIniValues(existingIni, {
    Service: {
      Endpoint: 'CustomTranslate',
      FallbackEndpoint: '',
    },
    General: {
      Language: langCode,
      FromLanguage: 'ja',
    },
    Files: {
      Directory: `Translation\\{Lang}\\Text`,
      OutputFile: `Translation\\{Lang}\\Text\\_AutoGeneratedTranslations.txt`,
    },
    TextFrameworks: {
      EnableUGUI: 'True',
      EnableNGUI: 'True',
      EnableTextMeshPro: 'True',
      EnableTextMesh: 'True',
      EnableIMGUI: 'True',
      EnableUIElements: 'True',
      EnableFairyGUI: 'True',
    },
    Behaviour: {
      MaxCharactersPerTranslation: '500',
      IgnoreWhitespaceInDialogue: 'True',
      EnableBatching: 'False',
      ReloadTranslationsOnFileChange: 'True',
      OverrideFont: overrideFont,
      FallbackFontTextMeshPro: overrideFont,
      ResizeUILineSpacingScale: '0.95',
    },
    Custom: {
      Url: endpointUrl,
      EnableShortDelay: 'True',
      DisableSpamChecks: 'True',
    },
  });

  const tmpIni = `${configPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpIni, updatedIni, 'utf8');
  fs.renameSync(tmpIni, configPath);

  // Sync validated cached translations into _FapToolTranslations.txt
  const cache = new TranslationCache(getCachePath(info.rootDir));
  const mapping = cache.getAllMap(opts.targetLang || '繁體中文');
  const exported = exportFapToolXUnityDictionary(info.rootDir, mapping, opts.targetLang || '繁體中文');

  return {
    config_path: configPath,
    endpoint_url: endpointUrl,
    dict_path: exported?.path || '',
    exported_count: exported?.count || 0,
    lang_code: langCode,
  };
}

/**
 * Safe Zip extraction with strict Zip-Slip traversal protection.
 */
async function extractZipSafely(zipBuffer: Buffer, destRoot: string): Promise<number> {
  const resolvedRoot = path.resolve(destRoot);
  const zip = await JSZip.loadAsync(zipBuffer);
  let extracted = 0;

  for (const [entryName, entry] of Object.entries(zip.files)) {
    const cleanRel = entryName.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanRel || cleanRel.includes('..')) {
      throw new Error(`偵測到不安全的壓縮檔路徑：${entryName}`);
    }
    const targetPath = path.resolve(resolvedRoot, cleanRel);
    if (targetPath !== resolvedRoot && !targetPath.startsWith(resolvedRoot + path.sep)) {
      throw new Error(`壓縮檔路徑越界（Zip-Slip 攔截）：${entryName}`);
    }
    if (entry.dir) {
      fs.mkdirSync(targetPath, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      const data = await entry.async('nodebuffer');
      fs.writeFileSync(targetPath, data);
      extracted++;
    }
  }
  return extracted;
}

async function safeOfficialDownload(
  url: string,
  accept = 'application/octet-stream',
  timeoutMs = 120_000,
): Promise<Buffer> {
  let currentUrl = url;
  for (let hop = 0; hop < 6; hop++) {
    const parsed = new URL(currentUrl);
    if (parsed.protocol !== 'https:' || !ALLOWED_DOWNLOAD_HOSTS.has(parsed.hostname.toLowerCase())) {
      throw new Error(`已拒絕非官方下載來源：${parsed.hostname}`);
    }
    const resp = await fetch(currentUrl, {
      redirect: 'manual',
      headers: {
        'User-Agent': 'FapTool-UnityBridge/1.0',
        Accept: accept,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location');
      if (!loc) throw new Error('下載重導向缺少目標位址');
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }
    if (!resp.ok) {
      throw new Error(`下載失敗 (HTTP ${resp.status}): ${currentUrl}`);
    }
    return Buffer.from(await resp.arrayBuffer());
  }
  throw new Error('下載重導向次數過多');
}

export interface GithubReleaseAsset {
  name: string;
  browser_download_url: string;
}

export interface GithubReleaseRecord {
  tag_name?: string;
  prerelease?: boolean;
  assets?: GithubReleaseAsset[];
}

export function parseBepInExBeArtifactUrl(
  html: string,
  archTag: 'x64' | 'x86',
  baseUrl = 'https://builds.bepinex.dev/projects/bepinex_be',
): { name: string; url: string } | null {
  const re = new RegExp(
    `href=["']([^"'<>]*BepInEx[-_]Unity[._-]?IL2CPP[-_]win[-_]${archTag}[^"'<>]*\\.zip)["']`,
    'ig',
  );
  const match = re.exec(html);
  if (!match || !match[1]) return null;
  const resolved = new URL(match[1], baseUrl).toString();
  const parsed = new URL(resolved);
  if (parsed.protocol !== 'https:' || !ALLOWED_DOWNLOAD_HOSTS.has(parsed.hostname.toLowerCase())) {
    return null;
  }
  const name = decodeURIComponent(path.posix.basename(parsed.pathname) || `BepInEx-Unity.IL2CPP-win-${archTag}.zip`);
  return { name, url: resolved };
}

export function selectBepInExIl2CppAsset(
  releases: GithubReleaseRecord[],
  archTag: 'x64' | 'x86',
): GithubReleaseAsset | null {
  // Modern BepInEx 6 pre-release naming: BepInEx-Unity.IL2CPP-win-x64-6.0.0-pre.2.zip
  const modernRe = new RegExp(
    `^BepInEx[-_]Unity[._-]IL2CPP[-_]win[-_]${archTag}[-_].*\\.zip$`,
    'i',
  );
  // Legacy BepInEx 6 pre.1 naming: BepInEx_UnityIL2CPP_x64_6.0.0-pre.1.zip
  const legacyRe = new RegExp(
    `^BepInEx[-_]Unity[._-]?IL2CPP[-_](?:win[-_])?${archTag}[-_].*\\.zip$`,
    'i',
  );

  for (const rel of releases) {
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    const hit = assets.find(
      (a) => modernRe.test(a.name) && !/(?:linux|macos|osx)/i.test(a.name),
    );
    if (hit) return hit;
  }
  for (const rel of releases) {
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    const hit = assets.find(
      (a) => legacyRe.test(a.name) && !/(?:linux|macos|osx)/i.test(a.name),
    );
    if (hit) return hit;
  }
  return null;
}

export function selectBepInExMonoAsset(
  releases: GithubReleaseRecord[],
  archTag: 'x64' | 'x86',
): GithubReleaseAsset | null {
  const winRe = new RegExp(`^BepInEx[-_]win[-_]${archTag}[-_].*\\.zip$`, 'i');
  const genericRe = new RegExp(`^BepInEx[-_]${archTag}[-_].*\\.zip$`, 'i');
  for (const rel of releases) {
    if (rel.prerelease) continue;
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    const hit =
      assets.find((a) => winRe.test(a.name) && !/(?:linux|macos|osx|il2cpp|net\.)/i.test(a.name)) ||
      assets.find((a) => genericRe.test(a.name) && !/(?:linux|macos|osx|il2cpp|net\.)/i.test(a.name));
    if (hit) return hit;
  }
  return null;
}

export function selectXUnityAsset(
  releases: GithubReleaseRecord[],
  isIl2Cpp: boolean,
): GithubReleaseAsset | null {
  for (const rel of releases) {
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    const hit = isIl2Cpp
      ? assets.find((a) => /^XUnity\.AutoTranslator-BepInEx-IL2CPP-.*\.zip$/i.test(a.name))
      : assets.find(
          (a) =>
            /^XUnity\.AutoTranslator-BepInEx-5\..*\.zip$/i.test(a.name) ||
            (/^XUnity\.AutoTranslator-BepInEx-\d/i.test(a.name) && !/IL2CPP/i.test(a.name)),
        );
    if (hit) return hit;
  }
  return null;
}

async function fetchGithubReleases(repo: string, includePrerelease = false): Promise<GithubReleaseRecord[]> {
  const apiUrl = includePrerelease
    ? `https://api.github.com/repos/${repo}/releases?per_page=30`
    : `https://api.github.com/repos/${repo}/releases/latest`;
  const buf = await safeOfficialDownload(apiUrl, 'application/vnd.github+json');
  const parsed = JSON.parse(buf.toString('utf8')) as GithubReleaseRecord | GithubReleaseRecord[];
  return Array.isArray(parsed) ? parsed : [parsed];
}

async function resolveIl2CppBepInExDownload(archTag: 'x64' | 'x86'): Promise<{ name: string; url: string }> {
  // 1. Try official BepInEx 6 Bleeding Edge server first (best compatibility for modern Unity IL2CPP)
  try {
    const bePage = await safeOfficialDownload(
      'https://builds.bepinex.dev/projects/bepinex_be',
      'text/html,application/xhtml+xml',
      12_000,
    );
    const beArtifact = parseBepInExBeArtifactUrl(bePage.toString('utf8'), archTag);
    if (beArtifact) {
      return beArtifact;
    }
  } catch {
    // builds.bepinex.dev can occasionally return 502/timeout — seamlessly fall back to GitHub Releases
  }

  // 2. Fall back to official GitHub BepInEx/BepInEx pre-releases (e.g. v6.0.0-pre.2)
  const releases = await fetchGithubReleases('BepInEx/BepInEx', true);
  const ghAsset = selectBepInExIl2CppAsset(releases, archTag);
  if (ghAsset) {
    return { name: ghAsset.name, url: ghAsset.browser_download_url };
  }

  throw new Error(
    `此遊戲為 Unity IL2CPP (${archTag})，目前無法從 builds.bepinex.dev 或 GitHub 取得 BepInEx 6 IL2CPP 安裝檔；請稍後重試，或手動下載解壓至遊戲根目錄後再按「同步 XUnity 橋接設定」。`,
  );
}

export interface InstallXUnityResult {
  bepinex_installed: boolean;
  xunity_installed: boolean;
  files_extracted: number;
  bridge: ConfigureXUnityResult;
  notes: string[];
}

/**
 * Downloads & installs official BepInEx + XUnity.AutoTranslator into a Desktop Unity game,
 * then immediately configures AutoTranslatorConfig.ini to point at FapTool.
 */
export async function installXUnityStack(opts: {
  gameDir: string;
  gameId: string;
  instanceId: string;
  port: number;
  targetLang: string;
  force?: boolean;
}): Promise<InstallXUnityResult> {
  const info = inspectUnityGame(opts.gameDir);
  if (!info) {
    throw new Error(`找不到 Unity 遊戲目錄：${opts.gameDir}`);
  }
  if (info.engine === 'Unity-WebGL') {
    throw new Error('Unity WebGL 不需要安裝 BepInEx / XUnity。');
  }

  const archTag: 'x64' | 'x86' = info.arch === 'x86' ? 'x86' : 'x64';
  const forceReinstall = Boolean(opts.force);
  const notes: string[] = [];
  let filesExtracted = 0;

  if (!info.hasBepInEx || forceReinstall) {
    if (info.engine === 'Unity-IL2CPP') {
      const il2cppDownload = await resolveIl2CppBepInExDownload(archTag);
      const zipBuf = await safeOfficialDownload(il2cppDownload.url);
      filesExtracted += await extractZipSafely(zipBuf, info.rootDir);
      notes.push(`已安裝 ${il2cppDownload.name}`);
    } else {
      const releases = await fetchGithubReleases('BepInEx/BepInEx', false);
      const monoAsset = selectBepInExMonoAsset(releases, archTag);
      if (!monoAsset) {
        throw new Error(`找不到 BepInEx 5 (${archTag}) 官方安裝檔`);
      }
      const zipBuf = await safeOfficialDownload(monoAsset.browser_download_url);
      filesExtracted += await extractZipSafely(zipBuf, info.rootDir);
      notes.push(`已安裝 ${monoAsset.name}`);
    }
  } else {
    notes.push('已偵測到既有 BepInEx，保留原本版本');
  }

  if (!info.hasXUnity || forceReinstall) {
    const xReleases = await fetchGithubReleases('bbepis/XUnity.AutoTranslator', false);
    const xAsset = selectXUnityAsset(xReleases, info.engine === 'Unity-IL2CPP');
    if (!xAsset) {
      throw new Error('找不到對應版本的 XUnity.AutoTranslator 官方安裝檔');
    }
    const zipBuf = await safeOfficialDownload(xAsset.browser_download_url);
    filesExtracted += await extractZipSafely(zipBuf, info.rootDir);
    notes.push(`已安裝 ${xAsset.name}`);
  } else {
    notes.push('已偵測到既有 XUnity.AutoTranslator');
  }

  const bridge = configureXUnityBridge(opts);
  const refreshed = inspectUnityGame(info.rootDir);

  return {
    bepinex_installed: Boolean(refreshed?.hasBepInEx),
    xunity_installed: Boolean(refreshed?.hasXUnity),
    files_extracted: filesExtracted,
    bridge,
    notes,
  };
}

function appendSingleXUnityDictEntry(
  gameRoot: string,
  targetLang: string,
  src: string,
  dst: string,
): void {
  try {
    const info = inspectUnityGame(gameRoot);
    if (!info || info.engine === 'Unity-WebGL') return;
    if (!info.hasBepInEx && !info.hasXUnity && !fs.existsSync(info.xunityTranslationDir)) return;
    const langCode = normalizeXUnityLangCode(targetLang);
    const textDir = path.join(info.xunityTranslationDir, langCode, 'Text');
    fs.mkdirSync(textDir, { recursive: true });
    const dictPath = path.join(textDir, FAPTOOL_XUNITY_DICT_FILE);
    fs.appendFileSync(dictPath, `${escapeXUnityLinePart(src)}=${escapeXUnityLinePart(dst)}\r\n`, 'utf8');
  } catch {
    // Non-fatal: cache already saved it
  }
}

/**
 * Handles a live translation request from XUnity.AutoTranslator's CustomTranslate endpoint.
 * Checks per-game cache first, deduplicates concurrent identical texts, translates via
 * FapTool's Gemini + DeepSeek + active style pipeline, and persists to cache & dictionary.
 */
export async function translateUnityLiveText(opts: {
  gameDir: string;
  gameId: string;
  text: string;
  translatorConfig: TranslatorConfig;
  onLog?: (msg: string) => void;
}): Promise<{ translated: string; fromCache: boolean }> {
  const rawText = String(opts.text ?? '');
  if (!rawText.trim() || !shouldTranslateUnityText(rawText)) {
    return { translated: rawText, fromCache: true };
  }

  const info = inspectUnityGame(opts.gameDir);
  const resolvedRoot = info ? info.rootDir : path.resolve(opts.gameDir);
  const targetLang = opts.translatorConfig.targetLang || '繁體中文';
  const cache = new TranslationCache(getCachePath(resolvedRoot));

  const cached = cache.get(rawText, targetLang);
  if (cached !== null) {
    recordUnityLiveStat(opts.gameId, 'cache', rawText, cached);
    return { translated: cached, fromCache: true };
  }

  const flightKey = `${resolvedRoot}\0${targetLang}\0${rawText}`;
  const existingFlight = IN_FLIGHT_TRANSLATIONS.get(flightKey);
  if (existingFlight) {
    const translated = await existingFlight;
    return { translated, fromCache: false };
  }

  const task = (async (): Promise<string> => {
    const category = isR18Text(rawText)
      ? 'r18'
      : rawText.length >= 16 || /[。！？…「」\n]/.test(rawText)
        ? 'dialogue'
        : 'ui';
    const liveCfg: TranslatorConfig = {
      ...opts.translatorConfig,
      batchSize: 1,
      concurrency: 1,
      maxRetries: 2,
      timeoutSec: Math.min(35, opts.translatorConfig.timeoutSec || 35),
      // Keep real-time gameplay snappy: only run Pass 2 polish on longer story/R18 lines
      twoPass: Boolean(opts.translatorConfig.twoPass && rawText.length >= 14),
    };
    const resMap = await translateEntries(
      [{ text: rawText, category }],
      liveCfg,
      cache,
    );
    const out = resMap[rawText];
    if (out && out.trim() && out !== rawText) {
      recordUnityLiveStat(opts.gameId, 'ai', rawText, out);
      appendSingleXUnityDictEntry(resolvedRoot, targetLang, rawText, out);
      opts.onLog?.(
        `[Unity 即時譯] ${rawText.replace(/\n/g, ' ').slice(0, 26)} → ${out.replace(/\n/g, ' ').slice(0, 48)}`,
      );
      return out;
    }
    const failReason =
      cache.getRecord(rawText, targetLang)?.failReason ||
      '模型未回傳有效譯文（請檢查 API Key、端點或模型名稱）';
    recordUnityLiveError(opts.gameId, failReason);
    opts.onLog?.(`[Unity 即時譯失敗] ${failReason}`);
    return rawText;
  })();

  IN_FLIGHT_TRANSLATIONS.set(flightKey, task);
  try {
    const translated = await task;
    return { translated, fromCache: false };
  } finally {
    IN_FLIGHT_TRANSLATIONS.delete(flightKey);
  }
}
