/**
 * FapTool Express Web UI & REST API server for RPG Maker MV/MZ translation.
 * Listens on 0.0.0.0:3000 as required by AI Studio runtime.
 */

import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { protectControlCodes } from './src/lib/controlCodes';
import { applyTcFont, ensureNotoSansTc, restoreTcFont } from './src/lib/fontManager';
import { renderPlayShellHtml, renderPortalHtml } from './src/lib/lanPortal';
import {
  extractRjCode,
  findWebRoot,
  GameLibrary,
  getLanIps,
} from './src/lib/library';
import {
  clearSessionCookie,
  createSessionToken,
  generateQrSvg,
  getPinFingerprint,
  hashAccessPin,
  isPinLockActive,
  isRequestAuthenticated,
  normalizeRemoteHttpsUrl,
  renderPinUnlockHtml,
  setSessionCookie,
  verifyAccessPin,
  verifySameOriginMutation,
} from './src/lib/mobileAccess';
import {
  deleteSaveSlot,
  listSaveSlots,
  readSaveBundle,
  readSaveSlot,
  renderSaveSyncBridgeJs,
  writeSaveSlot,
} from './src/lib/saveSync';
import {
  buildRoleModelCatalogs,
  discoverGeminiModels,
  estimateCostAndTime,
  GEMINI_MODEL_CATALOG,
} from './src/lib/pricing';
import { R18_SYSTEM_PROMPT, UI_SYSTEM_PROMPT } from './src/lib/prompts';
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
  generateGlossaryWithAi,
  parseApiKeys,
  parseGlossaryText,
  polishExistingEntries,
  polishSingleWithAi,
  previewR18Samples,
  type StopSignal,
  translateEntries,
  type TranslatorConfig,
} from './src/lib/translator';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';

const CONFIG_PATH = path.join(__dirname, 'config.json');
const ASSETS_DIR = path.join(__dirname, 'assets');
const LIBRARY = new GameLibrary(path.join(__dirname, 'library.json'));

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
  logs: ['FapTool 就緒。已預設範例專案 (./demo_game)，點擊「掃描」即可檢視文本與進度。'],
  failedEntries: [],
  stopSignal: null,
  lanEnabled: true,
  lanPort: PORT,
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
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(__dirname, trimmed);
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
  return {
    apiBase: String(cfg.api_base || 'https://generativelanguage.googleapis.com/v1beta/openai/').trim(),
    apiKeys: parseApiKeys(String(cfg.api_keys_raw || '')),
    model: String(cfg.model || 'gemini-3.8-flash').trim(),
    reasoningEffort: String(cfg.reasoning_effort || 'low').trim(),
    targetLang: String(cfg.target_lang || '繁體中文').trim(),
    batchSize: Math.max(1, Number(cfg.batch_size || 20)),
    concurrency: Math.max(1, Number(cfg.concurrency || 15)),
    maxRetries: 3,
    timeoutSec: 60,
    temperature: 0.35,
    glossary: parseGlossaryText(String(cfg.glossary_raw || '')),
    uiPromptTemplate: UI_SYSTEM_PROMPT,
    r18PromptTemplate: String(cfg.r18_prompt || '').trim() || R18_SYSTEM_PROMPT,
    twoPass: cfg.two_pass !== undefined ? Boolean(cfg.two_pass) : true,
    polishModel: String(cfg.polish_model || 'gemini-4-hydrogen').trim(),
    polishReasoningEffort: String(cfg.polish_reasoning_effort || 'low').trim(),
  };
}

function getLanStatus(req?: Request) {
  const lanIps = getLanIps();
  const lanIp = lanIps[0];
  const hostHeader = req?.get('host');
  const proto = req?.headers['x-forwarded-proto'] || req?.protocol || 'http';
  const portalUrl = hostHeader ? `${proto}://${hostHeader}/lan/` : `http://${lanIp}:${PORT}/lan/`;
  return {
    running: STATE.lanEnabled,
    port: PORT,
    lan_ip: lanIp,
    lan_ips: lanIps,
    url: STATE.lanEnabled ? portalUrl : '',
    portal_path: '/lan/',
  };
}

