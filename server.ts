/**
 * FapTool Express Web UI & REST API server for RPG Maker MV/MZ translation.
 * Listens on 0.0.0.0:3000 as required by AI Studio runtime.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import JSZip from 'jszip';

import { getCachePath, TranslationCache } from './src/lib/cache';
import {
  type AppConfig,
  loadConfig,
  loadGameProfile,
  saveConfig,
  saveGameProfile,
} from './src/lib/configManager';
import { type ControlCodeMode, protectControlCodes } from './src/lib/controlCodes';
import { applyTcFont, ensureNotoSansTc, restoreTcFont } from './src/lib/fontManager';
import { renderPlayShellHtml, renderPortalHtml } from './src/lib/lanPortal';
import {
  detectEngine,
  extractRjCode,
  findWebRoot,
  GameLibrary,
} from './src/lib/library';
import { DeviceRegistry } from './src/lib/deviceRegistry';
import {
  classifyRemotePlayOnlyRequest,
  clearSessionCookie,
  generateQrSvg,
  hashAccessPin,
  isAccessGateActive,
  isDirectLocalHostRequest,
  isLocalAdminRequest,
  isPinLockActive,
  isRequestAuthenticated,
  isSensitiveGameInternalPath,
  normalizeRemoteHttpsUrl,
  renderPairConfirmHtml,
  renderPinUnlockHtml,
  resolveAiStudioPreviewHost,
  resolveAuthenticatedDevice,
  sanitizeRemoteNextPath,
  setSessionCookie,
  verifyAccessPin,
  verifySameOriginMutation,
} from './src/lib/mobileAccess';
import {
  applyWindowsFirewallFix,
  checkWindowsFirewallStatus,
  isValidIpv4,
  runConnectionDiagnostics,
  selectBestLanIp,
} from './src/lib/networkManager';
import {
  deleteSaveSlot,
  listSaveSlots,
  readSaveBundle,
  readSaveSlot,
  renderSaveSyncBridgeJs,
  writeSaveSlot,
} from './src/lib/saveSync';
import {
  decodeTextBufferSmart,
  healMutatedPluginFileIfNeeded,
  renderServablePluginsJs,
} from './src/lib/pluginsConfig';
import {
  buildRoleModelCatalogs,
  discoverGeminiModels,
  estimateCostAndTime,
  GEMINI_MODEL_CATALOG,
} from './src/lib/pricing';
import {
  composeStylePrompts,
  DEFAULT_STYLE_ID,
  getBuiltinPromptStyle,
  normalizePromptStyles,
  R18_SYSTEM_PROMPT,
  resolveActivePromptStyle,
  sanitizeStyleId,
  UI_SYSTEM_PROMPT,
  type PromptStylePreset,
} from './src/lib/prompts';
import {
  installMenuHookPlugin,
  MENU_HOOK_PLUGIN_FILE,
  restoreMenuHookPlugin,
} from './src/lib/menuHookPlugin';
import {
  installQolPlugin,
  renderQolPluginJs,
  restoreQolPlugin,
} from './src/lib/qolPlugin';
import {
  detectRpgmEngine,
  discoverRpgmGames,
  extractDatabaseTerms,
  extractEntries,
  extractPluginMenuStrings,
  findDataDir,
  hasBackupDir,
  patchGame,
  restoreDataDir,
  type TextEntry,
} from './src/lib/rpgmParser';
import {
  detectAppRoot,
  ensureDataDir,
  listWindowsDrives,
  resolveRuntimePaths,
} from './src/lib/runtimePaths';
import { TunnelManager } from './src/lib/tunnelManager';
import {
  PrivateUpdater,
  maskSecretToken,
  validateGithubRepo,
} from './src/lib/updater';
import {
  DEFAULT_DEEPSEEK_API_BASE,
  DEFAULT_DEEPSEEK_MODEL,
  generateGlossaryWithAi,
  parseApiKeys,
  parseFallbackApiKeys,
  parseGlossaryText,
  polishExistingEntries,
  polishSingleWithAi,
  previewR18Samples,
  type StopSignal,
  translateEntries,
  type TranslatorConfig,
} from './src/lib/translator';
import {
  discoverUnityWebGlGames,
  inspectUnityWebGlGame,
  isUnityWebGlDir,
  isUnityWebGlEngine,
} from './src/lib/unityParser';
import {
  collectAdvPatchFilesForZip,
  discoverAdvGames,
  extractAdvEntries,
  extractAdvTerms,
  hasAdvBackup,
  inspectAdvGame,
  isAdvEngine,
  patchAdvGame,
  restoreAdvGame,
} from './src/lib/advParser';
import {
  collectWolfPatchFilesForZip,
  discoverWolfGames,
  extractWolfEntries,
  extractWolfTerms,
  hasWolfBackup,
  inspectWolfGame,
  isWolfEngine,
  patchWolfGame,
  restoreWolfGame,
} from './src/lib/wolfParser';
import {
  detectLocaleEmulator,
  detectMojibakeFilenames,
  detectPeArchitecture,
  findPrimaryGameExe,
  installLocaleEmulator,
  launchGameWithLocaleEmulator,
  LOCALE_LAUNCHER_BAT_NAME,
} from './src/lib/localeFixer';
import {
  detectWolfUnpackTool,
  unpackWolfGameArchives,
} from './src/lib/wolfUnpacker';

const APP_ROOT = detectAppRoot(typeof import.meta !== 'undefined' ? import.meta.url : undefined);
const PATHS = resolveRuntimePaths({ appRoot: APP_ROOT });
ensureDataDir(PATHS);

const INITIAL_PORT = Number(process.env.PORT || 3000);
let ACTIVE_PORT = INITIAL_PORT;
const HOST = (process.env.HOST || '0.0.0.0').trim() || '0.0.0.0';

const CONFIG_PATH = PATHS.configPath;
const ASSETS_DIR = PATHS.assetsDir;
const TOOLS_DIR = path.join(PATHS.dataDir, 'tools');
const WEB_UI_DIR = PATHS.webUiDir;
const LIBRARY = new GameLibrary(PATHS.libraryPath, PATHS.coversDir);
const DEVICES = new DeviceRegistry(PATHS.devicesPath);
const TUNNEL = new TunnelManager({
  installRoot: PATHS.installRoot,
  appRoot: PATHS.appRoot,
  dataDir: PATHS.dataDir,
});
const UPDATER = new PrivateUpdater({
  appRoot: PATHS.appRoot,
  installRoot: PATHS.installRoot,
  isPackagedPortable: PATHS.mode === 'portable',
  getConfig: () => {
    const c = loadConfig(CONFIG_PATH);
    return {
      update_repo: c.update_repo,
      update_token: c.update_token,
      update_auto_check: c.update_auto_check,
      update_dismissed_version: c.update_dismissed_version,
    };
  },
  saveConfigPatch: (patch) => {
    saveConfig(CONFIG_PATH, patch);
  },
});

interface ServerState {
  activeGameDir: string;
  running: boolean;
  done: number;
  total: number;
  logs: string[];
  failedEntries: TextEntry[];
  stopSignal: StopSignal | null;
  lanEnabled: boolean;
  lanPort: number;
}

const STATE: ServerState = {
  activeGameDir: '',
  running: false,
  done: 0,
  total: 0,
  logs: [
    fs.existsSync(path.join(PATHS.demoGameDir, 'data', 'System.json'))
      ? 'FapTool 就緒。點擊「掃描」即可選擇本機 RPG Maker / ADV 遊戲或載入內建範例專案。'
      : 'FapTool 就緒。請輸入或瀏覽選擇您的 RPG Maker MV/MZ、WOLF RPG 或 ADV（KiriKiri / TyranoScript / Ren\'Py / Artemis）遊戲資料夾後點擊「掃描」。',
  ],
  failedEntries: [],
  stopSignal: null,
  lanEnabled: true,
  lanPort: ACTIVE_PORT,
};

let LOCAL_HTTPS_ACTIVE = false;
let LOCAL_HTTPS_PORT = Number(process.env.HTTPS_PORT || 3443);

function appendLog(msg: string): void {
  STATE.logs.push(msg);
  if (STATE.logs.length > 400) {
    STATE.logs = STATE.logs.slice(-400);
  }
}

function resolveGameDir(rawDir: string): string {
  const trimmed = rawDir.trim();
  if (!trimmed) return '';
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(PATHS.appRoot, trimmed);
}

/**
 * Isolates runtime state strictly per game whenever the active game directory changes.
 */
function switchActiveGameIfNeeded(resolvedGameDir: string): boolean {
  if (!resolvedGameDir) return false;
  if (STATE.activeGameDir && STATE.activeGameDir !== resolvedGameDir) {
    STATE.failedEntries = [];
    STATE.done = 0;
    STATE.total = 0;
    appendLog(`已切換遊戲專案並清空前作執行暫存：${resolvedGameDir}`);
    STATE.activeGameDir = resolvedGameDir;
    return true;
  }
  STATE.activeGameDir = resolvedGameDir;
  return false;
}

function buildTranslatorConfig(cfg: Partial<AppConfig>): TranslatorConfig {
  const saved = loadConfig(CONFIG_PATH);
  const styles =
    Array.isArray(cfg.prompt_styles) && cfg.prompt_styles.length > 0
      ? normalizePromptStyles(cfg.prompt_styles, cfg.r18_prompt)
      : saved.prompt_styles;
  const requestedStyleId = String(cfg.active_style_id || saved.active_style_id || DEFAULT_STYLE_ID).trim() || DEFAULT_STYLE_ID;
  const rawOverride = typeof cfg.r18_prompt === 'string' ? cfg.r18_prompt.trim() : '';
  // Guard against stale r18_prompt from another style overriding an explicit style switch
  const matchesDifferentStyle =
    Boolean(rawOverride) &&
    styles.some((s) => s.id !== requestedStyleId && s.system_prompt.trim() === rawOverride);
  const activeStyle = resolveActivePromptStyle(
    styles,
    requestedStyleId,
    matchesDifferentStyle ? undefined : rawOverride,
  );
  const composed = composeStylePrompts(activeStyle);

  return {
    apiBase: String(cfg.api_base || saved.api_base || 'https://generativelanguage.googleapis.com/v1beta/openai/').trim(),
    apiKeys: parseApiKeys(String(cfg.api_keys_raw ?? saved.api_keys_raw ?? '')),
    model: String(cfg.model || saved.model || 'gemini-3.8-flash').trim(),
    reasoningEffort: String(cfg.reasoning_effort || saved.reasoning_effort || 'low').trim(),
    targetLang: String(cfg.target_lang || saved.target_lang || '繁體中文').trim(),
    batchSize: Math.max(1, Number(cfg.batch_size || saved.batch_size || 20)),
    concurrency: Math.max(1, Number(cfg.concurrency || saved.concurrency || 15)),
    maxRetries: 3,
    timeoutSec: 60,
    temperature: 0.35,
    glossary: parseGlossaryText(String(cfg.glossary_raw ?? saved.glossary_raw ?? '')),
    uiPromptTemplate: UI_SYSTEM_PROMPT,
    r18PromptTemplate: composed.systemPromptTemplate,
    polishPromptTemplate: composed.polishPromptTemplate,
    singlePolishPromptTemplate: composed.singlePolishPromptTemplate,
    styleId: composed.styleId,
    styleName: composed.styleName,
    twoPass: cfg.two_pass !== undefined ? Boolean(cfg.two_pass) : saved.two_pass,
    polishModel: String(cfg.polish_model || saved.polish_model || 'gemini-4-hydrogen').trim(),
    polishReasoningEffort: String(cfg.polish_reasoning_effort || saved.polish_reasoning_effort || 'low').trim(),
    fallbackApiBase: String(cfg.fallback_api_base || saved.fallback_api_base || DEFAULT_DEEPSEEK_API_BASE).trim(),
    fallbackApiKeys: parseFallbackApiKeys(String(cfg.fallback_api_keys_raw ?? saved.fallback_api_keys_raw ?? '')),
    fallbackModel: String(cfg.fallback_model || saved.fallback_model || DEFAULT_DEEPSEEK_MODEL).trim(),
  };
}

function getLanStatus(req?: Request) {
  const cfg = loadConfig(CONFIG_PATH);
  const lanInfo = selectBestLanIp(cfg.selected_lan_ip);
  const lanIp = lanInfo.selected;
  const lanIps = lanInfo.candidates.length > 0 ? lanInfo.candidates.map((c) => c.ip) : ['127.0.0.1'];
  const tunnelStatus = TUNNEL.getStatus();
  const lanUrl = LOCAL_HTTPS_ACTIVE
    ? `https://${lanIp}:${LOCAL_HTTPS_PORT}/lan/`
    : `http://${lanIp}:${ACTIVE_PORT}/lan/`;
  const externalOrigin =
    (tunnelStatus.running && tunnelStatus.url ? tunnelStatus.url : '') ||
    (cfg.remote_https_url ? cfg.remote_https_url.replace(/\/+$/, '') : '');
  const externalUrl = externalOrigin ? `${externalOrigin}/lan/` : '';

  // Never show 127.0.0.1/localhost as the shareable remote URL when a real LAN IP or external URL exists
  const hostHeader = req?.get('host') || '';
  const proto = String(req?.headers['x-forwarded-proto'] || req?.protocol || 'http').split(',')[0].trim();
  const isHostLoopback = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(hostHeader.trim());
  const portalUrl =
    externalUrl ||
    (lanIp !== '127.0.0.1' ? lanUrl : hostHeader && !isHostLoopback ? `${proto}://${hostHeader}/lan/` : lanUrl);

  return {
    running: STATE.lanEnabled,
    port: ACTIVE_PORT,
    lan_ip: lanIp,
    lan_ips: lanIps,
    selected_lan_ip: cfg.selected_lan_ip || '',
    has_physical_lan: lanInfo.hasPhysicalLan,
    lan_candidates: lanInfo.candidates,
    lan_url: STATE.lanEnabled ? lanUrl : '',
    external_url: STATE.lanEnabled ? externalUrl : '',
    url: STATE.lanEnabled ? portalUrl : '',
    portal_path: '/lan/',
    tunnel: tunnelStatus,
    runtime_mode: PATHS.mode,
    data_dir: PATHS.dataDir,
  };
}

function isWolfTargetDir(gameDir: string): boolean {
  return detectRpgmEngine(gameDir) === 'Unknown' && inspectWolfGame(gameDir) !== null;
}

function isAdvTargetDir(gameDir: string): boolean {
  return detectRpgmEngine(gameDir) === 'Unknown' && !isWolfTargetDir(gameDir) && inspectAdvGame(gameDir) !== null;
}

function extractAnyEntries(gameDir: string, scanJs: boolean): TextEntry[] {
  if (isWolfTargetDir(gameDir)) {
    return extractWolfEntries(gameDir);
  }
  if (isAdvTargetDir(gameDir)) {
    return extractAdvEntries(gameDir);
  }
  return extractEntries(gameDir, scanJs);
}

function hasAnyBackup(gameDir: string): boolean {
  return hasBackupDir(gameDir) || hasAdvBackup(gameDir) || hasWolfBackup(gameDir);
}

function summarizeGameProgress(gameDir: string, lang: string, scanJs: boolean) {
  const entries = extractAnyEntries(gameDir, scanJs);
  const cachePath = getCachePath(gameDir);
  const hasCache = fs.existsSync(cachePath);
  const cache = new TranslationCache(cachePath);
  const pollutedCleaned = hasCache ? cache.sanitizePolluted(lang) : 0;

  let translatedCount = 0;
  let failedCount = 0;
  let untranslatedCount = 0;

  for (const e of entries) {
    const valid = cache.get(e.text, lang);
    if (valid !== null) {
      translatedCount++;
    } else {
      untranslatedCount++;
      const rec = cache.getRecord(e.text, lang);
      if (rec && rec.model === '__FAILED__') {
        failedCount++;
      }
    }
  }

  return {
    entries,
    cache,
    hasCache,
    pollutedCleaned,
    translatedCount,
    failedCount,
    untranslatedCount,
  };
}

