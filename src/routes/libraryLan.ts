/**
 * Game Library, Covers, Quick Tunnel, Remote Connect Diagnostics,
 * Cross-Device Save Sync, and LAN/HTTPS Game Portal routes.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Express, Request, Response } from 'express';

import { hasAdvBackup, inspectAdvGame, isAdvEngine, needsAdvRepatch, patchAdvGame } from '../lib/advParser';
import { sanitizeAntiTranslationPluginSource } from '../lib/antiWatermark';
import { getCachePath } from '../lib/cache';
import { type AppConfig, loadConfig, loadGameProfile, saveConfig } from '../lib/configManager';
import { renderPlayShellHtml, renderPortalHtml } from '../lib/lanPortal';
import { detectEngine, findWebRoot } from '../lib/library';
import { detectLocaleEmulator } from '../lib/localeFixer';
import {
  isAccessGateActive,
  isDirectLocalHostRequest,
  isSensitiveGameInternalPath,
  normalizeRemoteHttpsUrl,
  verifySameOriginMutation,
} from '../lib/mobileAccess';
import {
  applyWindowsFirewallFix,
  isValidIpv4,
  runConnectionDiagnostics,
  selectBestLanIp,
} from '../lib/networkManager';
import { upgradeMenuHookPluginIfNeeded } from '../lib/menuHookPlugin';
import {
  decodeTextBufferSmart,
  healMutatedPluginFileIfNeeded,
  renderServablePluginsJs,
} from '../lib/pluginsConfig';
import { renderQolPluginJs } from '../lib/qolPlugin';
import { isDesktopRemoteStreamEngine, type RemoteInputEvent } from '../lib/remoteDesktopStream';
import {
  healMutatedExtraCsvIfNeeded,
  healMutatedExtraJsonIfNeeded,
  healMutatedExtraTxtIfNeeded,
  inspectRpgmGameDiagnostics,
  listPatchedUtf8ExtraDocs,
} from '../lib/rpgmExtraDocs';
import { detectRpgmEngine, findDataDir, hasBackupDir, healMutatedRpgmJsonIfNeeded } from '../lib/rpgmParser';
import {
  backupUniversalSaves,
  deleteSaveSlot,
  listSaveSlots,
  listUniversalSaves,
  readSaveBundle,
  readSaveSlot,
  renderSaveSyncBridgeJs,
  writeSaveSlot,
} from '../lib/saveSync';
import { parseGlossaryText } from '../lib/translator';
import { inspectUnityWebGlGame, isUnityWebGlEngine } from '../lib/unityParser';
import { APP_VERSION } from '../lib/updater';
import { hasWolfPatchedFiles, inspectWolfGame, isWolfEngine } from '../lib/wolfParser';
import type { ServerContext } from '../server/context';

const STATIC_GAME_MEDIA_RE = /\.(png|jpg|jpeg|webp|gif|ogg|m4a|mp3|wav|woff|woff2|ttf|otf|rpgmvp|rpgmvo|ogg_|png_)$/i;

const HEALED_FILE_CHECK_CACHE_MAX = 500;
const healedFileCheckCache = new Map<string, string>();
const ENGINE_DETECT_CACHE_TTL_MS = 15_000;
const engineDetectCache = new Map<string, { engine: ReturnType<typeof detectEngine>; expiresAt: number }>();

function detectEngineCached(gameDir: string): ReturnType<typeof detectEngine> {
  const now = Date.now();
  const hit = engineDetectCache.get(gameDir);
  if (hit && hit.expiresAt > now) return hit.engine;
  const engine = detectEngine(gameDir);
  if (engineDetectCache.size >= 200) engineDetectCache.clear();
  engineDetectCache.set(gameDir, { engine, expiresAt: now + ENGINE_DETECT_CACHE_TTL_MS });
  return engine;
}

function runMemoizedFileCheck(filePath: string, checkFn: () => void, cacheKey = filePath): void {
  try {
    const st = fs.statSync(filePath);
    const sig = `${st.mtimeMs}:${st.size}`;
    if (healedFileCheckCache.get(cacheKey) === sig) return;
    checkFn();
    const afterSt = fs.statSync(filePath);
    if (healedFileCheckCache.size >= HEALED_FILE_CHECK_CACHE_MAX) {
      healedFileCheckCache.clear();
    }
    healedFileCheckCache.set(cacheKey, `${afterSt.mtimeMs}:${afterSt.size}`);
  } catch {
    // Non-fatal
  }
}

function findLatestNovelPdfInDir(gameDir: string): string | null {
  try {
    if (!gameDir || !fs.existsSync(gameDir)) return null;
    const norm = path.resolve(gameDir);
    let bestPath: string | null = null;
    let bestMtime = -1;
    for (const name of fs.readdirSync(norm)) {
      if (!/(?:繁體小說|翻譯小說)(?:_\d+)?\.pdf$/i.test(name)) continue;
      const full = path.resolve(norm, name);
      if (!full.startsWith(norm + path.sep)) continue;
      try {
        const st = fs.statSync(full);
        if (st.isFile() && st.size > 1000 && st.mtimeMs > bestMtime) {
          bestMtime = st.mtimeMs;
          bestPath = full;
        }
      } catch {
        // ignore
      }
    }
    return bestPath;
  } catch {
    return null;
  }
}

export function registerLibraryAndLanRoutes(app: Express, ctx: ServerContext): void {
  // ---- Game Library & Covers ----
  app.get('/api/library', (_req: Request, res: Response) => {
    const cfg = loadConfig(ctx.configPath);
    const defaultLang = String(cfg.target_lang || '繁體中文').trim();
    const games = ctx.library.listGames().map((g) => {
      let save_count = 0;
      let has_backup = Boolean(g.has_backup);
      let has_patched = Boolean(g.has_backup);
      let needs_repatch = false;
      let cached_count = Number(g.cached_count || 0);
      let novel_pdf_name = '';
      if (g.exists && g.game_dir) {
        try {
          save_count = listUniversalSaves(g.game_dir, g.engine).count;
        } catch {
          save_count = 0;
        }
        const pdfFound = findLatestNovelPdfInDir(g.game_dir);
        if (pdfFound) novel_pdf_name = path.basename(pdfFound);
        if (!isUnityWebGlEngine(g.engine)) {
          try {
            has_backup = ctx.hasAnyBackup(g.game_dir);
            has_patched = isWolfEngine(g.engine)
              ? hasWolfPatchedFiles(g.game_dir)
              : isAdvEngine(g.engine)
                ? hasAdvBackup(g.game_dir)
                : hasBackupDir(g.game_dir);
            needs_repatch = g.engine === 'KiriKiri' ? needsAdvRepatch(g.game_dir) : false;
            const cachePath = getCachePath(g.game_dir);
            if (fs.existsSync(cachePath)) {
              const prof = loadGameProfile(g.game_dir);
              const lang = String(prof.target_lang || defaultLang || '繁體中文').trim();
              cached_count = ctx.getGameCache(g.game_dir).countValid(lang);
            }
          } catch {
            // keep stored fallback values
          }
        }
      }
      return {
        ...g,
        cached_count,
        has_backup,
        has_patched,
        needs_repatch,
        save_count,
        novel_pdf_name,
        remote_stream_mode: isDesktopRemoteStreamEngine(g.engine) ? 'desktop_stream' : 'web_iframe',
      };
    });
    res.json({ games });
  });

  app.get(['/api/library/cover/:gid', '/cover/:gid'], ctx.requireMobileAuth('json'), (req: Request, res: Response) => {
    const gid = String(req.params.gid || '').trim();
    const coverP = gid ? ctx.library.getCoverPath(gid) : null;
    if (!coverP || !fs.existsSync(coverP)) {
      res.status(404).json({ error: 'Cover not found' });
      return;
    }
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(coverP);
  });

  app.post('/api/library/add', (req: Request, res: Response) => {
    try {
      const rawDir = ctx.resolveGameDir(String(req.body?.game_dir || ''));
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
          error:
            "此資料夾找不到 RPG Maker、WOLF RPG、ADV（KiriKiri / TyranoScript / Ren'Py / Artemis）或 Unity WebGL 遊戲結構，請選擇遊戲根目錄",
        });
        return;
      }
      let cachedCnt = 0;
      if (!isUnityWebGl) {
        const cachePath = getCachePath(gameDir);
        if (fs.existsSync(cachePath)) {
          const cfg = loadConfig(ctx.configPath);
          const lang = String(cfg.target_lang || '繁體中文').trim();
          const cache = ctx.getGameCache(gameDir);
          cachedCnt = cache.countValid(lang);
        }
      }
      const entry = ctx.library.registerGame(gameDir, {
        cachedCount: cachedCnt,
        hasBackup: isUnityWebGl ? false : ctx.hasAnyBackup(gameDir),
      });
      res.json({ game: entry, games: ctx.library.listGames() });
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
      const result = await ctx.library.ensureDlsiteCover(gid, true);
      if (!result) {
        res.status(404).json({
          error: '無法從 DLsite 取得封面，請確認路徑含有效 RJ 編號或改用本地圖片上傳',
        });
        return;
      }
      res.json({ ok: true, games: ctx.library.listGames() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/library/upload_cover', (req: Request, res: Response) => {
    try {
      const gid = String(req.body?.id || '').trim();
      if (!gid || !ctx.library.getGame(gid)) {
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
      ctx.library.saveCoverBytes(gid, rawBytes, ext, 'local');
      res.json({ ok: true, games: ctx.library.listGames() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/library/remove', (req: Request, res: Response) => {
    const gid = String(req.body?.id || '').trim();
    const ok = ctx.library.removeGame(gid);
    res.json({ ok, games: ctx.library.listGames() });
  });

  // ---- One-Click External HTTPS Tunnel & Mobile Connect ----
  app.get('/api/tunnel/status', (_req: Request, res: Response) => {
    res.json(ctx.tunnel.getStatus());
  });

  app.post('/api/tunnel/start', async (req: Request, res: Response) => {
    try {
      const cfg = loadConfig(ctx.configPath);
      const autoLock = req.body?.enable_lock !== false;
      const gameId = String(req.body?.game_id || '').trim();

      ctx.state.lanEnabled = true;

      const tunnel = await ctx.tunnel.start(ctx.getActivePort(), {
        instanceShort: cfg.instance_id.slice(0, 12),
        autoDownload: true,
      });
      const ownerDevId = ctx.ensureCallerRegisteredDevice(req, res, cfg);
      if (autoLock && !cfg.strict_device_lock) {
        saveConfig(ctx.configPath, { strict_device_lock: true });
      }

      ctx.appendLog(
        `已一鍵開啟外網加密通道 (Cloudflare HTTPS · ${tunnel.protocol_used || 'auto'})：${tunnel.url}` +
          (tunnel.latency_ms !== null ? `（已實測驗證可連通，延遲 ${tunnel.latency_ms}ms）` : ''),
      );

      const connect = await ctx.buildMobileConnectPayload(req, gameId);
      res.json({
        ok: true,
        tunnel,
        connect,
        current_device_id: ownerDevId,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
        tunnel: ctx.tunnel.getStatus(),
      });
    }
  });

  app.post('/api/tunnel/stop', async (req: Request, res: Response) => {
    const gameId = String(req.body?.game_id || '').trim();
    const tunnel = ctx.tunnel.stop();
    ctx.appendLog('已關閉一鍵外網加密通道。');
    const connect = await ctx.buildMobileConnectPayload(req, gameId);
    res.json({ ok: true, tunnel, connect });
  });

  app.get('/api/mobile/connect', async (req: Request, res: Response) => {
    try {
      const gameId = String(req.query.game_id || '').trim();
      res.json(await ctx.buildMobileConnectPayload(req, gameId));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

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
      saveConfig(ctx.configPath, { selected_lan_ip: rawIp });
      const [connect, lanStatus] = await Promise.all([
        ctx.buildMobileConnectPayload(req, gameId),
        Promise.resolve(ctx.getLanStatus(req)),
      ]);
      ctx.appendLog(rawIp ? `已切換家裡區網網卡位址：${rawIp}` : '已切換為自動偵測最佳實體區網 IP');
      res.json({ ok: true, connect, lan_status: lanStatus });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/connect/diagnose', async (_req: Request, res: Response) => {
    try {
      const cfg = loadConfig(ctx.configPath);
      const lanInfo = selectBestLanIp(cfg.selected_lan_ip);
      const report = await runConnectionDiagnostics({
        port: ctx.getActivePort(),
        selectedLanIp: lanInfo.selected,
        hasPhysicalLan: lanInfo.hasPhysicalLan,
        instanceShort: cfg.instance_id.slice(0, 12),
        lanEnabled: ctx.state.lanEnabled,
        tunnelUrl: ctx.tunnel.getActiveUrl(),
        customRemoteUrl: cfg.remote_https_url,
      });
      res.json(report);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/connect/firewall_fix', async (req: Request, res: Response) => {
    if (!isDirectLocalHostRequest(req)) {
      res.status(403).json({ error: '僅限本機主機操作防火牆設定，遠端裝置無法執行' });
      return;
    }
    try {
      const result = await applyWindowsFirewallFix(ctx.getActivePort());
      ctx.appendLog(result.message);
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
      const { port: currentHttpsPort } = ctx.getLocalHttpsState();
      const rawPort = Number(req.body?.lan_https_port ?? currentHttpsPort);
      const lanHttpsPort = Number.isFinite(rawPort) && rawPort >= 1024 && rawPort <= 65535 ? Math.floor(rawPort) : 3443;
      const gameId = String(req.body?.game_id || '').trim();
      saveConfig(ctx.configPath, { remote_https_url: normalized, lan_https_port: lanHttpsPort });
      res.json(await ctx.buildMobileConnectPayload(req, gameId));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- Bidirectional Cross-Device Save Auto-Sync ----
  const verifySaveInstanceHeader = (req: Request, res: Response): AppConfig | null => {
    const cfg = loadConfig(ctx.configPath);
    const reqInstance = String(req.headers['x-faptool-instance'] || '').trim();
    if (reqInstance && reqInstance !== cfg.instance_id) {
      res.status(409).json({ error: '主機識別碼不符，已攔截跨主機存檔操作' });
      return null;
    }
    return cfg;
  };

  app.get('/api/saves/:gid', ctx.requireMobileAuth('json'), (req: Request, res: Response) => {
    const cfg = verifySaveInstanceHeader(req, res);
    if (!cfg) return;
    const gid = String(req.params.gid || '').trim();
    const game = gid ? ctx.library.getGame(gid) : null;
    if (!game || !fs.existsSync(game.game_dir)) {
      res.status(404).json({ error: '找不到對應遊戲目錄' });
      return;
    }
    try {
      if (game.engine === 'MV' || game.engine === 'MZ') {
        res.json({ ...listSaveSlots(game.game_dir), instanceId: cfg.instance_id });
      } else {
        res.json({ ...listUniversalSaves(game.game_dir, game.engine), instanceId: cfg.instance_id });
      }
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/saves/:gid/backup', ctx.requireMobileAuth('json'), (req: Request, res: Response) => {
    const cfg = verifySaveInstanceHeader(req, res);
    if (!cfg) return;
    const gid = String(req.params.gid || '').trim();
    const game = gid ? ctx.library.getGame(gid) : null;
    if (!game || !fs.existsSync(game.game_dir)) {
      res.status(404).json({ error: '找不到對應遊戲目錄' });
      return;
    }
    try {
      const result = backupUniversalSaves(game.game_dir, game.engine);
      const summary = listUniversalSaves(game.game_dir, game.engine);
      res.json({
        ok: true,
        ...result,
        count: summary.count,
        latestMtimeMs: summary.latestMtimeMs,
        instanceId: cfg.instance_id,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/saves/:gid/bundle', ctx.requireMobileAuth('json'), (req: Request, res: Response) => {
    const cfg = verifySaveInstanceHeader(req, res);
    if (!cfg) return;
    const gid = String(req.params.gid || '').trim();
    const game = gid ? ctx.library.getGame(gid) : null;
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

  app.get('/api/saves/:gid/:slot', ctx.requireMobileAuth('json'), (req: Request, res: Response) => {
    const cfg = verifySaveInstanceHeader(req, res);
    if (!cfg) return;
    const gid = String(req.params.gid || '').trim();
    const slot = String(req.params.slot || '').trim();
    const game = gid ? ctx.library.getGame(gid) : null;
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

  app.put('/api/saves/:gid/:slot', ctx.requireMobileAuth('json'), (req: Request, res: Response) => {
    const cfg = verifySaveInstanceHeader(req, res);
    if (!cfg) return;
    const gid = String(req.params.gid || '').trim();
    const slot = String(req.params.slot || '').trim();
    const game = gid ? ctx.library.getGame(gid) : null;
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
      const forceWrite = Boolean(req.body?.force);
      const baseMtimeMs = Number(req.body?.baseMtimeMs || 0);
      if (!forceWrite && baseMtimeMs > 0) {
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

  app.delete('/api/saves/:gid/:slot', ctx.requireMobileAuth('json'), (req: Request, res: Response) => {
    const cfg = verifySaveInstanceHeader(req, res);
    if (!cfg) return;
    const gid = String(req.params.gid || '').trim();
    const slot = String(req.params.slot || '').trim();
    const game = gid ? ctx.library.getGame(gid) : null;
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

  // ---- Universal Native Desktop Game Remote Streaming (KiriKiri / WOLF RPG / Ren'Py / Artemis) ----
  app.get(
    '/api/remote_play/:gid/status',
    ctx.requireMobileAuth('json'),
    ctx.requireLanEnabled('json'),
    (req: Request, res: Response) => {
      const gid = String(req.params.gid || '').trim();
      const game = gid ? ctx.library.getGame(gid) : null;
      if (!game || !fs.existsSync(game.game_dir)) {
        res.status(404).json({ error: '找不到對應遊戲目錄' });
        return;
      }
      const saveInfo = listUniversalSaves(game.game_dir, game.engine);
      res.json({
        ...ctx.remoteStream.getStatus(gid, game.engine, { isClientHeartbeat: true }),
        save_count: saveInfo.count,
        has_novel_pdf: Boolean(findLatestNovelPdfInDir(game.game_dir)),
      });
    },
  );

  app.post(
    '/api/remote_play/:gid/start',
    ctx.requireMobileAuth('json'),
    ctx.requireLanEnabled('json'),
    async (req: Request, res: Response) => {
      const gid = String(req.params.gid || '').trim();
      const game = gid ? ctx.library.getGame(gid) : null;
      if (!game || !fs.existsSync(game.game_dir)) {
        res.status(404).json({ error: '找不到對應遊戲目錄' });
        return;
      }
      try {
        if (
          !ctx.state.running &&
          isAdvEngine(game.engine) &&
          hasAdvBackup(game.game_dir) &&
          needsAdvRepatch(game.game_dir)
        ) {
          try {
            const cfg = loadConfig(ctx.configPath);
            const profile = loadGameProfile(game.game_dir);
            const lang = String(profile.target_lang || cfg.target_lang || '繁體中文').trim();
            let mapping: Record<string, string> = {};
            if (fs.existsSync(getCachePath(game.game_dir))) {
              const cache = ctx.getGameCache(game.game_dir);
              cache.flush();
              cache.sanitizePolluted(lang);
              mapping = cache.getAllMap(lang);
            }
            const leStatus = detectLocaleEmulator(ctx.toolsDir);
            const advGlossary = parseGlossaryText(
              String(profile.glossary_raw || cfg.glossary_raw || ''),
            );
            patchAdvGame(game.game_dir, mapping, {
              createBackup: true,
              applyLocaleFix: true,
              enableCgUnlock: (profile.install_qol_plugin ?? cfg.install_qol_plugin) !== false,
              managedLeProcPath: leStatus.le_proc_path || undefined,
              glossary: advGlossary,
            });
            ctx.invalidateGameEntryCache(game.game_dir);
          } catch {
            // Non-fatal: continue starting remote stream even if auto-repatch skipped
          }
        }
        const status = await ctx.remoteStream.startSession({
          gameId: gid,
          gameDir: game.game_dir,
          engine: game.engine,
          gameTitle: game.title,
          quality: {
            fps: req.body?.fps !== undefined ? Number(req.body.fps) : undefined,
            quality: req.body?.quality !== undefined ? Number(req.body.quality) : undefined,
            maxWidth: req.body?.maxWidth !== undefined ? Number(req.body.maxWidth) : undefined,
          },
          skipAutoLaunch: Boolean(req.body?.skip_auto_launch),
          forceRestart: Boolean(req.body?.force_restart),
          autoCloseOnLeave:
            req.body?.auto_close_on_leave !== undefined
              ? Boolean(req.body.auto_close_on_leave)
              : undefined,
        });
        res.json({ ok: true, ...status });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  );

  app.post(
    '/api/remote_play/:gid/stop',
    ctx.requireMobileAuth('json'),
    ctx.requireLanEnabled('json'),
    (req: Request, res: Response) => {
      const gid = String(req.params.gid || '').trim();
      const closeGame = Boolean(req.body?.close_game);
      ctx.remoteStream.stopSession(gid, closeGame);
      res.json({ ok: true, ...ctx.remoteStream.getStatus(gid) });
    },
  );

  app.post(
    '/api/remote_play/:gid/leave',
    ctx.requireMobileAuth('json'),
    ctx.requireLanEnabled('json'),
    (req: Request, res: Response) => {
      const gid = String(req.params.gid || '').trim();
      const status = ctx.remoteStream.markClientLeave(gid);
      res.json({ ok: true, ...status });
    },
  );

  app.post(
    '/api/remote_play/:gid/settings',
    ctx.requireMobileAuth('json'),
    ctx.requireLanEnabled('json'),
    (req: Request, res: Response) => {
      const gid = String(req.params.gid || '').trim();
      const autoClose = req.body?.auto_close_on_leave !== false;
      const status = ctx.remoteStream.setAutoCloseOnLeave(gid, autoClose);
      res.json({ ok: true, ...status });
    },
  );

  app.post(
    '/api/remote_play/:gid/quality',
    ctx.requireMobileAuth('json'),
    ctx.requireLanEnabled('json'),
    (req: Request, res: Response) => {
      const gid = String(req.params.gid || '').trim();
      const status = ctx.remoteStream.updateQuality(gid, {
        fps: req.body?.fps !== undefined ? Number(req.body.fps) : undefined,
        quality: req.body?.quality !== undefined ? Number(req.body.quality) : undefined,
        maxWidth: req.body?.maxWidth !== undefined ? Number(req.body.maxWidth) : undefined,
      });
      res.json({ ok: true, ...status });
    },
  );

  app.post(
    '/api/remote_play/:gid/focus',
    ctx.requireMobileAuth('json'),
    ctx.requireLanEnabled('json'),
    (req: Request, res: Response) => {
      const gid = String(req.params.gid || '').trim();
      const ok = ctx.remoteStream.sendInput(gid, { type: 'focus' });
      res.json({ ok });
    },
  );

  app.post(
    '/api/remote_play/:gid/input',
    ctx.requireMobileAuth('json'),
    ctx.requireLanEnabled('json'),
    (req: Request, res: Response) => {
      const gid = String(req.params.gid || '').trim();
      const ev = (req.body || {}) as RemoteInputEvent;
      if (!ev || typeof ev.type !== 'string') {
        res.status(400).json({ error: '無效的操作指令' });
        return;
      }
      const ok = ctx.remoteStream.sendInput(gid, ev);
      res.json({ ok });
    },
  );

  app.get(
    '/api/remote_play/:gid/frame',
    ctx.requireMobileAuth('json'),
    ctx.requireLanEnabled('json'),
    async (req: Request, res: Response) => {
      const gid = String(req.params.gid || '').trim();
      const afterSeq = Math.max(0, Math.floor(Number(req.query.after || 0) || 0));
      const timeoutMs = Math.max(200, Math.min(8000, Math.floor(Number(req.query.timeout || 2500) || 2500)));
      const frame = await ctx.remoteStream.waitForNextFrame(gid, afterSeq, timeoutMs);
      if (!frame || (afterSeq > 0 && frame.seq <= afterSeq)) {
        res.status(204).end();
        return;
      }
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Frame-Seq', String(frame.seq));
      res.setHeader('X-Frame-Width', String(frame.width));
      res.setHeader('X-Frame-Height', String(frame.height));
      res.send(frame.jpeg);
    },
  );

  app.get(
    '/api/remote_play/:gid/stream',
    ctx.requireMobileAuth('json'),
    ctx.requireLanEnabled('json'),
    async (req: Request, res: Response) => {
      const gid = String(req.params.gid || '').trim();
      const game = gid ? ctx.library.getGame(gid) : null;
      if (!game || !fs.existsSync(game.game_dir)) {
        res.status(404).json({ error: '找不到對應遊戲目錄' });
        return;
      }
      res.setHeader('Content-Type', 'multipart/x-mixed-replace; boundary=faptoolframe');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      let closed = false;
      req.on('close', () => {
        closed = true;
      });

      let lastSeq = 0;
      while (!closed) {
        const frame = await ctx.remoteStream.waitForNextFrame(gid, lastSeq, 4000);
        if (closed) break;
        if (!frame) {
          const st = ctx.remoteStream.getStatus(gid, game.engine);
          if (!st.running) break;
          continue;
        }
        if (frame.seq > lastSeq) {
          lastSeq = frame.seq;
          res.write(
            `--faptoolframe\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.jpeg.length}\r\n\r\n`,
          );
          res.write(frame.jpeg);
          res.write('\r\n');
        }
      }
      try {
        res.end();
      } catch {
        // ignore
      }
    },
  );

  app.get(
    '/api/remote_play/:gid/novel_pdf',
    ctx.requireMobileAuth('json'),
    ctx.requireLanEnabled('json'),
    (req: Request, res: Response) => {
      const gid = String(req.params.gid || '').trim();
      const game = gid ? ctx.library.getGame(gid) : null;
      if (!game || !fs.existsSync(game.game_dir)) {
        res.status(404).json({ error: '找不到對應遊戲目錄' });
        return;
      }
      const pdfPath = findLatestNovelPdfInDir(game.game_dir);
      if (!pdfPath) {
        res.status(404).json({ error: '此遊戲尚未產生繁體小說 PDF' });
        return;
      }
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `inline; filename*=UTF-8''${encodeURIComponent(path.basename(pdfPath))}`,
      );
      res.sendFile(pdfPath);
    },
  );

  // ---- LAN Status & Portal ----
  app.get('/api/lan/status', (req: Request, res: Response) => {
    res.json(ctx.getLanStatus(req));
  });

  app.post('/api/lan/start', (req: Request, res: Response) => {
    ctx.state.lanEnabled = true;
    const status = ctx.getLanStatus(req);
    ctx.appendLog(`書庫網頁入口已啟動：${status.url}`);
    res.json(status);
  });

  app.post('/api/lan/stop', (req: Request, res: Response) => {
    ctx.state.lanEnabled = false;
    ctx.appendLog('書庫網頁入口已停止');
    res.json(ctx.getLanStatus(req));
  });

  app.get(
    ['/lan', '/lan/'],
    ctx.requireMobileAuth('redirect'),
    ctx.requireLanEnabled('html'),
    (req: Request, res: Response) => {
      const cfg = loadConfig(ctx.configPath);
      const status = ctx.getLanStatus(req);
      const tunnelOrigin = ctx.tunnel.getActiveUrl();
      const effectiveRemoteHttps = tunnelOrigin
        ? `${tunnelOrigin}/lan/`
        : cfg.remote_https_url
          ? `${cfg.remote_https_url.replace(/\/+$/, '')}/lan/`
          : '';
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(
        renderPortalHtml(ctx.library, status.url || `http://${status.lan_ip}:${ctx.getActivePort()}/lan/`, {
          pinProtected: isAccessGateActive(cfg),
          remoteHttpsUrl: effectiveRemoteHttps,
          remoteOnly: !ctx.isLocalAdmin(req),
        }),
      );
    },
  );

  app.get(
    ['/play/:gid', '/play/:gid/'],
    ctx.requireMobileAuth('redirect'),
    ctx.requireLanEnabled('html'),
    (req: Request, res: Response) => {
      const gid = String(req.params.gid || '').trim();
      const game = gid ? ctx.library.getGame(gid) : null;
      if (!game) {
        res.status(404).send('Game not found in library');
        return;
      }
      const renderNoticePage = (statusCode: number, title: string, detail: string) => {
        const esc = (s: string) =>
          String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        res.status(statusCode).setHeader('Content-Type', 'text/html; charset=utf-8');
        res.send(
          `<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>${esc(title)} · FapTool</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:#0b0d12;color:#f3f4f6;font-family:"Plus Jakarta Sans","Noto Sans TC",system-ui,sans-serif}.card{max-width:460px;width:100%;background:#131720;border:1px solid #232938;border-radius:14px;padding:24px;text-align:center}h1{margin:0 0 10px;font-size:18px}p{margin:0 0 20px;color:#9ca3af;font-size:14px;line-height:1.65}a{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:0 18px;border-radius:10px;background:#e11d48;color:#fff;text-decoration:none;font-weight:600;font-size:14px}</style></head><body><div class="card"><h1>${esc(title)}</h1><p>${esc(detail)}</p><a href="/lan/">← 返回遠端遊戲書庫</a></div></body></html>`,
        );
      };
      if (!fs.existsSync(game.game_dir)) {
        renderNoticePage(
          404,
          '找不到遊戲目錄',
          `「${game.title}」的本機遊戲資料夾已移動或刪除，請先回到電腦端工作台重新加入正確路徑。`,
        );
        return;
      }
      let initialSaveCount = 0;
      try {
        initialSaveCount = listUniversalSaves(game.game_dir, game.engine).count;
      } catch {
        initialSaveCount = 0;
      }
      const hasNovelPdf = Boolean(findLatestNovelPdfInDir(game.game_dir));
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(
        renderPlayShellHtml(gid, game.title, {
          engine: game.engine,
          initialSaveCount,
          hasNovelPdf,
        }),
      );
    },
  );

  app.use('/game/:gid', ctx.requireMobileAuth('json'), ctx.requireLanEnabled('json'), (req: Request, res: Response) => {
    const gid = String(req.params.gid || '').trim();
    const basePath = `/game/${gid}`;
    if (req.originalUrl === basePath) {
      res.redirect(`${basePath}/`);
      return;
    }
    const game = ctx.library.getGame(gid);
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
      const cfg = loadConfig(ctx.configPath);
      const eng = detectRpgmEngine(game.game_dir) === 'MV' ? 'MV' : 'MZ';
      let utf8ExtraPaths: string[] = [];
      try {
        utf8ExtraPaths = listPatchedUtf8ExtraDocs(findWebRoot(game.game_dir));
      } catch {
        utf8ExtraPaths = [];
      }
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(renderSaveSyncBridgeJs(gid, eng, cfg.instance_id, utf8ExtraPaths));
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

    if (/\.txt$/i.test(relRaw)) {
      runMemoizedFileCheck(target, () => {
        healMutatedExtraTxtIfNeeded(normalizedRoot, target);
      });
      res.setHeader('Cache-Control', 'no-store');
    } else if (/\.(?:csv|tsv)$/i.test(relRaw)) {
      runMemoizedFileCheck(target, () => {
        healMutatedExtraCsvIfNeeded(normalizedRoot, target);
      });
      res.setHeader('Cache-Control', 'no-store');
    } else if (/\.json$/i.test(relRaw)) {
      runMemoizedFileCheck(target, () => {
        healMutatedRpgmJsonIfNeeded(normalizedRoot, target);
        healMutatedExtraJsonIfNeeded(normalizedRoot, target);
      });
      res.setHeader('Cache-Control', 'no-store');
    }

    if (/^js\/plugins\/.+\.js$/i.test(relRaw)) {
      runMemoizedFileCheck(target, () => {
        healMutatedPluginFileIfNeeded(target);
      });
      const basePluginLow = path.basename(target).toLowerCase();
      if (basePluginLow === 'faptool_menutranslate.js') {
        runMemoizedFileCheck(
          target,
          () => {
            upgradeMenuHookPluginIfNeeded(normalizedRoot, target);
          },
          `${target}#menuUpgrade`,
        );
        res.setHeader('Cache-Control', 'no-store');
      } else if (basePluginLow !== 'r18translator_qol.js') {
        try {
          const pluginText = decodeTextBufferSmart(fs.readFileSync(target));
          const sanitized = sanitizeAntiTranslationPluginSource(pluginText);
          if (sanitized.neutralized > 0) {
            res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store');
            res.send(sanitized.code);
            return;
          }
        } catch {
          // Non-fatal: fall through to raw file
        }
      }
    }

    const gameEngine = detectEngineCached(game.game_dir);
    const isUnityWebGl = isUnityWebGlEngine(gameEngine);
    const isCloudHtml5 = isUnityWebGl || gameEngine === 'TyranoScript';

    if (path.basename(target).toLowerCase() === 'index.html' && path.dirname(target) === normalizedRoot) {
      let htmlText = decodeTextBufferSmart(fs.readFileSync(target));
      if (!isCloudHtml5) {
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
    } else if (!res.getHeader('Cache-Control')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
    res.sendFile(target);
  });

  // Read-only game diagnostic summary (plugins, non-media file layout, unclosed :script scan)
  app.get('/api/games/:gid/diagnostics', ctx.requireMobileAuth('json'), (req: Request, res: Response) => {
    const gid = String(req.params.gid || '');
    const game = ctx.library.getGame(gid);
    if (!game || !game.game_dir) {
      res.status(404).json({ error: 'Game not found' });
      return;
    }
    try {
      const engine = detectEngineCached(game.game_dir);
      const dataDir = findDataDir(game.game_dir);
      const webRoot = path.dirname(dataDir);
      const report = inspectRpgmGameDiagnostics(webRoot, dataDir, APP_VERSION);
      res.json({
        engine,
        title: game.title || path.basename(game.game_dir),
        ...report,
      });
    } catch (err) {
      res.json({
        engine: game.engine || 'Unknown',
        title: game.title || path.basename(game.game_dir),
        summary: `Engine: ${game.engine || 'Unknown'} | FapTool: ${APP_VERSION} | Detail: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });
}