function summarizeGameProgress(gameDir: string, lang: string, scanJs: boolean) {
  const entries = extractEntries(gameDir, scanJs);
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
  const entries = entriesOverride ?? extractEntries(gameDir, scanJs);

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

  appendLog(
    `開始翻譯：共 ${entries.length} 句 | 模型=${tCfg.model} (思考=${tCfg.reasoningEffort}) | ` +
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
        hasBackup: hasBackupDir(gameDir),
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

// Seed default demo game into library on startup if present
const DEMO_GAME_DIR = path.join(__dirname, 'demo_game');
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

// PWA Manifest, Service Worker & App Icons (always publicly readable for installability)
app.get('/manifest.webmanifest', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'web_ui', 'manifest.webmanifest'));
});

app.get('/sw.js', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Service-Worker-Allowed', '/');
  res.sendFile(path.join(__dirname, 'web_ui', 'sw.js'));
});

app.get('/icons/:name', (req: Request, res: Response) => {
  const iconsBase = path.resolve(__dirname, 'web_ui', 'icons');
  const fileName = path.basename(String(req.params.name || ''));
  const target = path.resolve(iconsBase, fileName);
  if (!target.startsWith(iconsBase + path.sep) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
    res.status(404).send('Icon not found');
    return;
  }
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(target);
});

// PIN Lock Unlock Page & Auth APIs
app.get('/unlock', (req: Request, res: Response) => {
  const nextPath = String(req.query.next || '/lan/');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(renderPinUnlockHtml(nextPath));
});

app.get('/api/auth/status', (req: Request, res: Response) => {
  const cfg = loadConfig(CONFIG_PATH);
  const pinEnabled = isPinLockActive(cfg.access_pin_hash);
  res.json({
    pin_enabled: pinEnabled,
    env_managed: Boolean((process.env.FAPTOOL_ACCESS_PIN || '').trim()),
    authenticated: isRequestAuthenticated(req, cfg.access_pin_hash),
  });
});

app.post('/api/auth/login', (req: Request, res: Response) => {
  if (!verifySameOriginMutation(req)) {
    res.status(403).json({ error: '來源驗證失敗' });
    return;
  }
  const cfg = loadConfig(CONFIG_PATH);
  if (!isPinLockActive(cfg.access_pin_hash)) {
    res.json({ ok: true, authenticated: true });
    return;
  }
  const pin = String(req.body?.pin || '');
  if (!verifyAccessPin(pin, cfg.access_pin_hash)) {
    res.status(401).json({ error: '存取密碼錯誤，請再試一次' });
    return;
  }
  const token = createSessionToken(getPinFingerprint(cfg.access_pin_hash));
  setSessionCookie(res, token);
  res.json({ ok: true, authenticated: true });
});

app.post('/api/auth/logout', (req: Request, res: Response) => {
  if (!verifySameOriginMutation(req)) {
    res.status(403).json({ error: '來源驗證失敗' });
    return;
  }
  clearSessionCookie(res);
  res.json({ ok: true });
});