function runTranslationTask(cfgDict: Partial<AppConfig>, entriesOverride?: TextEntry[]): void {
  const gameDir = resolveGameDir(String(cfgDict.game_dir || ''));
  switchActiveGameIfNeeded(gameDir);
  const scanJs = Boolean(cfgDict.scan_plugins_js);
  const tCfg = buildTranslatorConfig(cfgDict);
  const entries = entriesOverride ?? extractAnyEntries(gameDir, scanJs);

  try {
    LIBRARY.registerGame(gameDir);
  } catch {
    // ignore
  }

  STATE.running = true;
  STATE.done = 0;
  STATE.total = entries.length;
  STATE.failedEntries = [];
  const stopSignal: StopSignal = { stopped: false };
  STATE.stopSignal = stopSignal;

  const fbTag =
    tCfg.fallbackApiKeys && tCfg.fallbackApiKeys.length > 0
      ? ` | 備援=${tCfg.fallbackModel || DEFAULT_DEEPSEEK_MODEL} (${tCfg.fallbackApiKeys.length} Key)`
      : '';
  appendLog(
    `開始翻譯：共 ${entries.length} 句 | 風格=${tCfg.styleName || '預設風格'} | 模型=${tCfg.model} (思考=${tCfg.reasoningEffort})${fbTag} | ` +
      `Key=${tCfg.apiKeys.length} | 批=${tCfg.batchSize} | 併發=${tCfg.concurrency}`,
  );

  void (async () => {
    const cache = new TranslationCache(getCachePath(gameDir));
    const failed: TextEntry[] = [];
    try {
      await translateEntries(
        entries,
        tCfg,
        cache,
        (done, total, src, dst) => {
          STATE.done = done;
          STATE.total = total;
          if (src) {
            appendLog(`[${done}/${total}] ${dst.replace(/\n/g, ' ').slice(0, 65)}`);
          } else {
            appendLog(dst);
          }
        },
        stopSignal,
        failed,
      );
      STATE.failedEntries = failed;
      const summary = summarizeGameProgress(gameDir, tCfg.targetLang, scanJs);
      LIBRARY.registerGame(gameDir, {
        cachedCount: summary.translatedCount,
        hasBackup: hasAnyBackup(gameDir),
      });
      if (stopSignal.stopped) {
        appendLog('翻譯已暫停或中止（已完成項目已安全保存於快取）。');
      } else if (summary.untranslatedCount > 0 || failed.length > 0) {
        appendLog(
          `翻譯結束：已譯 ${summary.translatedCount}/${summary.entries.length}，尚有 ${summary.untranslatedCount} 句未譯/失敗（含 ${failed.length} 句本次失敗），可點擊「補譯缺漏」。`,
        );
      } else {
        appendLog('翻譯全部完成，無遺漏或汙染句！');
      }
    } catch (err) {
      appendLog(`翻譯錯誤：${String(err)}`);
    } finally {
      cache.close();
      STATE.running = false;
    }
  })();
}

// Seed default demo game into library on startup if present (dev/preview workspace)
const DEMO_GAME_DIR = PATHS.demoGameDir;
if (fs.existsSync(path.join(DEMO_GAME_DIR, 'data', 'System.json'))) {
  try {
    const cache = new TranslationCache(getCachePath(DEMO_GAME_DIR));
    const cachedCnt = cache.countValid('繁體中文');
    LIBRARY.registerGame(DEMO_GAME_DIR, {
      cachedCount: cachedCnt,
      hasBackup: hasBackupDir(DEMO_GAME_DIR),
    });
  } catch {
    // ignore
  }
}

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '25mb' }));
app.use(express.text({ limit: '16mb', type: 'text/*' }));

// Global security headers & anti-cache for sensitive endpoints + global Same-Origin CSRF guard on API mutations
app.use((req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const p = req.path || '/';
  if (
    p.startsWith('/api/') ||
    p.startsWith('/pair') ||
    p.startsWith('/unlock') ||
    p.startsWith('/lan') ||
    p.startsWith('/play')
  ) {
    res.setHeader('Cache-Control', 'no-store');
  }
  if (p.startsWith('/api/') && !verifySameOriginMutation(req)) {
    res.status(403).json({ error: '來源驗證失敗，已拒絕跨站操作' });
    return;
  }
  next();
});

const AI_STUDIO_PREVIEW_HOST = resolveAiStudioPreviewHost(PATHS.mode, process.env.APP_URL);

function isLocalAdmin(req: Request): boolean {
  return isLocalAdminRequest(req, { aiStudioPreviewHost: AI_STUDIO_PREVIEW_HOST });
}

// Strict Remote Play-Only Security Firewall:
// Any remote connection (LAN IP, Cloudflare Tunnel, Tailscale, reverse proxy) is strictly confined
// to the Game Library portal (/lan/), browser gameplay (/play/:gid, /game/:gid/*), covers, save sync,
// PWA icons, and device verification. All other pages redirect to /lan/; all admin/config APIs return 403.
app.use((req: Request, res: Response, next: NextFunction) => {
  if (isLocalAdmin(req)) {
    next();
    return;
  }
  const decision = classifyRemotePlayOnlyRequest(req.method, req.path || '/');
  if (decision === 'allow') {
    next();
    return;
  }
  if (decision === 'redirect_portal') {
    res.redirect(302, '/lan/');
    return;
  }
  res.status(403).json({
    error: '遠端連線僅允許使用遊戲書庫遊玩遊戲，管理與設定功能僅限本機電腦操作',
    remote_play_only: true,
  });
});

// PWA Manifest, Service Worker & App Icons (always publicly readable for installability)
app.get('/manifest.webmanifest', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(WEB_UI_DIR, 'manifest.webmanifest'));
});

app.get('/sw.js', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Service-Worker-Allowed', '/');
  res.sendFile(path.join(WEB_UI_DIR, 'sw.js'));
});

app.get('/icons/:name', (req: Request, res: Response) => {
  const iconsBase = path.resolve(WEB_UI_DIR, 'icons');
  const fileName = path.basename(String(req.params.name || ''));
  const target = path.resolve(iconsBase, fileName);
  if (!target.startsWith(iconsBase + path.sep) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
    res.status(404).send('Icon not found');
    return;
  }
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(target);
});

function checkCallerAuth(req: Request, cfg: AppConfig): boolean {
  return isRequestAuthenticated(req, cfg.access_pin_hash, {
    registry: DEVICES,
    instanceId: cfg.instance_id,
    strictDeviceLock: cfg.strict_device_lock,
  });
}

function ensureCallerRegisteredDevice(
  req: Request,
  res: Response,
  cfg: AppConfig,
  customName = '',
): string {
  const existing = resolveAuthenticatedDevice(req, DEVICES, cfg.instance_id);
  if (existing) return existing.id;
  const { record, cookieToken } = DEVICES.registerDevice({
    instanceId: cfg.instance_id,
    userAgent: req.get('user-agent') || '',
    ip: String(req.ip || req.socket.remoteAddress || ''),
    customName,
    authMethod: 'owner_auto',
  });
  setSessionCookie(res, cookieToken, req);
  return record.id;
}

// Sliding-window rate limit for failed PIN / Pairing attempts (15 attempts / 5 min per IP)
const LOGIN_FAIL_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_FAILS = 15;
const loginFailures = new Map<string, number[]>();

function getClientIpKey(req: Request): string {
  return String(req.ip || req.socket.remoteAddress || 'unknown');
}

function isLoginRateLimited(ipKey: string): boolean {
  const now = Date.now();
  const recent = (loginFailures.get(ipKey) || []).filter((t) => now - t < LOGIN_FAIL_WINDOW_MS);
  if (recent.length === 0) loginFailures.delete(ipKey);
  else loginFailures.set(ipKey, recent);
  return recent.length >= LOGIN_MAX_FAILS;
}

function recordLoginFailure(ipKey: string): void {
  const now = Date.now();
  const recent = (loginFailures.get(ipKey) || []).filter((t) => now - t < LOGIN_FAIL_WINDOW_MS);
  recent.push(now);
  loginFailures.set(ipKey, recent);
}

// Dual-mode Device Verification Page (6-digit Single-Use Pair Code + PIN Passcode)
app.get('/unlock', (req: Request, res: Response) => {
  const cfg = loadConfig(CONFIG_PATH);
  const remoteClient = !isLocalAdmin(req);
  const nextPath = sanitizeRemoteNextPath(String(req.query.next || '/lan/'), remoteClient);
  const errCode = String(req.query.err || '');
  const errorMsg =
    errCode === 'expired'
      ? '此一次性配對連結已過期或已被使用，請在主機端重新產生配對 QR 或輸入最新 6 位數配對碼。'
      : errCode === 'rate'
        ? '嘗試次數過多，請 5 分鐘後再試。'
        : '';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(
    renderPinUnlockHtml(nextPath, {
      pinEnabled: isPinLockActive(cfg.access_pin_hash),
      strictDeviceLock: Boolean(cfg.strict_device_lock),
      isDirectLocalHost: isDirectLocalHostRequest(req),
      errorMsg,
    }),
  );
});

// Direct Local PC Host Recovery (strictly loopback with ZERO proxy headers -> never callable via tunnel/LAN)
app.post('/api/auth/local_recover', (req: Request, res: Response) => {
  if (!isDirectLocalHostRequest(req)) {
    res.status(403).json({ error: '僅限本機主機直接存取時使用，遠端裝置請透過配對碼或 QR 驗證' });
    return;
  }
  const cfg = loadConfig(CONFIG_PATH);
  const devId = ensureCallerRegisteredDevice(req, res, cfg, '本機主機');
  appendLog('本機主機已透過本機直接返回工作台並更新信任憑證。');
  res.json({ ok: true, authenticated: true, device_id: devId, redirect: '/' });
});

// Public lightweight connectivity ping (strictly non-sensitive; used for LAN & Tunnel end-to-end verification)
app.get('/api/connect/ping', (_req: Request, res: Response) => {
  const cfg = loadConfig(CONFIG_PATH);
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    service: 'faptool',
    instance_short: cfg.instance_id.slice(0, 12),
    lan_enabled: STATE.lanEnabled,
    ts: Date.now(),
  });
});

// Single-use QR / Magic-Link Device Pairing Page (NEVER consumes token on GET so iOS/Android link previews cannot burn it)
app.get('/pair', (req: Request, res: Response) => {
  const ipKey = getClientIpKey(req);
  const remoteClient = !isLocalAdmin(req);
  const safeNext = sanitizeRemoteNextPath(String(req.query.next || '/lan/'), remoteClient);
  if (isLoginRateLimited(ipKey)) {
    res.redirect(`/unlock?next=${encodeURIComponent(safeNext)}&err=rate`);
    return;
  }
  const code = String(req.query.code || '').trim();
  const peeked = DEVICES.peekQrPairToken(code);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(
    renderPairConfirmHtml(code, safeNext, {
      valid: Boolean(peeked),
      label: peeked?.label || '',
      isRemote: remoteClient,
    }),
  );
});

// Interactive QR Token Redemption (only real browser JS POST consumes the token and sets the HttpOnly session cookie)
app.post('/api/devices/pair_redeem_qr', (req: Request, res: Response) => {
  const ipKey = getClientIpKey(req);
  if (isLoginRateLimited(ipKey)) {
    res.status(429).json({ error: '嘗試次數過多，請 5 分鐘後再試' });
    return;
  }
  const code = String(req.body?.code || '').trim();
  const consumed = DEVICES.consumeQrPairToken(code);
  if (!consumed) {
    recordLoginFailure(ipKey);
    res.status(401).json({ error: '此一次性 QR 配對連結已過期或已被使用，請在電腦端重新產生 QR Code' });
    return;
  }
  loginFailures.delete(ipKey);
  const cfg = loadConfig(CONFIG_PATH);
  const { record, cookieToken } = DEVICES.registerDevice({
    instanceId: cfg.instance_id,
    userAgent: req.get('user-agent') || '',
    ip: String(req.ip || req.socket.remoteAddress || ''),
    customName: consumed.label,
    authMethod: 'pair_qr',
  });
  setSessionCookie(res, cookieToken, req);
  appendLog(`新裝置已透過一次性 QR 完成配對並信任：${record.name} (${record.ip})`);
  res.json({ ok: true, authenticated: true, device_id: record.id, device_name: record.name });
});

// Single-use 6-digit Short Pair Code Redemption (great for second PC without camera)
app.post('/api/devices/pair_redeem', (req: Request, res: Response) => {
  const ipKey = getClientIpKey(req);
  if (isLoginRateLimited(ipKey)) {
    res.status(429).json({ error: '嘗試次數過多，請 5 分鐘後再試' });
    return;
  }
  const code = String(req.body?.code || '').trim();
  const deviceName = String(req.body?.device_name || '').trim();
  const consumed = DEVICES.consumeShortPairCode(code);
  if (!consumed) {
    recordLoginFailure(ipKey);
    res.status(401).json({ error: '配對碼無效或已過期（每組限用一次且 5 分鐘有效）' });
    return;
  }
  loginFailures.delete(ipKey);
  const cfg = loadConfig(CONFIG_PATH);
  const { record, cookieToken } = DEVICES.registerDevice({
    instanceId: cfg.instance_id,
    userAgent: req.get('user-agent') || '',
    ip: String(req.ip || req.socket.remoteAddress || ''),
    customName: deviceName || consumed.label,
    authMethod: 'pair_code',
  });
  setSessionCookie(res, cookieToken, req);
  appendLog(`新裝置已透過 6 位數配對碼完成驗證並信任：${record.name} (${record.ip})`);
  res.json({ ok: true, authenticated: true, device_id: record.id, device_name: record.name });
});

app.get('/api/auth/status', (req: Request, res: Response) => {
  const cfg = loadConfig(CONFIG_PATH);
  if (!isLocalAdmin(req)) {
    res.json({
      gate_active: isAccessGateActive(cfg),
      authenticated: checkCallerAuth(req, cfg),
      remote_play_only: true,
    });
    return;
  }
  const currentDev = resolveAuthenticatedDevice(req, DEVICES, cfg.instance_id);
  res.json({
    pin_enabled: isPinLockActive(cfg.access_pin_hash),
    strict_device_lock: Boolean(cfg.strict_device_lock),
    gate_active: isAccessGateActive(cfg),
    env_managed: Boolean((process.env.FAPTOOL_ACCESS_PIN || '').trim()),
    authenticated: checkCallerAuth(req, cfg),
    current_device_id: currentDev ? currentDev.id : null,
    device_count: DEVICES.countDevices(cfg.instance_id),
  });
});

app.post('/api/auth/login', (req: Request, res: Response) => {
  const ipKey = getClientIpKey(req);
  if (isLoginRateLimited(ipKey)) {
    res.status(429).json({ error: '嘗試次數過多，請 5 分鐘後再試' });
    return;
  }
  const cfg = loadConfig(CONFIG_PATH);
  if (!isPinLockActive(cfg.access_pin_hash)) {
    if (cfg.strict_device_lock) {
      res.status(400).json({ error: '目前未設定 PIN 密碼，請改用 6 位數配對碼或掃描主機 QR 完成驗證' });
      return;
    }
    res.json({ ok: true, authenticated: true });
    return;
  }
  const pin = String(req.body?.pin || '');
  const deviceName = String(req.body?.device_name || '').trim();
  if (!verifyAccessPin(pin, cfg.access_pin_hash)) {
    recordLoginFailure(ipKey);
    res.status(401).json({ error: '存取密碼錯誤，請再試一次' });
    return;
  }
  loginFailures.delete(ipKey);
  const { record, cookieToken } = DEVICES.registerDevice({
    instanceId: cfg.instance_id,
    userAgent: req.get('user-agent') || '',
    ip: String(req.ip || req.socket.remoteAddress || ''),
    customName: deviceName,
    authMethod: 'pin',
  });
  setSessionCookie(res, cookieToken, req);
  appendLog(`裝置已通過 PIN 驗證並加入信任清單：${record.name} (${record.ip})`);
  res.json({ ok: true, authenticated: true, device_id: record.id, device_name: record.name });
});

app.post('/api/auth/logout', (req: Request, res: Response) => {
  const cfg = loadConfig(CONFIG_PATH);
  const currentDev = resolveAuthenticatedDevice(req, DEVICES, cfg.instance_id);
  if (currentDev) {
    DEVICES.revokeDevice(currentDev.id, cfg.instance_id);
    appendLog(`裝置已主動登出並移出信任清單：${currentDev.name}`);
  }
  clearSessionCookie(res, req);
  res.json({ ok: true });
});