app.post('/api/auth/pin', (req: Request, res: Response) => {
  if (!verifySameOriginMutation(req)) {
    res.status(403).json({ error: '來源驗證失敗' });
    return;
  }
  const cfg = loadConfig(CONFIG_PATH);
  if ((process.env.FAPTOOL_ACCESS_PIN || '').trim()) {
    res.status(400).json({ error: '目前由環境變數 FAPTOOL_ACCESS_PIN 控管密碼，請修改 .env 設定' });
    return;
  }
  if (isPinLockActive(cfg.access_pin_hash) && !isRequestAuthenticated(req, cfg.access_pin_hash)) {
    res.status(401).json({ error: '請先通過原存取密碼驗證後再修改' });
    return;
  }
  const action = String(req.body?.action || 'set');
  if (action === 'clear') {
    saveConfig(CONFIG_PATH, { access_pin_hash: '' });
    clearSessionCookie(res);
    appendLog('已停用手機書庫存取密碼鎖。');
    res.json({ ok: true, pin_enabled: false });
    return;
  }
  try {
    const pin = String(req.body?.pin || '');
    const hash = hashAccessPin(pin);
    saveConfig(CONFIG_PATH, { access_pin_hash: hash });
    // Automatically authenticate current caller so owner stays signed in seamlessly
    const token = createSessionToken(getPinFingerprint(hash));
    setSessionCookie(res, token);
    appendLog('已啟用手機書庫存取密碼鎖（scrypt 雜湊加密保護）。');
    res.json({ ok: true, pin_enabled: true });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Middleware enforcing PIN Lock on mobile portal, game streaming, covers, and save sync routes
function requireMobileAuth(mode: 'redirect' | 'json') {
  return (req: Request, res: Response, next: NextFunction): void => {
    const cfg = loadConfig(CONFIG_PATH);
    if (!isPinLockActive(cfg.access_pin_hash)) {
      next();
      return;
    }
    if (isRequestAuthenticated(req, cfg.access_pin_hash)) {
      next();
      return;
    }
    if (mode === 'redirect') {
      res.redirect(`/unlock?next=${encodeURIComponent(req.originalUrl || '/lan/')}`);
      return;
    }
    res.status(401).json({ error: '請先解鎖私密書庫密碼' });
  };
}

// Main Web UI
app.get(['/', '/index.html'], (_req: Request, res: Response) => {
  res.sendFile(path.join(__dirname, 'web_ui', 'index.html'));
});

app.get('/api/default_prompt', (_req: Request, res: Response) => {
  res.json({ r18_prompt: R18_SYSTEM_PROMPT });
});

// Config endpoints (never return server-side PIN hash)
app.get('/api/config', (_req: Request, res: Response) => {
  const cfg = loadConfig(CONFIG_PATH);
  const activeResolved = resolveGameDir(cfg.game_dir);
  if (activeResolved && fs.existsSync(activeResolved)) {
    STATE.activeGameDir = activeResolved;
    const profile = loadGameProfile(activeResolved);
    if (profile.glossary_raw !== undefined) cfg.glossary_raw = profile.glossary_raw;
  }
  const { access_pin_hash, ...safeCfg } = cfg;
  res.json({
    ...safeCfg,
    has_access_pin: isPinLockActive(access_pin_hash),
  });
});

app.post('/api/config', (req: Request, res: Response) => {
  const body = { ...((req.body || {}) as Partial<AppConfig>) };
  delete body.access_pin_hash; // Only mutable via /api/auth/pin
  if (body.remote_https_url !== undefined) {
    try {
      body.remote_https_url = normalizeRemoteHttpsUrl(String(body.remote_https_url || ''));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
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
    const targetDir = rawDir ? resolveGameDir(rawDir) : __dirname;

    if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
      res.status(400).json({ error: `找不到目錄：${targetDir}` });
      return;
    }

    const parent = path.dirname(targetDir);
    const hasParent = parent !== targetDir;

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
      const engine = isRpgm ? detectRpgmEngine(fullPath) : '';
      if (q && !ent.name.normalize('NFKC').toLowerCase().includes(q) && !fullPath.toLowerCase().includes(q)) {
        continue;
      }
      subdirs.push({
        name: ent.name,
        path: fullPath,
        is_rpgm: isRpgm,
        engine,
        is_demo: path.resolve(fullPath) === resolvedDemo,
      });
    }

    subdirs.sort((a, b) => Number(b.is_rpgm) - Number(a.is_rpgm) || a.name.localeCompare(b.name));

    const discoveredAll = discoverRpgmGames([targetDir, __dirname], 3, DEMO_GAME_DIR);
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

    res.json({
      current_dir: targetDir,
      parent_dir: hasParent ? parent : '',
      current_is_rpgm: curHasRpgm,
      current_engine: curHasRpgm ? detectRpgmEngine(targetDir) : '',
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
  const lanIps = getLanIps();
  const lanIp = lanIps[0];
  const hostHeader = req.get('host') || '';
  const protoHeader = String(req.headers['x-forwarded-proto'] || req.protocol || 'http')
    .split(',')[0]
    .trim();
  const currentOrigin = hostHeader ? `${protoHeader}://${hostHeader}` : `http://${lanIp}:${PORT}`;
  const isCurrentHttps = protoHeader === 'https';

  const targetGame = targetGameId ? LIBRARY.getGame(targetGameId) : null;
  const targetPath = targetGame ? `/play/${encodeURIComponent(targetGame.id)}/` : '/lan/';

  const lanHttpsPort = Number(cfg.lan_https_port || LOCAL_HTTPS_PORT || 3443);
  const schemeAHttpsUrl = `https://${lanIp}:${lanHttpsPort}${targetPath}`;
  const schemeAHttpUrl = `http://${lanIp}:${PORT}${targetPath}`;
  const configuredRemote = cfg.remote_https_url
    ? `${cfg.remote_https_url.replace(/\/+$/, '')}${targetPath}`
    : '';
  const schemeBUrl = configuredRemote || (isCurrentHttps ? `${currentOrigin}${targetPath}` : '');

  const preferredUrl =
    schemeBUrl ||
    (LOCAL_HTTPS_ACTIVE ? schemeAHttpsUrl : isCurrentHttps ? `${currentOrigin}${targetPath}` : schemeAHttpUrl);
  const [qrPreferredSvg, qrLanSvg, qrRemoteSvg] = await Promise.all([
    generateQrSvg(preferredUrl),
    generateQrSvg(LOCAL_HTTPS_ACTIVE ? schemeAHttpsUrl : schemeAHttpUrl),
    schemeBUrl ? generateQrSvg(schemeBUrl) : Promise.resolve(''),
  ]);

  return {
    running: STATE.lanEnabled,
    headless_pc_mode: true,
    save_sync_enabled: true,
    port: PORT,
    lan_ip: lanIp,
    lan_ips: lanIps,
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
    pin_env_managed: Boolean((process.env.FAPTOOL_ACCESS_PIN || '').trim()),
    qr_svg: qrPreferredSvg,
    qr_lan_svg: qrLanSvg,
    qr_remote_svg: qrRemoteSvg,
    commands: {
      scheme_a_mkcert: `mkcert -key-file lan-key.pem -cert-file lan-cert.pem ${lanIp} localhost 127.0.0.1`,
      scheme_a_run: `HTTPS_CERT_PATH=./lan-cert.pem HTTPS_KEY_PATH=./lan-key.pem HTTPS_PORT=${lanHttpsPort} npm run start`,
      scheme_b_tailscale: `tailscale serve --bg http://localhost:${PORT}`,
      scheme_b_cloudflare: `cloudflared tunnel --url http://localhost:${PORT}`,
    },
  };
}

app.get('/api/mobile/connect', async (req: Request, res: Response) => {
  try {
    const gameId = String(req.query.game_id || '').trim();
    res.json(await buildMobileConnectPayload(req, gameId));
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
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

// PC <-> Phone Bidirectional Save Auto-Sync APIs
app.get('/api/saves/:gid', requireMobileAuth('json'), (req: Request, res: Response) => {
  const gid = String(req.params.gid || '').trim();
  const game = gid ? LIBRARY.getGame(gid) : null;
  if (!game || !fs.existsSync(game.game_dir)) {
    res.status(404).json({ error: '找不到對應遊戲目錄' });
    return;
  }
  try {
    res.json(listSaveSlots(game.game_dir));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/saves/:gid/bundle', requireMobileAuth('json'), (req: Request, res: Response) => {
  const gid = String(req.params.gid || '').trim();
  const game = gid ? LIBRARY.getGame(gid) : null;
  if (!game || !fs.existsSync(game.game_dir)) {
    res.status(404).json({ error: '找不到對應遊戲目錄' });
    return;
  }
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json(readSaveBundle(game.game_dir));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/saves/:gid/:slot', requireMobileAuth('json'), (req: Request, res: Response) => {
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
    res.json(rec);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.put('/api/saves/:gid/:slot', requireMobileAuth('json'), (req: Request, res: Response) => {
  if (!verifySameOriginMutation(req)) {
    res.status(403).json({ error: '來源驗證失敗' });
    return;
  }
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
    const meta = writeSaveSlot(game.game_dir, slot, data);
    res.json({ ok: true, ...meta });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.delete('/api/saves/:gid/:slot', requireMobileAuth('json'), (req: Request, res: Response) => {
  if (!verifySameOriginMutation(req)) {
    res.status(403).json({ error: '來源驗證失敗' });
    return;
  }
  const gid = String(req.params.gid || '').trim();
  const slot = String(req.params.slot || '').trim();
  const game = gid ? LIBRARY.getGame(gid) : null;
  if (!game || !fs.existsSync(game.game_dir)) {
    res.status(404).json({ error: '找不到對應遊戲目錄' });
    return;
  }
  try {
    const removed = deleteSaveSlot(game.game_dir, slot);
    res.json({ ok: true, removed });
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

function matchesEditorQuery(text: string, normQuery: string): boolean {
  if (!normQuery) return true;
  const rawNorm = text.normalize('NFKC').toLowerCase();
  if (rawNorm.includes(normQuery)) return true;
  const stripped = protectControlCodes(text)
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

  let entries: TextEntry[] = [];
  try {
    entries = extractEntries(gameDir, scanJs);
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

  for (const e of entries) {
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
      return matchesEditorQuery(r.src, q) || matchesEditorQuery(r.dst, q);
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
    const dataDir = findDataDir(gameDir);
    const baseDir = path.dirname(dataDir);
    const zip = new JSZip();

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

app.post('/api/scan', (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as Partial<AppConfig>;
    const gameDir = resolveGameDir(String(body.game_dir || ''));
    if (!gameDir) {
      res.status(400).json({ error: '請先輸入遊戲目錄路徑，或點擊「載入範例」' });
      return;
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
    const dataDir = findDataDir(gameDir);
    const engine = detectRpgmEngine(gameDir);
    const summary = summarizeGameProgress(gameDir, lang, scanJs);

    const r18Cnt = summary.entries.filter((e) => e.category === 'r18').length;
    const dlgCnt = summary.entries.filter((e) => e.category === 'dialogue').length;
    const uiCnt = summary.entries.filter((e) => e.category === 'ui').length;
    const totalChars = summary.entries.reduce((sum, e) => sum + e.text.length, 0);
    const hasBak = hasBackupDir(gameDir);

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

    const cleanedNote =
      summary.pollutedCleaned > 0 ? ` | 已攔截隔離 ${summary.pollutedCleaned} 句汙染快取` : '';
    appendLog(
      `掃描完成 [${engine}]：${path.basename(gameDir)} | 總計 ${summary.entries.length} 句 (${totalChars.toLocaleString()} 字) | ` +
        `已譯 ${summary.translatedCount} / 未譯 ${summary.untranslatedCount} (含失敗 ${summary.failedCount})${cleanedNote}`,
    );

    res.json({
      data_dir: dataDir,
      engine,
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
    const body = (req.body || {}) as Partial<AppConfig>;
    const gameDir = resolveGameDir(String(body.game_dir || ''));
    switchActiveGameIfNeeded(gameDir);
    saveConfig(CONFIG_PATH, body);
    const entries = extractEntries(gameDir, Boolean(body.scan_plugins_js));
    const tCfg = buildTranslatorConfig(body);
    const cache = new TranslationCache(getCachePath(gameDir));
    const est = estimateCostAndTime(entries, cache, tCfg);
    res.json(est);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/preview_r18', async (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as Partial<AppConfig>;
    const gameDir = resolveGameDir(String(body.game_dir || ''));
    switchActiveGameIfNeeded(gameDir);
    saveConfig(CONFIG_PATH, body);
    const entries = extractEntries(gameDir);
    const tCfg = buildTranslatorConfig(body);
    if (tCfg.apiKeys.length === 0) {
      res.status(400).json({ error: '請先輸入有效的 Gemini API Key' });
      return;
    }
    const samples = await previewR18Samples(entries, tCfg, 3);
    res.json({ samples });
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
    const body = (req.body || {}) as Partial<AppConfig>;
    const gameDir = resolveGameDir(String(body.game_dir || ''));
    switchActiveGameIfNeeded(gameDir);
    saveConfig(CONFIG_PATH, body);
    const tCfg = buildTranslatorConfig(body);
    if (tCfg.apiKeys.length === 0) {
      res.status(400).json({ error: '請先輸入有效的 Gemini API Key' });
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
    const body = (req.body || {}) as Partial<AppConfig>;
    const gameDir = resolveGameDir(String(body.game_dir || ''));
    switchActiveGameIfNeeded(gameDir);
    const lang = String(body.target_lang || '繁體中文').trim();
    const scanJs = Boolean(body.scan_plugins_js);

    const tCfg = buildTranslatorConfig(body);
    if (tCfg.apiKeys.length === 0) {
      res.status(400).json({ error: '請先輸入有效的 Gemini API Key' });
      return;
    }

    // Gather ALL untranslated & failed sentences strictly for THIS game
    const { entries, cache } = summarizeGameProgress(gameDir, lang, scanJs);
    const missingEntries = entries.filter((e) => cache.get(e.text, lang) === null);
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
    const body = (req.body || {}) as Partial<AppConfig>;
    const gameDir = resolveGameDir(String(body.game_dir || ''));
    switchActiveGameIfNeeded(gameDir);
    saveConfig(CONFIG_PATH, body);
    const tCfg = buildTranslatorConfig(body);
    if (tCfg.apiKeys.length === 0) {
      res.status(400).json({ error: '請先輸入有效的 Gemini API Key' });
      return;
    }
    const entries = extractEntries(gameDir);
    STATE.running = true;
    STATE.done = 0;
    STATE.total = entries.length;
    const stopSignal: StopSignal = { stopped: false };
    STATE.stopSignal = stopSignal;
    appendLog(`開始批量潤色已翻譯劇情文本 (模型=${tCfg.polishModel || tCfg.model})...`);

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
    const body = (req.body || {}) as Partial<AppConfig>;
    const gameDir = resolveGameDir(String(body.game_dir || ''));
    switchActiveGameIfNeeded(gameDir);
    saveConfig(CONFIG_PATH, body);
    const tCfg = buildTranslatorConfig(body);
    if (tCfg.apiKeys.length === 0) {
      res.status(400).json({ error: '請先輸入有效的 Gemini API Key' });
      return;
    }
    const cachePath = getCachePath(gameDir);
    if (fs.existsSync(cachePath)) {
      const cache = new TranslationCache(cachePath);
      const cleared = cache.clearLanguage(tCfg.targetLang);
      appendLog(`已清空本遊戲 ${cleared} 筆舊快取，準備全部重新翻譯...`);
    }
    runTranslationTask(body);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/patch', async (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as Partial<AppConfig>;
    const gameDir = resolveGameDir(String(body.game_dir || ''));
    switchActiveGameIfNeeded(gameDir);
    saveConfig(CONFIG_PATH, body);
    const lang = String(body.target_lang || '繁體中文').trim();
    const wrapW = Math.max(0, Number(body.wrap_width ?? 24));
    const autoFont = body.auto_replace_font !== false;
    const customFont = String(body.custom_font_path || '').trim();
    const scanJs = Boolean(body.scan_plugins_js);

    const cache = new TranslationCache(getCachePath(gameDir));
    const pollutedBlocked = cache.sanitizePolluted(lang);
    const mapping = cache.getAllMap(lang);
    if (Object.keys(mapping).length === 0) {
      res.status(400).json({ error: '本遊戲快取中尚無有效翻譯資料' });
      return;
    }

    const stats = patchGame(gameDir, mapping, {
      createBackup: true,
      wrapWidth: wrapW,
      scanPluginsJs: scanJs,
    });

    let fontInfo: Record<string, unknown> = {};
    if (autoFont) {
      try {
        const fontPath = await ensureNotoSansTc(ASSETS_DIR, customFont);
        fontInfo = applyTcFont(gameDir, fontPath);
        appendLog(`已替換繁體字型：${JSON.stringify(fontInfo.replaced_files)}`);
      } catch (fontErr) {
        appendLog(`字型替換略過：${String(fontErr)}`);
      }
    }

    let qolInfo: Record<string, unknown> = {};
    if (body.install_qol_plugin !== false) {
      qolInfo = installQolPlugin(gameDir);
      appendLog(
        `已加入外掛：回想地圖=${String(qolInfo.recollection_map_id)}，` +
          `安全回想開關=${String(qolInfo.safe_switch_count)} 個（已排除 ${String(qolInfo.excluded_danger_switches)} 個自動/並列事件開關）`,
      );
    }

    let menuHookInfo: Record<string, unknown> = {};
    if (scanJs) {
      const priorityMenuStrings = extractPluginMenuStrings(gameDir);
      menuHookInfo = installMenuHookPlugin(gameDir, mapping, priorityMenuStrings);
      appendLog(
        `已加入選單插件 (${MENU_HOOK_PLUGIN_FILE})：執行期攔截 ${String(menuHookInfo.entry_count)} 筆硬編碼選單譯文（未改動原插件程式碼）`,
      );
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
      polluted_blocked: pollutedBlocked,
      untranslated_remaining: summary.untranslatedCount,
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/restore', (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as Partial<AppConfig>;
    const gameDir = resolveGameDir(String(body.game_dir || ''));
    switchActiveGameIfNeeded(gameDir);
    const ok = restoreDataDir(gameDir);
    const fontCnt = restoreTcFont(gameDir);
    const qolRestored = restoreQolPlugin(gameDir);
    const menuHookRestored = restoreMenuHookPlugin(gameDir);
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

app.post('/api/launch_game', (req: Request, res: Response) => {
  const body = (req.body || {}) as { game_dir?: string };
  const gameDir = resolveGameDir(String(body.game_dir || ''));
  if (!gameDir || !fs.existsSync(gameDir)) {
    res.status(404).json({ error: `找不到遊戲目錄：${gameDir || '(空白)'}` });
    return;
  }
  const entry = LIBRARY.registerGame(gameDir);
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
    const cache = new TranslationCache(getCachePath(gameDir));
    cache.set(src, lang, dst, 'manual_edit');
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/editor/ai_polish', async (req: Request, res: Response) => {
  try {
    const cfg = loadConfig(CONFIG_PATH);
    const tCfg = buildTranslatorConfig(cfg);
    if (tCfg.apiKeys.length === 0) {
      res.status(400).json({ error: '請先輸入有效的 Gemini API Key' });
      return;
    }
    const src = String(req.body?.src || '');
    const dst = String(req.body?.dst || '');
    const polished = await polishSingleWithAi(src, dst, tCfg);
    const gameDir = resolveGameDir(String(req.body?.game_dir || cfg.game_dir || ''));
    if (gameDir) {
      const cache = new TranslationCache(getCachePath(gameDir));
      cache.set(src, tCfg.targetLang, polished, 'ai_polish');
    }
    res.json({ polished });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/glossary/auto_generate', async (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as Partial<AppConfig>;
    const gameDir = resolveGameDir(String(body.game_dir || ''));
    switchActiveGameIfNeeded(gameDir);
    saveConfig(CONFIG_PATH, body);
    const tCfg = buildTranslatorConfig(body);
    if (tCfg.apiKeys.length === 0) {
      res.status(400).json({ error: '請先輸入有效的 Gemini API Key' });
      return;
    }
    const terms = extractDatabaseTerms(gameDir, 300);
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
  const gameDir = resolveGameDir(String(req.body?.game_dir || ''));
  if (!gameDir || !fs.existsSync(gameDir) || !fs.statSync(gameDir).isDirectory()) {
    res.status(400).json({ error: '無效的遊戲目錄' });
    return;
  }
  let cachedCnt = 0;
  const cachePath = getCachePath(gameDir);
  if (fs.existsSync(cachePath)) {
    const cfg = loadConfig(CONFIG_PATH);
    const lang = String(cfg.target_lang || '繁體中文').trim();
    const cache = new TranslationCache(cachePath);
    cachedCnt = cache.countValid(lang);
  }
  const entry = LIBRARY.registerGame(gameDir, {
    cachedCount: cachedCnt,
    hasBackup: hasBackupDir(gameDir),
  });
  res.json({ game: entry, games: LIBRARY.listGames() });
});

app.post('/api/library/fetch_cover', async (req: Request, res: Response) => {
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
});

app.post('/api/library/upload_cover', (req: Request, res: Response) => {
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
  const rawBytes = Buffer.from(b64Part, 'base64');
  LIBRARY.saveCoverBytes(gid, rawBytes, ext, 'local');
  res.json({ ok: true, games: LIBRARY.listGames() });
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

// Mobile HTTPS Game Portal & Headless HTML5 Play Shell (never opens any window on PC!)
app.get(['/lan', '/lan/'], requireMobileAuth('redirect'), (req: Request, res: Response) => {
  const cfg = loadConfig(CONFIG_PATH);
  const status = getLanStatus(req);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(
    renderPortalHtml(LIBRARY, status.url || `http://${status.lan_ip}:${PORT}/lan/`, {
      pinProtected: isPinLockActive(cfg.access_pin_hash),
      remoteHttpsUrl: cfg.remote_https_url ? `${cfg.remote_https_url.replace(/\/+$/, '')}/lan/` : '',
    }),
  );
});

app.get(['/play/:gid', '/play/:gid/'], requireMobileAuth('redirect'), (req: Request, res: Response) => {
  const gid = String(req.params.gid || '').trim();
  const game = gid ? LIBRARY.getGame(gid) : null;
  if (!game) {
    res.status(404).send('Game not found in library');
    return;
  }
  let initialSaveCount = 0;
  try {
    initialSaveCount = listSaveSlots(game.game_dir).slots.length;
  } catch {
    initialSaveCount = 0;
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

app.use('/game/:gid', requireMobileAuth('json'), (req: Request, res: Response) => {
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
  const relRaw = decodeURIComponent(req.path || '/').replace(/^\/+/, '') || 'index.html';

  if (relRaw === '__r18_save_sync.js') {
    const eng = detectRpgmEngine(game.game_dir) === 'MV' ? 'MV' : 'MZ';
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.send(renderSaveSyncBridgeJs(gid, eng));
    return;
  }

  if (relRaw === '__r18_qol_auto.js' || relRaw === 'js/plugins/R18Translator_QoL.js') {
    const { code } = renderQolPluginJs(game.game_dir);
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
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
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    res.status(404).send('File not found');
    return;
  }

  if (path.basename(target).toLowerCase() === 'index.html' && path.dirname(target) === normalizedRoot) {
    let htmlText = fs.readFileSync(target, 'utf8');
    const syncTag = '<script src="__r18_save_sync.js"></script>';
    const qolTag = '<script src="__r18_qol_auto.js" defer></script>';
    if (!htmlText.includes('__r18_save_sync.js')) {
      htmlText = /<head[^>]*>/i.test(htmlText)
        ? htmlText.replace(/<head([^>]*)>/i, `<head$1>\n${syncTag}`)
        : `${syncTag}\n${htmlText}`;
    }
    if (!htmlText.includes('__r18_qol_auto.js')) {
      htmlText = /<\/body>/i.test(htmlText)
        ? htmlText.replace(/<\/body>/i, `${qolTag}\n</body>`)
        : `${htmlText}\n${qolTag}`;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.send(htmlText);
    return;
  }

  if (STATIC_GAME_MEDIA_RE.test(target)) {
    res.setHeader('Cache-Control', 'public, max-age=86400');
  } else {
    res.setHeader('Cache-Control', 'no-cache');
  }
  res.sendFile(target);
});

app.listen(PORT, HOST, () => {
  console.log(`FapTool Web UI 已啟動（背景無畫面伺服）：http://${HOST}:${PORT}/`);
});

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
    console.warn(`本地 HTTPS 啟動失敗（仍保留埠 ${PORT} 運作）：`, err);
  }
}