app.post('/api/auth/pin', (req: Request, res: Response) => {
  const cfg = loadConfig(CONFIG_PATH);
  if ((process.env.FAPTOOL_ACCESS_PIN || '').trim()) {
    res.status(400).json({ error: '目前由環境變數 FAPTOOL_ACCESS_PIN 控管密碼，請修改 .env 設定' });
    return;
  }
  if (isAccessGateActive(cfg) && !checkCallerAuth(req, cfg)) {
    res.status(401).json({ error: '請先通過原裝置或密碼驗證後再修改' });
    return;
  }
  const action = String(req.body?.action || 'set');
  if (action === 'clear') {
    saveConfig(CONFIG_PATH, { access_pin_hash: '' });
    if (!cfg.strict_device_lock) {
      clearSessionCookie(res, req);
    }
    appendLog('已停用存取 PIN 密碼鎖。');
    res.json({ ok: true, pin_enabled: false, strict_device_lock: Boolean(cfg.strict_device_lock) });
    return;
  }
  try {
    const pin = String(req.body?.pin || '');
    const hash = hashAccessPin(pin);
    saveConfig(CONFIG_PATH, { access_pin_hash: hash, strict_device_lock: true });
    // Automatically register & trust current caller so owner stays signed in seamlessly
    const devId = ensureCallerRegisteredDevice(req, res, cfg);
    appendLog('已啟用私密存取密碼鎖與裝置白名單保護（scrypt 雜湊加密）。');
    res.json({ ok: true, pin_enabled: true, strict_device_lock: true, current_device_id: devId });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Global Access Gate enforcement: when PIN lock or strict device allowlist is active, protects ALL routes
function requireMobileAuth(mode: 'redirect' | 'json') {
  return (req: Request, res: Response, next: NextFunction): void => {
    const cfg = loadConfig(CONFIG_PATH);
    if (!isAccessGateActive(cfg) || checkCallerAuth(req, cfg)) {
      next();
      return;
    }
    if (mode === 'redirect') {
      res.redirect(`/unlock?next=${encodeURIComponent(req.originalUrl || '/lan/')}`);
      return;
    }
    res.status(401).json({ error: '此裝置尚未通過驗證或授權已移除，請重新驗證' });
  };
}

app.use((req: Request, res: Response, next: NextFunction) => {
  const cfg = loadConfig(CONFIG_PATH);
  if (!isAccessGateActive(cfg) || checkCallerAuth(req, cfg)) {
    next();
    return;
  }
  // Never ambush the PC owner on direct local loopback (127.0.0.1 / localhost with ZERO proxy headers)
  // unless an explicit PIN passcode lock was configured. Remote/tunnel/LAN visitors ALWAYS hit the gate.
  if (isDirectLocalHostRequest(req) && !isPinLockActive(cfg.access_pin_hash)) {
    ensureCallerRegisteredDevice(req, res, cfg, '本機主機');
    next();
    return;
  }
  const p = req.path || '/';
  if (p.startsWith('/api/') || p.startsWith('/game/') || p.startsWith('/cover/')) {
    res.status(401).json({ error: '此裝置尚未通過驗證或授權已移除，請重新驗證' });
    return;
  }
  res.redirect(`/unlock?next=${encodeURIComponent(req.originalUrl || '/')}`);
});

// ---- Authenticated Trusted Device Management APIs ----
app.get('/api/devices', (req: Request, res: Response) => {
  const cfg = loadConfig(CONFIG_PATH);
  const currentDev = resolveAuthenticatedDevice(req, DEVICES, cfg.instance_id);
  res.json({
    devices: DEVICES.listDevices(cfg.instance_id, currentDev?.id || null),
    current_device_id: currentDev ? currentDev.id : null,
    strict_device_lock: Boolean(cfg.strict_device_lock),
    pin_enabled: isPinLockActive(cfg.access_pin_hash),
    instance_id_short: cfg.instance_id.slice(0, 12),
  });
});

app.post('/api/devices/lock', (req: Request, res: Response) => {
  const cfg = loadConfig(CONFIG_PATH);
  const enabled = Boolean(req.body?.enabled);
  if (enabled) {
    const devId = ensureCallerRegisteredDevice(req, res, cfg);
    saveConfig(CONFIG_PATH, { strict_device_lock: true });
    appendLog('已啟用「僅允許已驗證裝置」白名單鎖定，陌生連線將自動攔截。');
    res.json({
      ok: true,
      strict_device_lock: true,
      current_device_id: devId,
      devices: DEVICES.listDevices(cfg.instance_id, devId),
    });
    return;
  }
  saveConfig(CONFIG_PATH, { strict_device_lock: false });
  appendLog('已關閉裝置白名單鎖定。');
  const currentDev = resolveAuthenticatedDevice(req, DEVICES, cfg.instance_id);
  res.json({
    ok: true,
    strict_device_lock: false,
    current_device_id: currentDev?.id || null,
    devices: DEVICES.listDevices(cfg.instance_id, currentDev?.id || null),
  });
});

app.post('/api/devices/pair_token', async (req: Request, res: Response) => {
  try {
    const cfg = loadConfig(CONFIG_PATH);
    const label = String(req.body?.label || '').trim();
    const targetGameId = String(req.body?.game_id || '').trim();
    const autoLock = req.body?.enable_lock !== false;

    // Ensure remote portal is active & caller's own machine is registered as trusted BEFORE activating strict lock
    STATE.lanEnabled = true;
    const ownerDevId = ensureCallerRegisteredDevice(req, res, cfg);
    if (autoLock && !cfg.strict_device_lock) {
      saveConfig(CONFIG_PATH, { strict_device_lock: true });
    }

    const updatedCfg = loadConfig(CONFIG_PATH);
    const ticket = DEVICES.issuePairingTicket(label);
    const baseInfo = await buildMobileConnectPayload(req, targetGameId);
    const requestedScheme = String(req.body?.scheme || '').toUpperCase();
    const chosenUrl =
      requestedScheme === 'A'
        ? (baseInfo.local_https_active ? baseInfo.scheme_a_https_url : baseInfo.scheme_a_http_url)
        : requestedScheme === 'B'
          ? (baseInfo.scheme_b_url || baseInfo.preferred_url)
          : baseInfo.preferred_url;
    const baseOrigin = (chosenUrl || '')
      .replace(/\/(lan|play\/[^/]+)\/?$/i, '')
      .replace(/\/+$/, '');
    const nextPath = baseInfo.target_play_path || '/lan/';
    const pairUrl = `${baseOrigin}/pair?code=${encodeURIComponent(ticket.qr_token)}&next=${encodeURIComponent(nextPath)}`;
    const qrSvg = await generateQrSvg(pairUrl);

    res.json({
      ok: true,
      pair_url: pairUrl,
      short_code: ticket.short_code,
      expires_at: ticket.expires_at,
      ttl_seconds: ticket.ttl_seconds,
      qr_svg: qrSvg,
      strict_device_lock: Boolean(updatedCfg.strict_device_lock),
      current_device_id: ownerDevId,
      devices: DEVICES.listDevices(updatedCfg.instance_id, ownerDevId),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/devices/rename', (req: Request, res: Response) => {
  try {
    const cfg = loadConfig(CONFIG_PATH);
    const id = String(req.body?.id || '').trim();
    const name = String(req.body?.name || '').trim();
    if (!id) {
      res.status(400).json({ error: '缺少裝置 ID' });
      return;
    }
    const updated = DEVICES.renameDevice(id, cfg.instance_id, name);
    if (!updated) {
      res.status(404).json({ error: '找不到指定的已驗證裝置' });
      return;
    }
    const currentDev = resolveAuthenticatedDevice(req, DEVICES, cfg.instance_id);
    res.json({ ok: true, devices: DEVICES.listDevices(cfg.instance_id, currentDev?.id || null) });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/devices/revoke', (req: Request, res: Response) => {
  const cfg = loadConfig(CONFIG_PATH);
  const id = String(req.body?.id || '').trim();
  if (!id) {
    res.status(400).json({ error: '缺少裝置 ID' });
    return;
  }
  const currentDev = resolveAuthenticatedDevice(req, DEVICES, cfg.instance_id);
  const removed = DEVICES.revokeDevice(id, cfg.instance_id);
  if (!removed) {
    res.status(404).json({ error: '找不到該裝置或已移除' });
    return;
  }
  const revokedSelf = Boolean(currentDev && currentDev.id === id);
  if (revokedSelf) {
    clearSessionCookie(res, req);
  }
  appendLog(`已手動移除已驗證裝置：${id}`);
  res.json({
    ok: true,
    revoked_self: revokedSelf,
    devices: DEVICES.listDevices(cfg.instance_id, revokedSelf ? null : currentDev?.id || null),
  });
});

app.post('/api/devices/revoke_others', (req: Request, res: Response) => {
  const cfg = loadConfig(CONFIG_PATH);
  const currentDev = resolveAuthenticatedDevice(req, DEVICES, cfg.instance_id);
  const keepId = currentDev ? currentDev.id : ensureCallerRegisteredDevice(req, res, cfg);
  const removedCount = DEVICES.revokeOtherDevices(keepId, cfg.instance_id);
  appendLog(`已強制移除其他 ${removedCount} 台已驗證裝置，僅保留目前裝置。`);
  res.json({
    ok: true,
    removed_count: removedCount,
    devices: DEVICES.listDevices(cfg.instance_id, keepId),
  });
});

function requireLanEnabled(mode: 'html' | 'json') {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (STATE.lanEnabled) {
      next();
      return;
    }
    if (mode === 'json') {
      res.status(503).json({ error: '遠端背景遊戲伺服已暫停，請至本機電腦開啟' });
      return;
    }
    const localAdmin = isLocalAdmin(req);
    const actionHtml = localAdmin
      ? '<a href="/">前往工作台</a>'
      : '<button type="button" onclick="location.reload()">重新整理</button>';
    const descHtml = localAdmin
      ? '目前書庫串流處於停止狀態，請返回 FapTool 工作台 → 遊戲書庫點擊「開啟伺服」。'
      : '目前遠端遊戲書庫處於停止狀態，請於本地端電腦的 FapTool 開啟遠端連線後再重新整理。';
    res.status(503).setHeader('Content-Type', 'text/html; charset=utf-8').send(`<!DOCTYPE html>
<html lang="zh-Hant"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" />
<title>遠端伺服已暫停 · FapTool</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0d12;color:#f3f4f6;font-family:system-ui,sans-serif;padding:24px}
.box{max-width:400px;width:100%;background:#131720;border:1px solid #232938;border-radius:14px;padding:24px;text-align:center}
h1{margin:0 0 10px;font-size:18px}p{margin:0 0 18px;font-size:13.5px;color:#8b94a7;line-height:1.6}
a,button{display:inline-flex;align-items:center;justify-content:center;min-height:42px;padding:0 18px;border:none;border-radius:8px;background:#e11d48;color:#fff;text-decoration:none;font-weight:600;font-size:14px;cursor:pointer;font-family:inherit}</style>
</head><body><div class="box"><h1>遠端背景遊戲伺服已暫停</h1><p>${descHtml}</p>${actionHtml}</div></body></html>`);
  };
}

// Main Web UI
app.get(['/', '/index.html'], (_req: Request, res: Response) => {
  res.sendFile(path.join(WEB_UI_DIR, 'index.html'));
});

app.get('/api/default_prompt', (req: Request, res: Response) => {
  const id = String(req.query.id || DEFAULT_STYLE_ID).trim() || DEFAULT_STYLE_ID;
  const builtin = getBuiltinPromptStyle(id) || getBuiltinPromptStyle(DEFAULT_STYLE_ID);
  res.json({
    r18_prompt: builtin ? builtin.system_prompt : R18_SYSTEM_PROMPT,
    polish_prompt: builtin ? builtin.polish_prompt || '' : '',
    style: builtin,
  });
});

// ---------------------------------------------------------------------------
// Translation Prompt Style Presets Management (Built-in + User Extensible)
// ---------------------------------------------------------------------------
app.get('/api/styles', (_req: Request, res: Response) => {
  const cfg = loadConfig(CONFIG_PATH);
  res.json({
    active_style_id: cfg.active_style_id,
    styles: cfg.prompt_styles,
  });
});

app.post('/api/styles/select', (req: Request, res: Response) => {
  const id = String(req.body?.id || '').trim();
  const cfg = loadConfig(CONFIG_PATH);
  const found = cfg.prompt_styles.find((s) => s.id === id);
  if (!found) {
    res.status(404).json({ error: '找不到指定的翻譯風格' });
    return;
  }
  saveConfig(CONFIG_PATH, {
    active_style_id: found.id,
    r18_prompt: found.system_prompt,
  });
  const updated = loadConfig(CONFIG_PATH);
  res.json({
    ok: true,
    active_style_id: updated.active_style_id,
    active_style: found,
    styles: updated.prompt_styles,
  });
});

app.post('/api/styles/save', (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as {
      id?: string;
      name?: string;
      subtitle?: string;
      description?: string;
      system_prompt?: string;
      polish_prompt?: string;
      set_active?: boolean;
    };
    const name = String(body.name || '').trim().slice(0, 40);
    const subtitle = String(body.subtitle || '').trim().slice(0, 60);
    const description = String(body.description || '').trim().slice(0, 220);
    const systemPrompt = String(body.system_prompt || '').trim();
    const polishPrompt = String(body.polish_prompt || '').trim();

    if (!name) {
      res.status(400).json({ error: '請輸入風格名稱' });
      return;
    }
    if (systemPrompt.length < 10) {
      res.status(400).json({ error: '主力翻譯提示詞內容過短（至少 10 個字元）' });
      return;
    }

    const cfg = loadConfig(CONFIG_PATH);
    const styles = [...cfg.prompt_styles];
    const requestedId = sanitizeStyleId(String(body.id || ''));
    const existingIdx = requestedId ? styles.findIndex((s) => s.id === requestedId) : -1;
    const nowIso = new Date().toISOString();

    let savedStyle: PromptStylePreset;
    if (existingIdx >= 0) {
      const prev = styles[existingIdx];
      savedStyle = {
        ...prev,
        name,
        subtitle,
        description,
        system_prompt: systemPrompt,
        polish_prompt: polishPrompt,
        // If a user edits a built-in's system_prompt or polish_prompt, clear static single_polish_prompt if it no longer matches built-in default unless built-in kept unchanged
        single_polish_prompt:
          prev.builtin && systemPrompt === prev.system_prompt && polishPrompt === (prev.polish_prompt || '')
            ? prev.single_polish_prompt
            : prev.builtin && systemPrompt === getBuiltinPromptStyle(prev.id)?.system_prompt
              ? getBuiltinPromptStyle(prev.id)?.single_polish_prompt
              : '',
        updated_at: nowIso,
      };
      styles[existingIdx] = savedStyle;
    } else {
      if (styles.length >= 30) {
        res.status(400).json({ error: '自訂風格數量已達上限（最多 30 組），請先刪除不需要的風格' });
        return;
      }
      const baseSlug = sanitizeStyleId(name) || 'style';
      let newId = `custom_${baseSlug}_${crypto.randomBytes(3).toString('hex')}`;
      while (styles.some((s) => s.id === newId)) {
        newId = `custom_${baseSlug}_${crypto.randomBytes(4).toString('hex')}`;
      }
      savedStyle = {
        id: newId,
        name,
        subtitle: subtitle || '自訂翻譯風格',
        description,
        builtin: false,
        system_prompt: systemPrompt,
        polish_prompt: polishPrompt,
        single_polish_prompt: '',
        updated_at: nowIso,
      };
      styles.push(savedStyle);
    }

    const nextActiveId = body.set_active ? savedStyle.id : cfg.active_style_id;
    const activeObj = styles.find((s) => s.id === nextActiveId) || styles[0];
    saveConfig(CONFIG_PATH, {
      prompt_styles: styles,
      active_style_id: activeObj.id,
      r18_prompt: activeObj.system_prompt,
    });
    const updated = loadConfig(CONFIG_PATH);
    res.json({
      ok: true,
      style: updated.prompt_styles.find((s) => s.id === savedStyle.id) || savedStyle,
      active_style_id: updated.active_style_id,
      styles: updated.prompt_styles,
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/styles/delete', (req: Request, res: Response) => {
  const id = String(req.body?.id || '').trim();
  const cfg = loadConfig(CONFIG_PATH);
  const target = cfg.prompt_styles.find((s) => s.id === id);
  if (!target) {
    res.status(404).json({ error: '找不到指定的翻譯風格' });
    return;
  }
  if (target.builtin) {
    res.status(400).json({ error: '內建風格無法刪除，您可以選擇「還原內建」恢復原始內容' });
    return;
  }
  const nextStyles = cfg.prompt_styles.filter((s) => s.id !== id);
  const nextActiveId = cfg.active_style_id === id ? DEFAULT_STYLE_ID : cfg.active_style_id;
  const activeObj = nextStyles.find((s) => s.id === nextActiveId) || nextStyles[0];
  saveConfig(CONFIG_PATH, {
    prompt_styles: nextStyles,
    active_style_id: activeObj.id,
    r18_prompt: activeObj.system_prompt,
  });
  const updated = loadConfig(CONFIG_PATH);
  res.json({
    ok: true,
    active_style_id: updated.active_style_id,
    styles: updated.prompt_styles,
  });
});

app.post('/api/styles/reset_builtin', (req: Request, res: Response) => {
  const id = String(req.body?.id || '').trim();
  const factory = getBuiltinPromptStyle(id);
  if (!factory) {
    res.status(400).json({ error: '僅內建風格支援還原出廠預設' });
    return;
  }
  const cfg = loadConfig(CONFIG_PATH);
  const nextStyles = cfg.prompt_styles.map((s) => (s.id === id ? { ...factory } : s));
  const activeObj = nextStyles.find((s) => s.id === cfg.active_style_id) || nextStyles[0];
  saveConfig(CONFIG_PATH, {
    prompt_styles: nextStyles,
    active_style_id: activeObj.id,
    r18_prompt: activeObj.system_prompt,
  });
  const updated = loadConfig(CONFIG_PATH);
  res.json({
    ok: true,
    style: updated.prompt_styles.find((s) => s.id === id) || factory,
    active_style_id: updated.active_style_id,
    styles: updated.prompt_styles,
  });
});

// Config endpoints (never return server-side PIN hash or raw private GitHub update token)
app.get('/api/config', (_req: Request, res: Response) => {
  const cfg = loadConfig(CONFIG_PATH);
  const activeResolved = resolveGameDir(cfg.game_dir);
  if (activeResolved && fs.existsSync(activeResolved)) {
    STATE.activeGameDir = activeResolved;
    const profile = loadGameProfile(activeResolved);
    if (profile.glossary_raw !== undefined) cfg.glossary_raw = profile.glossary_raw;
  }
  const { access_pin_hash, update_token, ...safeCfg } = cfg;
  res.json({
    ...safeCfg,
    has_access_pin: isPinLockActive(access_pin_hash),
    pin_enabled: isPinLockActive(access_pin_hash),
    strict_device_lock: Boolean(cfg.strict_device_lock),
    has_update_token: Boolean(update_token || process.env.FAPTOOL_GITHUB_TOKEN),
    update_token_masked: maskSecretToken(process.env.FAPTOOL_GITHUB_TOKEN || update_token || ''),
  });
});

function sanitizePublicConfigPatch(raw: unknown): Partial<AppConfig> {
  const body = { ...((raw || {}) as Partial<AppConfig>) };
  delete body.access_pin_hash; // Only mutable via /api/auth/pin
  delete body.instance_id; // Immutable host isolation ID
  delete body.strict_device_lock; // Only mutable via /api/devices/lock or /api/auth/pin
  delete body.update_repo; // Only mutable via /api/update/config
  delete body.update_token; // Only mutable via /api/update/config
  delete body.update_auto_check; // Only mutable via /api/update/config
  delete body.update_dismissed_version; // Only mutable via /api/update/dismiss
  delete body.prompt_styles; // Managed via /api/styles/*
  if (body.remote_https_url !== undefined) {
    body.remote_https_url = normalizeRemoteHttpsUrl(String(body.remote_https_url || ''));
  }
  return body;
}

function validateTranslatableGameDir(rawDir: unknown): string {
  const gameDir = resolveGameDir(String(rawDir || ''));
  if (!gameDir) {
    throw new Error('請先輸入或選擇遊戲目錄');
  }
  if (!fs.existsSync(gameDir) || !fs.statSync(gameDir).isDirectory()) {
    throw new Error(`找不到遊戲目錄：${gameDir}`);
  }
  const engine = detectEngine(gameDir);
  if (isUnityWebGlEngine(engine)) {
    throw new Error('此遊戲為 Unity WebGL 作品，FapTool 僅提供雲端遊玩，請前往「遊戲書庫」直接加入並遊玩。');
  }
  return gameDir;
}

app.post('/api/config', (req: Request, res: Response) => {
  let body: Partial<AppConfig>;
  try {
    body = sanitizePublicConfigPatch(req.body);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    return;
  }
  const gdir = resolveGameDir(String(body.game_dir || ''));
  const switched = Boolean(gdir && STATE.activeGameDir && gdir !== STATE.activeGameDir);
  saveConfig(CONFIG_PATH, body);
  // Only persist per-game profile when we are editing the currently active game (never leak Game A's glossary into Game B)
  if (!switched && gdir && fs.existsSync(gdir)) {
    saveGameProfile(gdir, body);
  }
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Private GitHub Release Dual-Track Auto-Updater (User-Confirmed Only)
// ---------------------------------------------------------------------------
app.get('/api/update/status', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(UPDATER.getPublicStatus());
});

app.post('/api/update/config', (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as {
      repo?: string;
      token?: string;
      clear_token?: boolean;
      auto_check?: boolean;
    };
    const patch: Partial<AppConfig> = {};
    if (body.repo !== undefined) {
      patch.update_repo = validateGithubRepo(String(body.repo || ''));
    }
    if (body.clear_token === true) {
      patch.update_token = '';
    } else if (typeof body.token === 'string' && body.token.trim()) {
      const cleanToken = body.token.trim();
      if (cleanToken.length < 12 || /\s/.test(cleanToken)) {
        res.status(400).json({ error: 'GitHub Token 格式不正確（不可含空白字元）' });
        return;
      }
      patch.update_token = cleanToken;
    }
    if (body.auto_check !== undefined) {
      patch.update_auto_check = Boolean(body.auto_check);
    }
    saveConfig(CONFIG_PATH, patch);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, status: UPDATER.getPublicStatus() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/update/check', async (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const result = await UPDATER.checkForUpdate({ manual: true });
    if (result.update_available) {
      console.log(`FAPTOOL_UPDATE_AVAILABLE version=${result.latest_version} track=${result.track}`);
    }
    res.json({ ok: true, result, status: UPDATER.getPublicStatus() });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : String(err),
      status: UPDATER.getPublicStatus(),
    });
  }
});

app.post('/api/update/dismiss', (req: Request, res: Response) => {
  const version = String((req.body as { version?: string } | undefined)?.version || '').trim();
  UPDATER.dismissVersion(version);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, status: UPDATER.getPublicStatus() });
});

app.post('/api/update/apply', async (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  if (STATE.running) {
    res.status(409).json({ error: '目前有翻譯任務正在執行中，請先暫停或等待完成後再進行更新。' });
    return;
  }
  try {
    const result = await UPDATER.applyCheckedUpdate();
    res.json(result);
    // Give HTTP response time to flush cleanly before signaling FapTool.exe to restart/swap
    setTimeout(() => {
      try {
        TUNNEL.stop();
      } catch {
        // ignore
      }
      if (result.restart_code === 42) {
        console.log(`FAPTOOL_RESTART_REQUESTED code=42 version=${result.target_version}`);
      } else {
        console.log(`FAPTOOL_FULL_UPDATE_REQUESTED code=43 version=${result.target_version}`);
      }
      process.exit(result.restart_code);
    }, 450);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : String(err),
      status: UPDATER.getPublicStatus(),
    });
  }
});

app.get('/api/models', (_req: Request, res: Response) => {
  res.json({
    ...buildRoleModelCatalogs([]),
    catalog: GEMINI_MODEL_CATALOG,
  });
});

app.post('/api/models/discover', async (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as { api_base?: string; api_keys_raw?: string };
    const cfg = loadConfig(CONFIG_PATH);
    const apiBase = String(body.api_base ?? cfg.api_base ?? '').trim();
    const rawKeys = String(body.api_keys_raw ?? cfg.api_keys_raw ?? '');
    const keys = parseApiKeys(rawKeys);
    const apiKey = keys[0] || '';
    if (body.api_keys_raw !== undefined && keys.length > 0) {
      saveConfig(CONFIG_PATH, { ...cfg, api_base: apiBase || cfg.api_base, api_keys_raw: rawKeys });
    }
    const discovered = await discoverGeminiModels(apiBase, apiKey);
    const catalogs = buildRoleModelCatalogs(discovered.models);
    res.json({
      ...catalogs,
      source: discovered.source,
      warning: discovered.warning || '',
      has_key: Boolean(apiKey),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/fs/browse', (req: Request, res: Response) => {
  try {
    const rawDir = String(req.query.dir || '').trim();
    const q = String(req.query.q || '').trim().normalize('NFKC').toLowerCase();
    const defaultStartDir =
      process.platform === 'win32' && PATHS.mode !== 'workspace'
        ? os.homedir()
        : PATHS.appRoot;
    const targetDir = rawDir ? resolveGameDir(rawDir) : defaultStartDir;

    if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
      res.status(400).json({ error: `找不到目錄：${targetDir}` });
      return;
    }

    const parent = path.dirname(targetDir);
    const hasParent = parent !== targetDir;
    const drives = listWindowsDrives();

    const subdirs: Array<{
      name: string;
      path: string;
      is_rpgm: boolean;
      engine: string;
      is_demo: boolean;
    }> = [];

    let dirents: fs.Dirent[] = [];
    try {
      dirents = fs.readdirSync(targetDir, { withFileTypes: true });
    } catch {
      dirents = [];
    }

    const resolvedDemo = path.resolve(DEMO_GAME_DIR);
    for (const ent of dirents) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith('.') || ent.name === 'node_modules' || ent.name === '__pycache__') continue;
      const fullPath = path.join(targetDir, ent.name);
      const hasMv = fs.existsSync(path.join(fullPath, 'www', 'data', 'System.json'));
      const hasMz = fs.existsSync(path.join(fullPath, 'data', 'System.json'));
      const isRpgm = hasMv || hasMz;
      const wolfInfo = !isRpgm ? inspectWolfGame(fullPath) : null;
      const advInfo = !isRpgm && !wolfInfo ? inspectAdvGame(fullPath) : null;
      const unityWebGl = !isRpgm && !wolfInfo && !advInfo ? inspectUnityWebGlGame(fullPath) : null;
      const isGame = isRpgm || wolfInfo !== null || advInfo !== null || unityWebGl !== null;
      const engine = isRpgm
        ? detectRpgmEngine(fullPath)
        : wolfInfo
          ? wolfInfo.engine
          : advInfo
            ? advInfo.engine
            : unityWebGl
              ? unityWebGl.engine
              : '';
      if (q && !ent.name.normalize('NFKC').toLowerCase().includes(q) && !fullPath.toLowerCase().includes(q)) {
        continue;
      }
      subdirs.push({
        name: ent.name,
        path: fullPath,
        is_rpgm: isGame,
        engine,
        is_demo: path.resolve(fullPath) === resolvedDemo,
      });
    }

    subdirs.sort((a, b) => Number(b.is_rpgm) - Number(a.is_rpgm) || a.name.localeCompare(b.name));

    const scanRoots = [targetDir];
    if (fs.existsSync(DEMO_GAME_DIR)) scanRoots.push(PATHS.appRoot);
    const discoveredRpgm = discoverRpgmGames(scanRoots, 3, DEMO_GAME_DIR);
    const discoveredWolf = discoverWolfGames([targetDir], 3, [DEMO_GAME_DIR]);
    const discoveredAdv = discoverAdvGames([targetDir], 3, [DEMO_GAME_DIR]);
    const discoveredUnityWebGl = discoverUnityWebGlGames([targetDir], 3);
    const seenPaths = new Set(discoveredRpgm.map((g) => path.resolve(g.path)));
    const discoveredAll: Array<{
      name: string;
      path: string;
      data_dir?: string;
      engine: string;
      is_demo: boolean;
    }> = [...discoveredRpgm];
    for (const g of discoveredWolf) {
      const rp = path.resolve(g.path);
      if (!seenPaths.has(rp)) {
        seenPaths.add(rp);
        discoveredAll.push({ ...g, data_dir: g.path });
      }
    }
    for (const g of discoveredAdv) {
      const rp = path.resolve(g.path);
      if (!seenPaths.has(rp)) {
        seenPaths.add(rp);
        discoveredAll.push({ ...g, data_dir: g.path });
      }
    }
    for (const g of discoveredUnityWebGl) {
      const rp = path.resolve(g.path);
      if (!seenPaths.has(rp)) {
        seenPaths.add(rp);
        discoveredAll.push({ ...g, data_dir: g.path });
      }
    }
    const detectedGames = q
      ? discoveredAll.filter(
          (g) =>
            g.name.normalize('NFKC').toLowerCase().includes(q) ||
            g.path.normalize('NFKC').toLowerCase().includes(q) ||
            g.engine.toLowerCase().includes(q),
        )
      : discoveredAll;

    const curHasRpgm =
      fs.existsSync(path.join(targetDir, 'data', 'System.json')) ||
      fs.existsSync(path.join(targetDir, 'www', 'data', 'System.json'));
    const curWolfInfo = !curHasRpgm ? inspectWolfGame(targetDir) : null;
    const curAdvInfo = !curHasRpgm && !curWolfInfo ? inspectAdvGame(targetDir) : null;
    const curUnityWebGl = !curHasRpgm && !curWolfInfo && !curAdvInfo ? inspectUnityWebGlGame(targetDir) : null;
    const curIsGame = curHasRpgm || curWolfInfo !== null || curAdvInfo !== null || curUnityWebGl !== null;
    const curEngine = curHasRpgm
      ? detectRpgmEngine(targetDir)
      : curWolfInfo
        ? curWolfInfo.engine
        : curAdvInfo
          ? curAdvInfo.engine
          : curUnityWebGl
            ? curUnityWebGl.engine
            : '';

    res.json({
      current_dir: targetDir,
      parent_dir: hasParent ? parent : '',
      drives,
      platform: process.platform,
      current_is_rpgm: curIsGame,
      current_engine: curEngine,
      subdirs: subdirs.slice(0, 120),
      detected_games: detectedGames,
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/library', (_req: Request, res: Response) => {
  const games = LIBRARY.listGames().map((g) => {
    let save_count = 0;
    if (g.exists && g.game_dir) {
      try {
        save_count = listSaveSlots(g.game_dir).slots.length;
      } catch {
        save_count = 0;
      }
    }
    return { ...g, save_count };
  });
  res.json({ games });
});

app.get(['/api/library/cover/:gid', '/cover/:gid'], requireMobileAuth('json'), (req: Request, res: Response) => {
  const gid = String(req.params.gid || '').trim();
  const coverP = gid ? LIBRARY.getCoverPath(gid) : null;
  if (!coverP || !fs.existsSync(coverP)) {
    res.status(404).json({ error: 'Cover not found' });
    return;
  }
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(coverP);
});

async function buildMobileConnectPayload(req: Request, targetGameId = '') {
  const cfg = loadConfig(CONFIG_PATH);
  const lanInfo = selectBestLanIp(cfg.selected_lan_ip);
  const lanIp = lanInfo.selected;
  const lanIps = lanInfo.candidates.length > 0 ? lanInfo.candidates.map((c) => c.ip) : ['127.0.0.1'];
  const hostHeader = req.get('host') || '';
  const protoHeader = String(req.headers['x-forwarded-proto'] || req.protocol || 'http')
    .split(',')[0]
    .trim();
  const isHostLoopback = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(hostHeader.trim());
  const currentOrigin = hostHeader && !isHostLoopback ? `${protoHeader}://${hostHeader}` : `http://${lanIp}:${ACTIVE_PORT}`;
  const isCurrentHttps = protoHeader === 'https' && !isHostLoopback;

  const targetGame = targetGameId ? LIBRARY.getGame(targetGameId) : null;
  const targetPath = targetGame ? `/play/${encodeURIComponent(targetGame.id)}/` : '/lan/';

  const tunnelStatus = TUNNEL.getStatus();
  const activeTunnelOrigin = tunnelStatus.running && tunnelStatus.url ? tunnelStatus.url : '';

  const lanHttpsPort = Number(cfg.lan_https_port || LOCAL_HTTPS_PORT || 3443);
  const schemeAHttpsUrl = `https://${lanIp}:${lanHttpsPort}${targetPath}`;
  const schemeAHttpUrl = `http://${lanIp}:${ACTIVE_PORT}${targetPath}`;
  const configuredRemote = cfg.remote_https_url
    ? `${cfg.remote_https_url.replace(/\/+$/, '')}${targetPath}`
    : '';
  const schemeBUrl =
    (activeTunnelOrigin ? `${activeTunnelOrigin}${targetPath}` : '') ||
    configuredRemote ||
    (isCurrentHttps ? `${currentOrigin}${targetPath}` : '');

  const preferredUrl =
    schemeBUrl ||
    (LOCAL_HTTPS_ACTIVE ? schemeAHttpsUrl : isCurrentHttps ? `${currentOrigin}${targetPath}` : schemeAHttpUrl);

  const [qrPreferredSvg, qrLanSvg, qrRemoteSvg, firewall] = await Promise.all([
    generateQrSvg(preferredUrl),
    generateQrSvg(LOCAL_HTTPS_ACTIVE ? schemeAHttpsUrl : schemeAHttpUrl),
    schemeBUrl ? generateQrSvg(schemeBUrl) : Promise.resolve(''),
    checkWindowsFirewallStatus(ACTIVE_PORT),
  ]);

  return {
    running: STATE.lanEnabled,
    headless_pc_mode: true,
    save_sync_enabled: true,
    port: ACTIVE_PORT,
    lan_ip: lanIp,
    lan_ips: lanIps,
    selected_lan_ip: cfg.selected_lan_ip || '',
    has_physical_lan: lanInfo.hasPhysicalLan,
    lan_candidates: lanInfo.candidates,
    firewall,
    local_https_active: LOCAL_HTTPS_ACTIVE,
    lan_https_port: lanHttpsPort,
    scheme_a_https_url: schemeAHttpsUrl,
    scheme_a_http_url: schemeAHttpUrl,
    remote_https_url: cfg.remote_https_url || '',
    scheme_b_url: schemeBUrl,
    preferred_url: preferredUrl,
    portal_path: '/lan/',
    target_play_path: targetPath,
    target_game_title: targetGame ? targetGame.title : '',
    pin_enabled: isPinLockActive(cfg.access_pin_hash),
    strict_device_lock: Boolean(cfg.strict_device_lock),
    gate_active: isAccessGateActive(cfg),
    trusted_device_count: DEVICES.countDevices(cfg.instance_id),
    instance_id_short: cfg.instance_id.slice(0, 12),
    pin_env_managed: Boolean((process.env.FAPTOOL_ACCESS_PIN || '').trim()),
    tunnel: tunnelStatus,
    runtime_mode: PATHS.mode,
    data_dir: PATHS.dataDir,
    qr_svg: qrPreferredSvg,
    qr_lan_svg: qrLanSvg,
    qr_remote_svg: qrRemoteSvg,
    commands: {
      scheme_a_mkcert: `mkcert -key-file lan-key.pem -cert-file lan-cert.pem ${lanIp} localhost 127.0.0.1`,
      scheme_a_run: `HTTPS_CERT_PATH=./lan-cert.pem HTTPS_KEY_PATH=./lan-key.pem HTTPS_PORT=${lanHttpsPort} npm run start`,
      scheme_b_tailscale: `tailscale serve --bg http://localhost:${ACTIVE_PORT}`,
      scheme_b_cloudflare: `cloudflared tunnel --url http://127.0.0.1:${ACTIVE_PORT} --edge-ip-version 4 --protocol http2`,
    },
  };
}

// ---- One-Click External HTTPS Tunnel APIs (Authenticated & Same-Origin Protected) ----
app.get('/api/tunnel/status', (_req: Request, res: Response) => {
  res.json(TUNNEL.getStatus());
});

app.post('/api/tunnel/start', async (req: Request, res: Response) => {
  try {
    const cfg = loadConfig(CONFIG_PATH);
    const autoLock = req.body?.enable_lock !== false;
    const gameId = String(req.body?.game_id || '').trim();

    // Ensure LAN portal is enabled BEFORE probing so /api/connect/ping reports active status
    STATE.lanEnabled = true;

    // Start Cloudflare HTTPS tunnel with IPv4-first fallback + live end-to-end ping verification
    const tunnel = await TUNNEL.start(ACTIVE_PORT, {
      instanceShort: cfg.instance_id.slice(0, 12),
      autoDownload: true,
    });
    const ownerDevId = ensureCallerRegisteredDevice(req, res, cfg);
    if (autoLock && !cfg.strict_device_lock) {
      saveConfig(CONFIG_PATH, { strict_device_lock: true });
    }

    appendLog(
      `已一鍵開啟外網加密通道 (Cloudflare HTTPS · ${tunnel.protocol_used || 'auto'})：${tunnel.url}` +
        (tunnel.latency_ms !== null ? `（已實測驗證可連通，延遲 ${tunnel.latency_ms}ms）` : ''),
    );

    const connect = await buildMobileConnectPayload(req, gameId);
    res.json({
      ok: true,
      tunnel,
      connect,
      current_device_id: ownerDevId,
    });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : String(err),
      tunnel: TUNNEL.getStatus(),
    });
  }
});

app.post('/api/tunnel/stop', async (req: Request, res: Response) => {
  const gameId = String(req.body?.game_id || '').trim();
  const tunnel = TUNNEL.stop();
  appendLog('已關閉一鍵外網加密通道。');
  const connect = await buildMobileConnectPayload(req, gameId);
  res.json({ ok: true, tunnel, connect });
});

app.get('/api/mobile/connect', async (req: Request, res: Response) => {
  try {
    const gameId = String(req.query.game_id || '').trim();
    res.json(await buildMobileConnectPayload(req, gameId));
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Select preferred LAN network interface (saves selected_lan_ip; empty string reverts to auto-rank)
app.post('/api/connect/lan_ip', async (req: Request, res: Response) => {
  try {
    const rawIp = String(req.body?.ip ?? '').trim();
    const gameId = String(req.body?.game_id || '').trim();
    if (rawIp && !isValidIpv4(rawIp)) {
      res.status(400).json({ error: '無效的 IPv4 位址格式' });
      return;
    }
    if (rawIp) {
      const info = selectBestLanIp();
      if (!info.candidates.some((c) => c.ip === rawIp)) {
        res.status(400).json({ error: '此 IP 位址不在目前本機啟用的網路介面清單中' });
        return;
      }
    }
    saveConfig(CONFIG_PATH, { selected_lan_ip: rawIp });
    const [connect, lanStatus] = await Promise.all([
      buildMobileConnectPayload(req, gameId),
      Promise.resolve(getLanStatus(req)),
    ]);
    appendLog(rawIp ? `已切換家裡區網網卡位址：${rawIp}` : '已切換為自動偵測最佳實體區網 IP');
    res.json({ ok: true, connect, lan_status: lanStatus });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Live end-to-end connection self-diagnostic (Loopback + LAN NIC + Windows Firewall + External Tunnel)
app.get('/api/connect/diagnose', async (_req: Request, res: Response) => {
  try {
    const cfg = loadConfig(CONFIG_PATH);
    const lanInfo = selectBestLanIp(cfg.selected_lan_ip);
    const report = await runConnectionDiagnostics({
      port: ACTIVE_PORT,
      selectedLanIp: lanInfo.selected,
      hasPhysicalLan: lanInfo.hasPhysicalLan,
      instanceShort: cfg.instance_id.slice(0, 12),
      lanEnabled: STATE.lanEnabled,
      tunnelUrl: TUNNEL.getActiveUrl(),
      customRemoteUrl: cfg.remote_https_url,
    });
    res.json(report);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// One-click Windows Defender Firewall inbound rule helper (strictly direct localhost owner only!)
app.post('/api/connect/firewall_fix', async (req: Request, res: Response) => {
  if (!isDirectLocalHostRequest(req)) {
    res.status(403).json({ error: '僅限本機主機操作防火牆設定，遠端裝置無法執行' });
    return;
  }
  try {
    const result = await applyWindowsFirewallFix(ACTIVE_PORT);
    appendLog(result.message);
    res.status(result.ok ? 200 : 400).json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/mobile/settings', async (req: Request, res: Response) => {
  if (!verifySameOriginMutation(req)) {
    res.status(403).json({ error: '來源驗證失敗' });
    return;
  }
  try {
    const rawUrl = String(req.body?.remote_https_url ?? '');
    const normalized = normalizeRemoteHttpsUrl(rawUrl);
    const rawPort = Number(req.body?.lan_https_port ?? LOCAL_HTTPS_PORT);
    const lanHttpsPort = Number.isFinite(rawPort) && rawPort >= 1024 && rawPort <= 65535 ? Math.floor(rawPort) : 3443;
    const gameId = String(req.body?.game_id || '').trim();
    saveConfig(CONFIG_PATH, { remote_https_url: normalized, lan_https_port: lanHttpsPort });
    res.json(await buildMobileConnectPayload(req, gameId));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Host <-> Device Bidirectional Save Auto-Sync APIs (strict instance isolation + conflict guard)
function verifySaveInstanceHeader(req: Request, res: Response): AppConfig | null {
  const cfg = loadConfig(CONFIG_PATH);
  const reqInstance = String(req.headers['x-faptool-instance'] || '').trim();
  if (reqInstance && reqInstance !== cfg.instance_id) {
    res.status(409).json({ error: '主機識別碼不符，已攔截跨主機存檔操作' });
    return null;
  }
  return cfg;
}

app.get('/api/saves/:gid', requireMobileAuth('json'), (req: Request, res: Response) => {
  const cfg = verifySaveInstanceHeader(req, res);
  if (!cfg) return;
  const gid = String(req.params.gid || '').trim();
  const game = gid ? LIBRARY.getGame(gid) : null;
  if (!game || !fs.existsSync(game.game_dir)) {
    res.status(404).json({ error: '找不到對應遊戲目錄' });
    return;
  }
  try {
    res.json({ ...listSaveSlots(game.game_dir), instanceId: cfg.instance_id });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/saves/:gid/bundle', requireMobileAuth('json'), (req: Request, res: Response) => {
  const cfg = verifySaveInstanceHeader(req, res);
  if (!cfg) return;
  const gid = String(req.params.gid || '').trim();
  const game = gid ? LIBRARY.getGame(gid) : null;
  if (!game || !fs.existsSync(game.game_dir)) {
    res.status(404).json({ error: '找不到對應遊戲目錄' });
    return;
  }
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ...readSaveBundle(game.game_dir), instanceId: cfg.instance_id });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/saves/:gid/:slot', requireMobileAuth('json'), (req: Request, res: Response) => {
  const cfg = verifySaveInstanceHeader(req, res);
  if (!cfg) return;
  const gid = String(req.params.gid || '').trim();
  const slot = String(req.params.slot || '').trim();
  const game = gid ? LIBRARY.getGame(gid) : null;
  if (!game || !fs.existsSync(game.game_dir)) {
    res.status(404).json({ error: '找不到對應遊戲目錄' });
    return;
  }
  try {
    const rec = readSaveSlot(game.game_dir, slot);
    if (!rec) {
      res.status(404).json({ error: '存檔槽不存在' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ...rec, instanceId: cfg.instance_id });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.put('/api/saves/:gid/:slot', requireMobileAuth('json'), (req: Request, res: Response) => {
  const cfg = verifySaveInstanceHeader(req, res);
  if (!cfg) return;
  const gid = String(req.params.gid || '').trim();
  const slot = String(req.params.slot || '').trim();
  const game = gid ? LIBRARY.getGame(gid) : null;
  if (!game || !fs.existsSync(game.game_dir)) {
    res.status(404).json({ error: '找不到對應遊戲目錄' });
    return;
  }
  try {
    const data = req.body?.data;
    if (typeof data !== 'string') {
      res.status(400).json({ error: '缺少有效的存檔資料字串' });
      return;
    }
    const baseMtimeMs = Number(req.body?.baseMtimeMs || 0);
    if (baseMtimeMs > 0) {
      const existing = readSaveSlot(game.game_dir, slot);
      if (existing && existing.mtimeMs > baseMtimeMs + 1500) {
        res.status(409).json({
          error: '主機已有更新的存檔版本，已阻止舊分頁覆蓋',
          latest: existing,
          instanceId: cfg.instance_id,
        });
        return;
      }
    }
    const meta = writeSaveSlot(game.game_dir, slot, data);
    res.json({ ok: true, ...meta, instanceId: cfg.instance_id });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.delete('/api/saves/:gid/:slot', requireMobileAuth('json'), (req: Request, res: Response) => {
  const cfg = verifySaveInstanceHeader(req, res);
  if (!cfg) return;
  const gid = String(req.params.gid || '').trim();
  const slot = String(req.params.slot || '').trim();
  const game = gid ? LIBRARY.getGame(gid) : null;
  if (!game || !fs.existsSync(game.game_dir)) {
    res.status(404).json({ error: '找不到對應遊戲目錄' });
    return;
  }
  try {
    const removed = deleteSaveSlot(game.game_dir, slot);
    res.json({ ok: true, removed, instanceId: cfg.instance_id });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/lan/status', (req: Request, res: Response) => {
  res.json(getLanStatus(req));
});

app.get('/api/translate/status', (_req: Request, res: Response) => {
  res.json({
    active_game_dir: STATE.activeGameDir,
    running: STATE.running,
    done: STATE.done,
    total: STATE.total,
    failed_count: STATE.failedEntries.length,
    logs: STATE.logs.slice(-120),
  });
});

function matchesEditorQuery(text: string, normQuery: string, mode: ControlCodeMode = 'rpgm'): boolean {
  if (!normQuery) return true;
  const rawNorm = text.normalize('NFKC').toLowerCase();
  if (rawNorm.includes(normQuery)) return true;
  const stripped = protectControlCodes(text, mode)
    .masked.replace(/__TAG_\d+__/g, '')
    .normalize('NFKC')
    .toLowerCase();
  return stripped.includes(normQuery);
}

app.get('/api/editor/search', (req: Request, res: Response) => {
  const q = String(req.query.q || '').trim().normalize('NFKC').toLowerCase();
  const filter = String(req.query.filter || (req.query.only_failed === '1' ? 'untranslated' : 'all'));
  const cfg = loadConfig(CONFIG_PATH);
  const rawGameDir = String(req.query.game_dir || cfg.game_dir || '');
  const gameDir = resolveGameDir(rawGameDir);

  if (!gameDir || !fs.existsSync(gameDir)) {
    res.json({
      rows: [],
      matched_count: 0,
      total_count: 0,
      translated_count: 0,
      untranslated_count: 0,
      failed_in_db: 0,
    });
    return;
  }

  const lang = String(req.query.target_lang || cfg.target_lang || '繁體中文').trim();
  const scanJs = Boolean(cfg.scan_plugins_js);
  const cachePath = getCachePath(gameDir);
  const cache = new TranslationCache(cachePath);
  if (fs.existsSync(cachePath)) {
    cache.sanitizePolluted(lang);
  }

  const editorCodeMode: ControlCodeMode = isWolfTargetDir(gameDir)
    ? 'wolf'
    : isAdvTargetDir(gameDir)
      ? 'adv'
      : 'rpgm';
  let entries: TextEntry[] = [];
  try {
    entries = extractAnyEntries(gameDir, scanJs);
  } catch {
    entries = [];
  }

  let translatedCount = 0;
  let untranslatedCount = 0;
  let failedCount = 0;

  const allRows: Array<{
    src: string;
    dst: string;
    model: string;
    category: string;
    status: 'translated' | 'untranslated' | 'failed';
    is_failed: boolean;
    is_untranslated: boolean;
    fail_reason: string;
  }> = [];

  const seenSrc = new Set<string>();
  for (const e of entries) {
    seenSrc.add(e.text);
    const rec = cache.getRecord(e.text, lang);
    const validDst = cache.get(e.text, lang);
    if (validDst !== null && rec) {
      translatedCount++;
      allRows.push({
        src: e.text,
        dst: validDst,
        model: rec.model,
        category: e.category,
        status: 'translated',
        is_failed: false,
        is_untranslated: false,
        fail_reason: '',
      });
    } else if (rec && rec.model === '__FAILED__') {
      failedCount++;
      untranslatedCount++;
      allRows.push({
        src: e.text,
        dst: e.text,
        model: '__FAILED__',
        category: e.category,
        status: 'failed',
        is_failed: true,
        is_untranslated: true,
        fail_reason: rec.failReason || '翻譯失敗或遭防汙染攔截',
      });
    } else {
      untranslatedCount++;
      allRows.push({
        src: e.text,
        dst: '',
        model: '',
        category: e.category,
        status: 'untranslated',
        is_failed: false,
        is_untranslated: true,
        fail_reason: '尚未翻譯',
      });
    }
  }

  const filtered = allRows.filter((r) => {
    if (filter === 'untranslated' && !r.is_untranslated) return false;
    if (filter === 'failed' && !r.is_failed) return false;
    if (filter === 'translated' && r.is_untranslated) return false;
    if (q) {
      return matchesEditorQuery(r.src, q, editorCodeMode) || matchesEditorQuery(r.dst, q, editorCodeMode);
    }
    return true;
  });

  // Sort failed first, then untranslated, then translated
  const rank = { failed: 0, untranslated: 1, translated: 2 };
  filtered.sort((a, b) => rank[a.status] - rank[b.status]);

  res.json({
    rows: filtered.slice(0, 500),
    matched_count: filtered.length,
    total_count: allRows.length,
    translated_count: translatedCount,
    untranslated_count: untranslatedCount,
    failed_in_db: failedCount,
  });
});

app.get('/api/export_patch_zip', async (req: Request, res: Response) => {
  try {
    const cfg = loadConfig(CONFIG_PATH);
    const gameDir = resolveGameDir(String(req.query.game_dir || cfg.game_dir || ''));
    if (!gameDir) {
      res.status(400).json({ error: '未設定遊戲目錄' });
      return;
    }

    const zip = new JSZip();

    if (isWolfTargetDir(gameDir)) {
      for (const pf of collectWolfPatchFilesForZip(gameDir)) {
        zip.file(pf.relPath, fs.readFileSync(pf.filePath));
      }
    } else if (isAdvTargetDir(gameDir)) {
      for (const pf of collectAdvPatchFilesForZip(gameDir)) {
        zip.file(pf.relPath, fs.readFileSync(pf.filePath));
      }
    } else {
      const dataDir = findDataDir(gameDir);
      const baseDir = path.dirname(dataDir);

      for (const name of fs.readdirSync(dataDir).sort()) {
        if (name.endsWith('.json')) {
          const jf = path.join(dataDir, name);
          const rel = path.relative(gameDir, jf).replace(/\\/g, '/');
          zip.file(rel, fs.readFileSync(jf));
        }
      }

      const fontsDir = path.join(baseDir, 'fonts');
      if (fs.existsSync(fontsDir) && fs.statSync(fontsDir).isDirectory()) {
        for (const name of fs.readdirSync(fontsDir)) {
          if (!name.endsWith('.bak')) {
            const ff = path.join(fontsDir, name);
            if (fs.statSync(ff).isFile()) {
              zip.file(path.relative(gameDir, ff).replace(/\\/g, '/'), fs.readFileSync(ff));
            }
          }
        }
      }

      const jsDir = path.join(baseDir, 'js');
      for (const jp of [
        path.join(jsDir, 'plugins.js'),
        path.join(jsDir, 'plugins', 'R18Translator_QoL.js'),
        path.join(jsDir, 'plugins', MENU_HOOK_PLUGIN_FILE),
      ]) {
        if (fs.existsSync(jp) && fs.statSync(jp).isFile()) {
          zip.file(path.relative(gameDir, jp).replace(/\\/g, '/'), fs.readFileSync(jp));
        }
      }
    }

    const zipBytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const rj = extractRjCode(gameDir);
    const patchName = rj ? `${rj}_patch.zip` : 'patch.zip';
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${patchName}"`);
    res.send(zipBytes);
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

app.get('/api/export_json', (req: Request, res: Response) => {
  const cfg = loadConfig(CONFIG_PATH);
  const gameDir = resolveGameDir(String(req.query.game_dir || cfg.game_dir || ''));
  if (!gameDir) {
    res.status(400).json({ error: '未設定遊戲目錄' });
    return;
  }
  const cachePath = getCachePath(gameDir);
  if (!fs.existsSync(cachePath)) {
    res.status(400).json({ error: '此遊戲尚無翻譯快取' });
    return;
  }
  const cache = new TranslationCache(cachePath);
  const mapping = cache.getAllMap(String(cfg.target_lang || '繁體中文'));
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="translations_export.json"');
  res.send(JSON.stringify(mapping, null, 2));
});

app.post('/api/scan', async (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as Partial<AppConfig> & { auto_unpack_wolf?: boolean };
    const gameDir = resolveGameDir(String(body.game_dir || ''));
    if (!gameDir) {
      res.status(400).json({ error: '請先輸入遊戲目錄路徑，或點擊「載入範例」' });
      return;
    }

    const rpgmEngine = detectRpgmEngine(gameDir);
    let wolfInfo = rpgmEngine === 'Unknown' ? inspectWolfGame(gameDir) : null;
    const advInfo = rpgmEngine === 'Unknown' && !wolfInfo ? inspectAdvGame(gameDir) : null;
    if (rpgmEngine === 'Unknown' && !wolfInfo && !advInfo && isUnityWebGlDir(gameDir)) {
      res.status(400).json({
        error: 'Unity 遊戲不支援翻譯功能；此為 Unity WebGL 遊戲，請切換至「遊戲書庫」加入後即可透過雲端／區網瀏覽器遊玩。',
      });
      return;
    }

    let wolfAutoUnpacked = false;
    let wolfUnpackTool = '';
    let wolfArchivedBackups: string[] = [];
    let wolfUnpackError = '';
    if (
      wolfInfo &&
      wolfInfo.unpackedDataRequired &&
      body.auto_unpack_wolf !== false &&
      process.platform === 'win32'
    ) {
      try {
        appendLog(
          `偵測到未解包 WOLF RPG 封包 (${wolfInfo.wolfArchives.map((p) => path.basename(p)).join(', ')})，正在自動解包至 Data/...`,
        );
        const unpackRes = await unpackWolfGameArchives(gameDir, TOOLS_DIR, {
          backupArchives: true,
          onLog: appendLog,
        });
        wolfAutoUnpacked = Boolean(unpackRes.ok && !unpackRes.already_unpacked);
        wolfUnpackTool = unpackRes.tool_used || '';
        wolfArchivedBackups = unpackRes.archived_backups || [];
        wolfInfo = inspectWolfGame(gameDir) || wolfInfo;
      } catch (uErr) {
        wolfUnpackError = uErr instanceof Error ? uErr.message : String(uErr);
        appendLog(`WOLF RPG 自動解包未完成：${wolfUnpackError}`);
      }
    }

    const gameChanged = switchActiveGameIfNeeded(gameDir);
    const profile = loadGameProfile(gameDir);
    const lang = String(profile.target_lang || body.target_lang || '繁體中文').trim();
    const scanJs = Boolean(
      profile.scan_plugins_js !== undefined
        ? profile.scan_plugins_js
        : gameChanged
          ? false
          : (body.scan_plugins_js ?? false),
    );
    const dataDir = wolfInfo
      ? wolfInfo.dataDir
      : advInfo
        ? advInfo.webRoot || advInfo.rootDir
        : findDataDir(gameDir);
    const engine = wolfInfo ? wolfInfo.engine : advInfo ? advInfo.engine : rpgmEngine;
    const summary = summarizeGameProgress(gameDir, lang, scanJs);

    const r18Cnt = summary.entries.filter((e) => e.category === 'r18').length;
    const dlgCnt = summary.entries.filter((e) => e.category === 'dialogue').length;
    const uiCnt = summary.entries.filter((e) => e.category === 'ui').length;
    const totalChars = summary.entries.reduce((sum, e) => sum + e.text.length, 0);
    const hasBak = hasAnyBackup(gameDir);

    LIBRARY.registerGame(gameDir, {
      cachedCount: summary.translatedCount,
      hasBackup: hasBak,
    });

    // Always return clean per-game profile defaults on game switch so previous game's glossary never bleeds over
    const isolatedProfile: Partial<AppConfig> = {
      glossary_raw: profile.glossary_raw ?? (gameChanged ? '' : (body.glossary_raw ?? '')),
      target_lang: lang,
      wrap_width: profile.wrap_width ?? Number(body.wrap_width ?? 24),
      scan_plugins_js: scanJs,
    };

    const needsLocaleInfo = Boolean(wolfInfo || (advInfo && (advInfo.engine === 'KiriKiri' || advInfo.engine === 'Artemis')));
    const primaryExe = needsLocaleInfo ? findPrimaryGameExe(gameDir) : null;
    const leStatus = needsLocaleInfo ? detectLocaleEmulator(TOOLS_DIR) : null;
    const mojibakeFiles = needsLocaleInfo ? detectMojibakeFilenames(gameDir) : [];
    const hasLauncherBat = needsLocaleInfo && fs.existsSync(path.join(gameDir, LOCALE_LAUNCHER_BAT_NAME));

    const cleanedNote =
      summary.pollutedCleaned > 0 ? ` | 已攔截隔離 ${summary.pollutedCleaned} 句汙染快取` : '';
    const encWarn =
      advInfo && advInfo.encryptedXp3Files.length > 0
        ? ` | 注意：偵測到加密/保護封包 (${advInfo.encryptedXp3Files.map((p) => path.basename(p)).join(', ')})`
        : wolfInfo && wolfInfo.unpackedDataRequired
          ? ` | 注意：偵測到未解包封包 (${wolfInfo.wolfArchives.map((p) => path.basename(p)).join(', ')})`
          : '';
    appendLog(
      `掃描完成 [${engine}]：${path.basename(gameDir)} | 總計 ${summary.entries.length} 句 (${totalChars.toLocaleString()} 字) | ` +
        `已譯 ${summary.translatedCount} / 未譯 ${summary.untranslatedCount} (含失敗 ${summary.failedCount})${cleanedNote}${encWarn}`,
    );

    res.json({
      data_dir: dataDir,
      game_dir: gameDir,
      engine,
      is_adv: Boolean(advInfo),
      is_wolf: Boolean(wolfInfo),
      ...(advInfo
        ? {
            adv_info: {
              engine: advInfo.engine,
              loose_script_count: advInfo.looseScriptFiles.length,
              xp3_count: advInfo.xp3Files.length,
              unencrypted_xp3_files: advInfo.unencryptedXp3Files.map((p) => path.basename(p)),
              encrypted_xp3_files: advInfo.encryptedXp3Files.map((p) => path.basename(p)),
              xp3_script_count: advInfo.xp3ScriptCount,
              unpacked_rpy_required: Boolean(advInfo.unpackedRpyRequired),
              patch_xp3_exists: advInfo.patchXp3Exists,
            },
          }
        : {}),
      ...(wolfInfo
        ? {
            wolf_info: {
              map_count: wolfInfo.mapFiles.length,
              db_count: wolfInfo.dbFiles.length,
              has_common_event: Boolean(wolfInfo.commonEventFile),
              wolf_archives: wolfInfo.wolfArchives.map((p) => path.basename(p)),
              unpacked_data_required: wolfInfo.unpackedDataRequired,
              detected_encoding: wolfInfo.detectedEncoding,
              version_hint: wolfInfo.wolfVersionHint,
              auto_unpacked: wolfAutoUnpacked,
              unpack_tool: wolfUnpackTool,
              archived_backups: wolfArchivedBackups,
              unpack_error: wolfUnpackError,
              unpack_tool_status: detectWolfUnpackTool(TOOLS_DIR),
            },
          }
        : {}),
      ...(needsLocaleInfo
        ? {
            locale_info: {
              primary_exe: primaryExe ? path.basename(primaryExe) : '',
              primary_exe_arch: primaryExe ? detectPeArchitecture(primaryExe) : 'unknown',
              le_status: leStatus,
              mojibake_filenames: mojibakeFiles,
              has_launcher_bat: hasLauncherBat,
            },
          }
        : {}),
      game_changed: gameChanged,
      total: summary.entries.length,
      ui_count: uiCnt,
      dialogue_count: dlgCnt,
      r18_count: r18Cnt,
      total_chars: totalChars,
      has_cache_db: summary.hasCache,
      cached_count: summary.translatedCount,
      untranslated_count: summary.untranslatedCount,
      failed_in_db: summary.failedCount,
      polluted_cleaned: summary.pollutedCleaned,
      has_backup: hasBak,
      game_profile: isolatedProfile,
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/estimate', (req: Request, res: Response) => {
  try {
    const body = sanitizePublicConfigPatch(req.body);
    const gameDir = validateTranslatableGameDir(body.game_dir);
    switchActiveGameIfNeeded(gameDir);
    saveConfig(CONFIG_PATH, body);
    const entries = extractAnyEntries(gameDir, Boolean(body.scan_plugins_js));
    const tCfg = buildTranslatorConfig(body);
    const cache = new TranslationCache(getCachePath(gameDir));
    try {
      const est = estimateCostAndTime(entries, cache, tCfg);
      res.json(est);
    } finally {
      cache.close();
    }
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/preview_r18', async (req: Request, res: Response) => {
  try {
    const body = sanitizePublicConfigPatch(req.body);
    const gameDir = validateTranslatableGameDir(body.game_dir);
    switchActiveGameIfNeeded(gameDir);
    saveConfig(CONFIG_PATH, body);
    const entries = extractAnyEntries(gameDir, Boolean(body.scan_plugins_js));
    const tCfg = buildTranslatorConfig(body);
    if (tCfg.apiKeys.length === 0 && (!tCfg.fallbackApiKeys || tCfg.fallbackApiKeys.length === 0)) {
      res.status(400).json({ error: '請先輸入有效的 Gemini API Key 或 DeepSeek 備援 API Key' });
      return;
    }
    const samples = await previewR18Samples(entries, tCfg, 3);
    res.json({ samples, style_id: tCfg.styleId, style_name: tCfg.styleName });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/translate/start', (req: Request, res: Response) => {
  try {
    if (STATE.running) {
      res.status(409).json({ error: '翻譯正在執行中' });
      return;
    }
    const body = sanitizePublicConfigPatch(req.body);
    const gameDir = validateTranslatableGameDir(body.game_dir);
    switchActiveGameIfNeeded(gameDir);
    saveConfig(CONFIG_PATH, body);
    const tCfg = buildTranslatorConfig(body);
    if (tCfg.apiKeys.length === 0 && (!tCfg.fallbackApiKeys || tCfg.fallbackApiKeys.length === 0)) {
      res.status(400).json({ error: '請先輸入有效的 Gemini API Key 或 DeepSeek 備援 API Key' });
      return;
    }
    runTranslationTask(body);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/translate/retry_failed', (req: Request, res: Response) => {
  try {
    if (STATE.running) {
      res.status(409).json({ error: '翻譯正在執行中' });
      return;
    }
    const body = sanitizePublicConfigPatch(req.body);
    const gameDir = validateTranslatableGameDir(body.game_dir);
    switchActiveGameIfNeeded(gameDir);
    const lang = String(body.target_lang || '繁體中文').trim();
    const scanJs = Boolean(body.scan_plugins_js);

    const tCfg = buildTranslatorConfig(body);
    if (tCfg.apiKeys.length === 0 && (!tCfg.fallbackApiKeys || tCfg.fallbackApiKeys.length === 0)) {
      res.status(400).json({ error: '請先輸入有效的 Gemini API Key 或 DeepSeek 備援 API Key' });
      return;
    }

    // Gather ALL untranslated & failed sentences strictly for THIS game
    const { entries, cache } = summarizeGameProgress(gameDir, lang, scanJs);
    const missingEntries = entries.filter((e) => cache.get(e.text, lang) === null);
    cache.close();
    if (missingEntries.length === 0) {
      res.status(400).json({ error: '此遊戲目前沒有未翻譯或失敗的句子' });
      return;
    }

    saveConfig(CONFIG_PATH, body);
    runTranslationTask(body, missingEntries);
    res.json({ ok: true, retrying: missingEntries.length });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/translate/stop', (_req: Request, res: Response) => {
  if (STATE.stopSignal) {
    STATE.stopSignal.stopped = true;
    appendLog('正在安全暫停（已完成批次已存入快取）...');
  }
  res.json({ ok: true });
});

app.post('/api/translate/polish_existing', (req: Request, res: Response) => {
  try {
    if (STATE.running) {
      res.status(409).json({ error: '翻譯正在執行中' });
      return;
    }
    const body = sanitizePublicConfigPatch(req.body);
    const gameDir = validateTranslatableGameDir(body.game_dir);
    switchActiveGameIfNeeded(gameDir);
    saveConfig(CONFIG_PATH, body);
    const tCfg = buildTranslatorConfig(body);
    if (tCfg.apiKeys.length === 0 && (!tCfg.fallbackApiKeys || tCfg.fallbackApiKeys.length === 0)) {
      res.status(400).json({ error: '請先輸入有效的 Gemini API Key 或 DeepSeek 備援 API Key' });
      return;
    }
    const entries = extractAnyEntries(gameDir, Boolean(body.scan_plugins_js));
    STATE.running = true;
    STATE.done = 0;
    STATE.total = entries.length;
    const stopSignal: StopSignal = { stopped: false };
    STATE.stopSignal = stopSignal;
    appendLog(`開始批量潤色已翻譯劇情文本 (風格=${tCfg.styleName || '預設風格'} | 模型=${tCfg.polishModel || tCfg.model})...`);

    void (async () => {
      const cache = new TranslationCache(getCachePath(gameDir));
      try {
        const cnt = await polishExistingEntries(
          entries,
          tCfg,
          cache,
          (done, total, src, dst) => {
            STATE.done = done;
            STATE.total = Math.max(1, total);
            appendLog(src ? `[潤色 ${done}/${total}] ${dst.replace(/\n/g, ' ').slice(0, 65)}` : dst);
          },
          stopSignal,
        );
        appendLog(`批量潤色完成！共更新 ${cnt} 句。`);
      } catch (err) {
        appendLog(`批量潤色錯誤：${String(err)}`);
      } finally {
        cache.close();
        STATE.running = false;
      }
    })();

    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/translate/retranslate_all', (req: Request, res: Response) => {
  try {
    if (STATE.running) {
      res.status(409).json({ error: '翻譯正在執行中' });
      return;
    }
    const body = sanitizePublicConfigPatch(req.body);
    const gameDir = validateTranslatableGameDir(body.game_dir);
    switchActiveGameIfNeeded(gameDir);
    saveConfig(CONFIG_PATH, body);
    const tCfg = buildTranslatorConfig(body);
    if (tCfg.apiKeys.length === 0 && (!tCfg.fallbackApiKeys || tCfg.fallbackApiKeys.length === 0)) {
      res.status(400).json({ error: '請先輸入有效的 Gemini API Key 或 DeepSeek 備援 API Key' });
      return;
    }
    const cachePath = getCachePath(gameDir);
    if (fs.existsSync(cachePath)) {
      const cache = new TranslationCache(cachePath);
      try {
        const cleared = cache.clearLanguage(tCfg.targetLang);
        appendLog(`已清空本遊戲 ${cleared} 筆舊快取，準備全部重新翻譯...`);
      } finally {
        cache.close();
      }
    }
    runTranslationTask(body);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/patch', async (req: Request, res: Response) => {
  try {
    if (STATE.running) {
      res.status(409).json({ error: '翻譯或潤色正在執行中，請等待完成或先點擊「暫停」後再寫回遊戲' });
      return;
    }
    const body = sanitizePublicConfigPatch(req.body);
    const gameDir = validateTranslatableGameDir(body.game_dir);
    switchActiveGameIfNeeded(gameDir);
    saveConfig(CONFIG_PATH, body);
    const lang = String(body.target_lang || '繁體中文').trim();
    const wrapW = Math.max(0, Number(body.wrap_width ?? 24));
    const autoFont = body.auto_replace_font !== false;
    const customFont = String(body.custom_font_path || '').trim();
    const scanJs = Boolean(body.scan_plugins_js);

    const cache = new TranslationCache(getCachePath(gameDir));
    let pollutedBlocked = 0;
    let mapping: Record<string, string> = {};
    try {
      pollutedBlocked = cache.sanitizePolluted(lang);
      mapping = cache.getAllMap(lang);
    } finally {
      cache.close();
    }
    if (Object.keys(mapping).length === 0) {
      res.status(400).json({ error: '本遊戲快取中尚無有效翻譯資料' });
      return;
    }

    if (isWolfTargetDir(gameDir)) {
      const leStatus = detectLocaleEmulator(TOOLS_DIR);
      const wolfStats = patchWolfGame(gameDir, mapping, {
        createBackup: true,
        targetLang: lang,
        managedLeProcPath: leStatus.le_proc_path || undefined,
      });
      const summary = summarizeGameProgress(gameDir, lang, scanJs);
      LIBRARY.registerGame(gameDir, {
        cachedCount: summary.translatedCount,
        hasBackup: true,
      });
      appendLog(
        `WOLF RPG 寫回完成：修改 ${wolfStats.files_modified} 個檔案，替換 ${wolfStats.strings_replaced} 處字串（編碼：${wolfStats.encoding_used.toUpperCase()}）` +
          (wolfStats.locale_launcher ? `；已生成免轉區啟動檔 ${wolfStats.locale_launcher}` : '') +
          (pollutedBlocked > 0 ? `（已攔截 ${pollutedBlocked} 句汙染內容）` : '') +
          (summary.untranslatedCount > 0 ? `；尚有 ${summary.untranslatedCount} 句未譯` : ''),
      );
      res.json({
        stats: wolfStats,
        is_wolf: true,
        font: {},
        qol: {},
        menu_hook: {},
        polluted_blocked: pollutedBlocked,
        untranslated_remaining: summary.untranslatedCount,
      });
      return;
    }

    if (isAdvTargetDir(gameDir)) {
      const leStatus = detectLocaleEmulator(TOOLS_DIR);
      const advStats = patchAdvGame(gameDir, mapping, {
        createBackup: true,
        applyLocaleFix: true,
        managedLeProcPath: leStatus.le_proc_path || undefined,
      });
      const summary = summarizeGameProgress(gameDir, lang, scanJs);
      LIBRARY.registerGame(gameDir, {
        cachedCount: summary.translatedCount,
        hasBackup: true,
      });
      appendLog(
        `ADV 寫回完成 [${advStats.engine}]：修改 ${advStats.files_modified} 個劇本檔，替換 ${advStats.strings_replaced} 處字串` +
          (advStats.patch_xp3 ? `（已生成 ${advStats.patch_xp3}，UTF-16LE BOM 編碼）` : '') +
          (advStats.locale_fixed ? '；已自動套用商業作免轉區／繁體字型修正' : '') +
          (pollutedBlocked > 0 ? `（已攔截 ${pollutedBlocked} 句汙染內容）` : '') +
          (summary.untranslatedCount > 0 ? `；尚有 ${summary.untranslatedCount} 句未譯` : ''),
      );
      res.json({
        stats: advStats,
        is_adv: true,
        font: {},
        qol: {},
        menu_hook: {},
        polluted_blocked: pollutedBlocked,
        untranslated_remaining: summary.untranslatedCount,
      });
      return;
    }

    const stats = patchGame(gameDir, mapping, {
      createBackup: true,
      wrapWidth: wrapW,
      scanPluginsJs: scanJs,
    });

    let fontInfo: Record<string, unknown> = {};
    let fontWarning = '';
    if (autoFont) {
      try {
        const fontPath = await ensureNotoSansTc(ASSETS_DIR, customFont);
        fontInfo = applyTcFont(gameDir, fontPath);
        appendLog(`已替換繁體字型：${JSON.stringify(fontInfo.replaced_files)}`);
      } catch (fontErr) {
        fontWarning = `字型替換略過：${fontErr instanceof Error ? fontErr.message : String(fontErr)}`;
        appendLog(fontWarning);
      }
    }

    let qolInfo: Record<string, unknown> = {};
    let qolWarning = '';
    if (body.install_qol_plugin !== false) {
      try {
        qolInfo = installQolPlugin(gameDir);
        appendLog(
          `已加入外掛：回想地圖=${String(qolInfo.recollection_map_id)}，` +
            `安全回想開關=${String(qolInfo.safe_switch_count)} 個（已排除 ${String(qolInfo.excluded_danger_switches)} 個自動/並列事件開關）`,
        );
      } catch (qolErr) {
        qolWarning = `外掛安裝略過（劇本譯文已成功寫回）：${qolErr instanceof Error ? qolErr.message : String(qolErr)}`;
        appendLog(qolWarning);
      }
    }

    let menuHookInfo: Record<string, unknown> = {};
    let menuHookWarning = '';
    if (scanJs) {
      try {
        const priorityMenuStrings = extractPluginMenuStrings(gameDir);
        menuHookInfo = installMenuHookPlugin(gameDir, mapping, priorityMenuStrings);
        appendLog(
          `已加入選單插件 (${MENU_HOOK_PLUGIN_FILE})：執行期攔截 ${String(menuHookInfo.entry_count)} 筆硬編碼選單譯文（未改動原插件程式碼）`,
        );
      } catch (menuErr) {
        menuHookWarning = `選單翻譯插件略過（劇本譯文已成功寫回）：${menuErr instanceof Error ? menuErr.message : String(menuErr)}`;
        appendLog(menuHookWarning);
      }
    }

    const summary = summarizeGameProgress(gameDir, lang, scanJs);
    LIBRARY.registerGame(gameDir, {
      cachedCount: summary.translatedCount,
      hasBackup: true,
    });
    appendLog(
      `寫回完成：修改 ${stats.files_modified} 個檔案，替換 ${stats.strings_replaced} 處字串` +
        (pollutedBlocked > 0 ? `（已攔截 ${pollutedBlocked} 句汙染內容）` : '') +
        (summary.untranslatedCount > 0 ? `；尚有 ${summary.untranslatedCount} 句未譯` : ''),
    );
    res.json({
      stats,
      font: fontInfo,
      qol: qolInfo,
      menu_hook: menuHookInfo,
      ...(fontWarning ? { font_warning: fontWarning } : {}),
      ...(qolWarning ? { qol_warning: qolWarning } : {}),
      ...(menuHookWarning ? { menu_hook_warning: menuHookWarning } : {}),
      polluted_blocked: pollutedBlocked,
      untranslated_remaining: summary.untranslatedCount,
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/restore', (req: Request, res: Response) => {
  try {
    if (STATE.running) {
      res.status(409).json({ error: '翻譯或潤色正在執行中，請先暫停後再還原遊戲備份' });
      return;
    }
    const body = (req.body || {}) as Partial<AppConfig>;
    const gameDir = validateTranslatableGameDir(body.game_dir);
    switchActiveGameIfNeeded(gameDir);

    if (isWolfTargetDir(gameDir) || hasWolfBackup(gameDir)) {
      const wolfRes = restoreWolfGame(gameDir);
      if (wolfRes.ok) {
        LIBRARY.registerGame(gameDir, { hasBackup: false });
      }
      appendLog(
        `WOLF RPG 還原備份完成 (成功=${wolfRes.ok}, 還原檔案=${wolfRes.files_restored} 個, 移除輔助檔=${wolfRes.removed_files} 個)`,
      );
      res.json({
        ok: wolfRes.ok,
        is_wolf: true,
        files_restored: wolfRes.files_restored,
        removed_files: wolfRes.removed_files,
        fonts_restored: 0,
        qol_restored: false,
        menu_hook_restored: false,
      });
      return;
    }

    if (isAdvTargetDir(gameDir) || hasAdvBackup(gameDir)) {
      const advRes = restoreAdvGame(gameDir);
      if (advRes.ok) {
        LIBRARY.registerGame(gameDir, { hasBackup: false });
      }
      appendLog(
        `ADV 還原備份完成 (成功=${advRes.ok}, 還原劇本=${advRes.files_restored} 個, 移除補丁與轉區檔=${advRes.removed_archives} 個)`,
      );
      res.json({
        ok: advRes.ok,
        is_adv: true,
        files_restored: advRes.files_restored,
        removed_archives: advRes.removed_archives,
        fonts_restored: 0,
        qol_restored: false,
        menu_hook_restored: false,
      });
      return;
    }

    const ok = restoreDataDir(gameDir);
    const fontCnt = restoreTcFont(gameDir);
    const qolRestored = restoreQolPlugin(gameDir);
    const menuHookRestored = restoreMenuHookPlugin(gameDir);
    if (ok) {
      LIBRARY.registerGame(gameDir, { hasBackup: false });
    }
    appendLog(
      `還原備份完成 (JSON=${ok}, 字型還原=${fontCnt} 個, 外掛還原=${qolRestored || menuHookRestored})`,
    );
    res.json({
      ok,
      fonts_restored: fontCnt,
      qol_restored: qolRestored,
      menu_hook_restored: menuHookRestored,
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ---- Commercial Japanese Locale Emulator (免轉區啟動) APIs (Localhost Owner Only) ----
app.get('/api/locale/status', (_req: Request, res: Response) => {
  res.json(detectLocaleEmulator(TOOLS_DIR));
});

app.post('/api/locale/setup', async (req: Request, res: Response) => {
  if (!isLocalAdmin(req)) {
    res.status(403).json({ error: '僅限本機主機安裝轉區元件，遠端裝置無法執行' });
    return;
  }
  try {
    const result = await installLocaleEmulator(TOOLS_DIR);
    appendLog(`已就緒 Locale Emulator 轉區元件 (${result.version})：${result.le_proc_path}`);
    res.json({ ...result, status: detectLocaleEmulator(TOOLS_DIR) });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/locale/launch', async (req: Request, res: Response) => {
  if (!isLocalAdmin(req)) {
    res.status(403).json({ error: '僅限本機主機啟動桌面遊戲，遠端裝置無法執行' });
    return;
  }
  try {
    const rawDir = resolveGameDir(String(req.body?.game_dir || ''));
    if (!rawDir || !fs.existsSync(rawDir) || !fs.statSync(rawDir).isDirectory()) {
      res.status(404).json({ error: `找不到遊戲目錄：${rawDir || '(空白)'}` });
      return;
    }
    const launched = await launchGameWithLocaleEmulator(rawDir, TOOLS_DIR, { autoInstall: true });
    appendLog(
      launched.mode === 'direct_x64'
        ? `已啟動 64 位元原生 Unicode 遊戲：${launched.exe_name}（無需 32 位元 LE 注入）`
        : `已透過日本區碼 (ja-JP / CP932) 啟動遊戲：${launched.exe_name}`,
    );
    res.json(launched);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ---- WOLF RPG Automatic Data.wolf Unpacker APIs (Localhost Owner Only) ----
app.get('/api/wolf/unpack_status', (_req: Request, res: Response) => {
  res.json(detectWolfUnpackTool(TOOLS_DIR));
});

app.post('/api/wolf/unpack', async (req: Request, res: Response) => {
  if (!isLocalAdmin(req)) {
    res.status(403).json({ error: '僅限本機電腦執行 WOLF RPG 封包解包，遠端裝置無法執行' });
    return;
  }
  if (STATE.running) {
    res.status(409).json({ error: '翻譯或潤色正在執行中，請先暫停後再解包封包' });
    return;
  }
  try {
    const body = (req.body || {}) as {
      game_dir?: string;
      backup_archives?: boolean;
      archive_backup_only?: boolean;
    };
    const rawDir = resolveGameDir(String(body.game_dir || ''));
    if (!rawDir || !fs.existsSync(rawDir) || !fs.statSync(rawDir).isDirectory()) {
      res.status(404).json({ error: `找不到遊戲目錄：${rawDir || '(空白)'}` });
      return;
    }
    const result = await unpackWolfGameArchives(rawDir, TOOLS_DIR, {
      backupArchives: body.backup_archives !== false,
      archiveBackupOnly: Boolean(body.archive_backup_only),
      onLog: appendLog,
    });
    res.json({
      ...result,
      tool_status: detectWolfUnpackTool(TOOLS_DIR),
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/launch_game', (req: Request, res: Response) => {
  const body = (req.body || {}) as { game_dir?: string };
  const rawDir = resolveGameDir(String(body.game_dir || ''));
  if (!rawDir || !fs.existsSync(rawDir)) {
    res.status(404).json({ error: `找不到遊戲目錄：${rawDir || '(空白)'}` });
    return;
  }
  const detectedEngine = detectEngine(rawDir);
  if (isWolfEngine(detectedEngine) || (isAdvEngine(detectedEngine) && detectedEngine !== 'TyranoScript')) {
    res.status(400).json({
      error: `此作品為 ${detectedEngine} 桌面本機遊戲，無法在網頁瀏覽器直接執行；請於電腦端點擊「免轉區啟動」或遊戲資料夾內的 FapTool_免轉區啟動.bat 遊玩。`,
    });
    return;
  }
  const unityWebGl = detectRpgmEngine(rawDir) === 'Unknown' ? inspectUnityWebGlGame(rawDir) : null;
  try {
    findWebRoot(rawDir);
  } catch {
    res.status(400).json({
      error: '此資料夾找不到 RPG Maker、TyranoScript 或 Unity WebGL 的 index.html，請確認已選擇遊戲主目錄',
    });
    return;
  }
  const entry = LIBRARY.registerGame(unityWebGl ? unityWebGl.rootDir : rawDir);
  STATE.lanEnabled = true;
  res.json({
    ok: true,
    web_play_url: `/play/${entry.id}/`,
  });
});

app.post('/api/editor/save', (req: Request, res: Response) => {
  try {
    const cfg = loadConfig(CONFIG_PATH);
    const gameDir = resolveGameDir(String(req.body?.game_dir || cfg.game_dir || ''));
    const src = String(req.body?.src || '');
    const dst = String(req.body?.dst || '');
    const lang = String(req.body?.target_lang || cfg.target_lang || '繁體中文');
    if (!gameDir || !src) {
      res.status(400).json({ error: '缺少遊戲目錄或原文內容' });
      return;
    }
    if (!dst.trim()) {
      res.status(400).json({ error: '譯文不可為空白，請輸入有效譯文內容' });
      return;
    }
    const cache = new TranslationCache(getCachePath(gameDir));
    try {
      cache.set(src, lang, dst, 'manual_edit');
    } finally {
      cache.close();
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/editor/ai_polish', async (req: Request, res: Response) => {
  try {
    const cfg = loadConfig(CONFIG_PATH);
    const src = String(req.body?.src || '');
    const dst = String(req.body?.dst || '');
    if (!src.trim()) {
      res.status(400).json({ error: '請先從清單選取要潤色的原文句子' });
      return;
    }
    const activeStyleId =
      typeof req.body?.active_style_id === 'string' && req.body.active_style_id.trim()
        ? req.body.active_style_id.trim()
        : cfg.active_style_id;
    const targetLang =
      typeof req.body?.target_lang === 'string' && req.body.target_lang.trim()
        ? req.body.target_lang.trim()
        : cfg.target_lang;
    const tCfg = buildTranslatorConfig({ ...cfg, active_style_id: activeStyleId, target_lang: targetLang });
    if (tCfg.apiKeys.length === 0 && (!tCfg.fallbackApiKeys || tCfg.fallbackApiKeys.length === 0)) {
      res.status(400).json({ error: '請先輸入有效的 Gemini API Key 或 DeepSeek 備援 API Key' });
      return;
    }
    const polished = await polishSingleWithAi(src, dst, tCfg);
    const gameDir = resolveGameDir(String(req.body?.game_dir || cfg.game_dir || ''));
    if (gameDir) {
      const cache = new TranslationCache(getCachePath(gameDir));
      try {
        cache.set(src, tCfg.targetLang, polished, 'ai_polish');
      } finally {
        cache.close();
      }
    }
    res.json({ polished, style_id: tCfg.styleId, style_name: tCfg.styleName });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/glossary/auto_generate', async (req: Request, res: Response) => {
  try {
    const body = sanitizePublicConfigPatch(req.body);
    const gameDir = validateTranslatableGameDir(body.game_dir);
    switchActiveGameIfNeeded(gameDir);
    saveConfig(CONFIG_PATH, body);
    const tCfg = buildTranslatorConfig(body);
    if (tCfg.apiKeys.length === 0 && (!tCfg.fallbackApiKeys || tCfg.fallbackApiKeys.length === 0)) {
      res.status(400).json({ error: '請先輸入有效的 Gemini API Key 或 DeepSeek 備援 API Key' });
      return;
    }
    const terms = isWolfTargetDir(gameDir)
      ? extractWolfTerms(gameDir, 300)
      : isAdvTargetDir(gameDir)
        ? extractAdvTerms(gameDir, 300)
        : extractDatabaseTerms(gameDir, 300);
    if (terms.length === 0) {
      res.json({ glossary: '' });
      return;
    }
    const glossaryText = await generateGlossaryWithAi(terms, tCfg);
    fs.writeFileSync(path.join(gameDir, 'glossary.txt'), glossaryText, 'utf8');
    saveGameProfile(gameDir, { ...body, glossary_raw: glossaryText });
    appendLog('AI 術語表生成完成！');
    res.json({ glossary: glossaryText });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/library/add', (req: Request, res: Response) => {
  try {
    const rawDir = resolveGameDir(String(req.body?.game_dir || ''));
    if (!rawDir || !fs.existsSync(rawDir) || !fs.statSync(rawDir).isDirectory()) {
      res.status(400).json({ error: '無效的遊戲目錄' });
      return;
    }
    let hasSupportedStructure = false;
    let isUnityWebGl = false;
    let gameDir = rawDir;
    try {
      findDataDir(rawDir);
      hasSupportedStructure = true;
    } catch {
      const wolfInfo = inspectWolfGame(rawDir);
      if (wolfInfo) {
        hasSupportedStructure = true;
        gameDir = wolfInfo.rootDir;
      } else {
        const advInfo = inspectAdvGame(rawDir);
        if (advInfo) {
          hasSupportedStructure = true;
          gameDir = advInfo.rootDir;
        } else {
          const unityWebGl = inspectUnityWebGlGame(rawDir);
          if (unityWebGl) {
            hasSupportedStructure = true;
            isUnityWebGl = true;
            gameDir = unityWebGl.rootDir;
          } else {
            try {
              findWebRoot(rawDir);
              hasSupportedStructure = true;
            } catch {
              hasSupportedStructure = false;
            }
          }
        }
      }
    }
    if (!hasSupportedStructure) {
      res.status(400).json({
        error: '此資料夾找不到 RPG Maker、WOLF RPG、ADV（KiriKiri / TyranoScript / Ren\'Py / Artemis）或 Unity WebGL 遊戲結構，請選擇遊戲根目錄',
      });
      return;
    }
    let cachedCnt = 0;
    if (!isUnityWebGl) {
      const cachePath = getCachePath(gameDir);
      if (fs.existsSync(cachePath)) {
        const cfg = loadConfig(CONFIG_PATH);
        const lang = String(cfg.target_lang || '繁體中文').trim();
        const cache = new TranslationCache(cachePath);
        cachedCnt = cache.countValid(lang);
      }
    }
    const entry = LIBRARY.registerGame(gameDir, {
      cachedCount: cachedCnt,
      hasBackup: isUnityWebGl ? false : hasAnyBackup(gameDir),
    });
    res.json({ game: entry, games: LIBRARY.listGames() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/library/fetch_cover', async (req: Request, res: Response) => {
  try {
    const gid = String(req.body?.id || '').trim();
    if (!gid) {
      res.status(400).json({ error: '缺少遊戲 ID' });
      return;
    }
    const result = await LIBRARY.ensureDlsiteCover(gid, true);
    if (!result) {
      res.status(404).json({
        error: '無法從 DLsite 取得封面，請確認路徑含有效 RJ 編號或改用本地圖片上傳',
      });
      return;
    }
    res.json({ ok: true, games: LIBRARY.listGames() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/library/upload_cover', (req: Request, res: Response) => {
  try {
    const gid = String(req.body?.id || '').trim();
    if (!gid || !LIBRARY.getGame(gid)) {
      res.status(404).json({ error: '找不到該遊戲' });
      return;
    }
    const dataB64 = String(req.body?.data_base64 || '').trim();
    const filename = String(req.body?.filename || 'cover.jpg').trim();
    if (!dataB64) {
      res.status(400).json({ error: '未提供圖片資料' });
      return;
    }
    let ext = path.extname(filename).toLowerCase() || '.jpg';
    let b64Part = dataB64;
    if (dataB64.startsWith('data:') && dataB64.includes(',')) {
      const [header, rest] = dataB64.split(',', 2);
      b64Part = rest;
      if (header.includes('png')) ext = '.png';
      else if (header.includes('webp')) ext = '.webp';
      else if (header.includes('gif')) ext = '.gif';
      else ext = '.jpg';
    }
    if (!['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext)) {
      ext = '.jpg';
    }
    const rawBytes = Buffer.from(b64Part, 'base64');
    if (rawBytes.length === 0) {
      res.status(400).json({ error: '圖片資料解碼失敗或為空檔' });
      return;
    }
    if (rawBytes.length > 10 * 1024 * 1024) {
      res.status(400).json({ error: '封面圖片不可超過 10 MB' });
      return;
    }
    LIBRARY.saveCoverBytes(gid, rawBytes, ext, 'local');
    res.json({ ok: true, games: LIBRARY.listGames() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/library/remove', (req: Request, res: Response) => {
  const gid = String(req.body?.id || '').trim();
  const ok = LIBRARY.removeGame(gid);
  res.json({ ok, games: LIBRARY.listGames() });
});

app.post('/api/lan/start', (req: Request, res: Response) => {
  STATE.lanEnabled = true;
  const status = getLanStatus(req);
  appendLog(`書庫網頁入口已啟動：${status.url}`);
  res.json(status);
});

app.post('/api/lan/stop', (req: Request, res: Response) => {
  STATE.lanEnabled = false;
  appendLog('書庫網頁入口已停止');
  res.json(getLanStatus(req));
});

app.post('/api/browse_dir', (_req: Request, res: Response) => {
  res.json({
    path: './demo_game',
  });
});

// Remote HTTPS Game Portal & Headless HTML5 Play Shell (supports both phones & remote PCs; host PC stays headless!)
app.get(['/lan', '/lan/'], requireMobileAuth('redirect'), requireLanEnabled('html'), (req: Request, res: Response) => {
  const cfg = loadConfig(CONFIG_PATH);
  const status = getLanStatus(req);
  const tunnelOrigin = TUNNEL.getActiveUrl();
  const effectiveRemoteHttps = tunnelOrigin
    ? `${tunnelOrigin}/lan/`
    : cfg.remote_https_url
      ? `${cfg.remote_https_url.replace(/\/+$/, '')}/lan/`
      : '';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(
    renderPortalHtml(LIBRARY, status.url || `http://${status.lan_ip}:${ACTIVE_PORT}/lan/`, {
      pinProtected: isAccessGateActive(cfg),
      remoteHttpsUrl: effectiveRemoteHttps,
      remoteOnly: !isLocalAdmin(req),
    }),
  );
});

app.get(['/play/:gid', '/play/:gid/'], requireMobileAuth('redirect'), requireLanEnabled('html'), (req: Request, res: Response) => {
  const gid = String(req.params.gid || '').trim();
  const game = gid ? LIBRARY.getGame(gid) : null;
  if (!game) {
    res.status(404).send('Game not found in library');
    return;
  }
  const renderNoticePage = (statusCode: number, title: string, detail: string) => {
    const esc = (s: string) =>
      String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    res.status(statusCode).setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>${esc(title)} · FapTool</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:#0b0d12;color:#f3f4f6;font-family:"Plus Jakarta Sans","Noto Sans TC",system-ui,sans-serif}.card{max-width:460px;width:100%;background:#131720;border:1px solid #232938;border-radius:14px;padding:24px;text-align:center}h1{margin:0 0 10px;font-size:18px}p{margin:0 0 20px;color:#9ca3af;font-size:14px;line-height:1.65}a{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:0 18px;border-radius:10px;background:#e11d48;color:#fff;text-decoration:none;font-weight:600;font-size:14px}</style></head><body><div class="card"><h1>${esc(title)}</h1><p>${esc(detail)}</p><a href="/lan/">← 返回遠端遊戲書庫</a></div></body></html>`);
  };
  if (!fs.existsSync(game.game_dir)) {
    renderNoticePage(404, '找不到遊戲目錄', `「${game.title}」的本機遊戲資料夾已移動或刪除，請先回到電腦端工作台重新加入正確路徑。`);
    return;
  }
  if (isWolfEngine(game.engine) || (isAdvEngine(game.engine) && game.engine !== 'TyranoScript')) {
    renderNoticePage(400, `此作品為桌面本機 ${game.engine} 遊戲`, `「${game.title}」為 ${game.engine} 桌面本機遊戲，無法於網頁瀏覽器直接串流執行；請於電腦端點擊「免轉區啟動」或遊戲資料夾內的 FapTool_免轉區啟動.bat 遊玩。`);
    return;
  }
  let initialSaveCount = 0;
  if (!isUnityWebGlEngine(game.engine) && !isAdvEngine(game.engine) && !isWolfEngine(game.engine)) {
    try {
      initialSaveCount = listSaveSlots(game.game_dir).slots.length;
    } catch {
      initialSaveCount = 0;
    }
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(
    renderPlayShellHtml(gid, game.title, {
      engine: game.engine,
      initialSaveCount,
    }),
  );
});

const STATIC_GAME_MEDIA_RE = /\.(png|jpg|jpeg|webp|gif|ogg|m4a|mp3|wav|woff|woff2|ttf|otf|rpgmvp|rpgmvo|ogg_|png_)$/i;

app.use('/game/:gid', requireMobileAuth('json'), requireLanEnabled('json'), (req: Request, res: Response) => {
  const gid = String(req.params.gid || '').trim();
  const basePath = `/game/${gid}`;
  if (req.originalUrl === basePath) {
    res.redirect(`${basePath}/`);
    return;
  }
  const game = LIBRARY.getGame(gid);
  if (!game) {
    res.status(404).send('Game not found in library');
    return;
  }
  let decodedPath = req.path || '/';
  try {
    decodedPath = decodeURIComponent(decodedPath);
  } catch {
    // Keep raw path if filename contains literal '%'
  }
  const relRaw = decodedPath.replace(/^\/+/, '') || 'index.html';

  if (relRaw === '__r18_save_sync.js') {
    const cfg = loadConfig(CONFIG_PATH);
    const eng = detectRpgmEngine(game.game_dir) === 'MV' ? 'MV' : 'MZ';
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(renderSaveSyncBridgeJs(gid, eng, cfg.instance_id));
    return;
  }

  if (relRaw === '__r18_qol_auto.js' || relRaw === 'js/plugins/R18Translator_QoL.js') {
    const { code } = renderQolPluginJs(game.game_dir);
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(code);
    return;
  }

  let webRoot: string;
  try {
    webRoot = findWebRoot(game.game_dir);
  } catch {
    res.status(404).send('Game web root not found');
    return;
  }

  const normalizedRoot = path.resolve(webRoot);
  const target = path.resolve(normalizedRoot, relRaw);
  if (target !== normalizedRoot && !target.startsWith(normalizedRoot + path.sep)) {
    res.status(403).send('Forbidden');
    return;
  }
  const relResolved = path.relative(normalizedRoot, target);
  if (isSensitiveGameInternalPath(relRaw) || isSensitiveGameInternalPath(relResolved)) {
    res.status(403).send('Forbidden');
    return;
  }
  if (relRaw.toLowerCase() === 'js/plugins.js') {
    const jsDir = path.dirname(target);
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(renderServablePluginsJs(jsDir));
    return;
  }

  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    res.status(404).send('File not found');
    return;
  }

  if (/^js\/plugins\/.+\.js$/i.test(relRaw)) {
    try {
      healMutatedPluginFileIfNeeded(target);
    } catch {
      // Non-fatal
    }
  }

  const gameEngine = detectEngine(game.game_dir);
  const isUnityWebGl = isUnityWebGlEngine(gameEngine);
  const isCloudHtml5 = isUnityWebGl || gameEngine === 'TyranoScript';

  if (path.basename(target).toLowerCase() === 'index.html' && path.dirname(target) === normalizedRoot) {
    let htmlText = decodeTextBufferSmart(fs.readFileSync(target));
    if (!isCloudHtml5) {
      // Ensure js/plugins.js is never async/defer (which causes js/main.js to run before $plugins is defined)
      htmlText = htmlText.replace(
        /<script\b([^>]*\bsrc\s*=\s*["'][^"']*js\/plugins\.js[^"']*["'][^>]*)>/gi,
        (_m, attrs: string) =>
          `<script${attrs.replace(/\s+(?:async|defer)(?:=(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi, '')}>`,
      );
      const hasPluginsScript = /<script\b[^>]*\bsrc\s*=\s*["'][^"']*js\/plugins\.js[^"']*["'][^>]*>/i.test(htmlText);
      const isMvHtml = gameEngine === 'MV' || /js\/rpg_managers\.js/i.test(htmlText);
      if (
        isMvHtml &&
        !hasPluginsScript &&
        /<script\b[^>]*\bsrc\s*=\s*["'][^"']*js\/main\.js[^"']*["'][^>]*>/i.test(htmlText)
      ) {
        htmlText = htmlText.replace(
          /<script\b[^>]*\bsrc\s*=\s*["'][^"']*js\/main\.js[^"']*["'][^>]*>/i,
          (m) => `<script type="text/javascript" src="js/plugins.js"></script>\n        ${m}`,
        );
      }

      const syncTag = '<script src="__r18_save_sync.js"></script>';
      const qolTag = '<script src="__r18_qol_auto.js" defer></script>';
      if (!htmlText.includes('__r18_save_sync.js')) {
        htmlText = /<head[^>]*>/i.test(htmlText)
          ? htmlText.replace(/<head([^>]*)>/i, (_m, attrs) => `<head${attrs}>\n${syncTag}`)
          : `${syncTag}\n${htmlText}`;
      }
      if (!htmlText.includes('__r18_qol_auto.js')) {
        htmlText = /<\/head>/i.test(htmlText)
          ? htmlText.replace(/<\/head>/i, () => `${qolTag}\n</head>`)
          : /<\/body>/i.test(htmlText)
            ? htmlText.replace(/<\/body>/i, () => `${qolTag}\n</body>`)
            : `${htmlText}\n${qolTag}`;
      }
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(htmlText);
    return;
  }

  // Proper Content-Encoding & MIME headers for compressed Unity WebGL builds (.wasm.gz, .br, .data.gz, .framework.js.br)
  if (isUnityWebGl) {
    const lowTarget = target.toLowerCase();
    if (lowTarget.endsWith('.br')) {
      res.setHeader('Content-Encoding', 'br');
    } else if (lowTarget.endsWith('.gz')) {
      res.setHeader('Content-Encoding', 'gzip');
    }
    const strippedTarget = lowTarget.replace(/\.(?:gz|br)$/, '');
    if (strippedTarget.endsWith('.wasm')) {
      res.setHeader('Content-Type', 'application/wasm');
    } else if (strippedTarget.endsWith('.js')) {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    } else if (strippedTarget.endsWith('.data') || strippedTarget.endsWith('.unityweb')) {
      res.setHeader('Content-Type', 'application/octet-stream');
    }
  }

  if (STATIC_GAME_MEDIA_RE.test(target) || /\.(?:wasm|data|unityweb)(?:\.(?:gz|br))?$/i.test(target)) {
    res.setHeader('Cache-Control', 'public, max-age=86400');
  } else {
    res.setHeader('Cache-Control', 'no-cache');
  }
  res.sendFile(target);
});

const ALLOW_PORT_FALLBACK =
  (process.env.FAPTOOL_AUTO_PORT || '').trim() === '1' || PATHS.mode === 'windows_installed' || PATHS.mode === 'portable';

function startHttpServer(port: number, retriesLeft: number): void {
  const server = app.listen(port, HOST, () => {
    ACTIVE_PORT = port;
    STATE.lanPort = port;
    console.log(`FapTool Web UI 已啟動（背景無畫面伺服）：http://${HOST}:${port}/`);
    console.log(`FAPTOOL_READY port=${port} mode=${PATHS.mode} data=${PATHS.dataDir}`);
    // Non-intrusive background update check (notification ONLY; never applies automatically)
    setTimeout(() => {
      const st = UPDATER.getPublicStatus();
      if (!st.configured || !st.auto_check) return;
      UPDATER.checkForUpdate({ manual: false })
        .then((res) => {
          if (res.update_available && !res.dismissed) {
            console.log(`FAPTOOL_UPDATE_AVAILABLE version=${res.latest_version} track=${res.track}`);
          }
        })
        .catch(() => {
          // Silent on startup background check; errors are visible inside the Update modal
        });
    }, 6000);
  });

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE' && ALLOW_PORT_FALLBACK && retriesLeft > 0) {
      const nextPort = port + 1;
      console.warn(`埠 ${port} 已被佔用，自動改用埠 ${nextPort}...`);
      startHttpServer(nextPort, retriesLeft - 1);
      return;
    }
    console.error(`無法監聽埠 ${port}：`, err);
    process.exit(1);
  });
}

startHttpServer(INITIAL_PORT, 20);

// Optional Scheme A native local HTTPS server when PC cert & key are provided via env
const certPath = (process.env.HTTPS_CERT_PATH || '').trim();
const keyPath = (process.env.HTTPS_KEY_PATH || '').trim();
if (certPath && keyPath && fs.existsSync(certPath) && fs.existsSync(keyPath)) {
  try {
    const cfg = loadConfig(CONFIG_PATH);
    LOCAL_HTTPS_PORT = Number(process.env.HTTPS_PORT || cfg.lan_https_port || 3443);
    const httpsServer = https.createServer(
      {
        key: fs.readFileSync(keyPath),
        cert: fs.readFileSync(certPath),
      },
      app,
    );
    httpsServer.listen(LOCAL_HTTPS_PORT, HOST, () => {
      LOCAL_HTTPS_ACTIVE = true;
      console.log(`FapTool 區網 HTTPS 已啟動：https://${HOST}:${LOCAL_HTTPS_PORT}/lan/`);
    });
  } catch (err) {
    console.warn(`本地 HTTPS 啟動失敗（仍保留埠 ${ACTIVE_PORT} 運作）：`, err);
  }
}

function handleShutdown(): void {
  try {
    TUNNEL.stop();
  } catch {
    // ignore
  }
  process.exit(0);
}

process.on('SIGINT', handleShutdown);
process.on('SIGTERM', handleShutdown);
process.on('exit', () => {
  try {
    TUNNEL.stop();
  } catch {
    // ignore
  }
});
