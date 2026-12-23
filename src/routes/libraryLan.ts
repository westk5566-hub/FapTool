/**
 * Game Library, Covers, Quick Tunnel, Remote Connect Diagnostics,
 * Cross-Device Save Sync, and LAN/HTTPS Game Portal routes.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Express, Request, Response } from 'express';

import { hasAdvBackup, inspectAdvGame, isAdvEngine, needsAdvRepatch } from '../lib/advParser';
import { getCachePath } from '../lib/cache';
import { type AppConfig, loadConfig, loadGameProfile, saveConfig } from '../lib/configManager';
import { renderPlayShellHtml, renderPortalHtml } from '../lib/lanPortal';
import { detectEngine, findWebRoot } from '../lib/library';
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
import {
  decodeTextBufferSmart,
  healMutatedPluginFileIfNeeded,
  renderServablePluginsJs,
} from '../lib/pluginsConfig';
import { renderQolPluginJs } from '../lib/qolPlugin';
import { detectRpgmEngine, findDataDir, hasBackupDir } from '../lib/rpgmParser';
import {
  deleteSaveSlot,
  listSaveSlots,
  readSaveBundle,
  readSaveSlot,
  renderSaveSyncBridgeJs,
  writeSaveSlot,
} from '../lib/saveSync';
import { inspectUnityWebGlGame, isUnityWebGlEngine } from '../lib/unityParser';
import { hasWolfPatchedFiles, inspectWolfGame, isWolfEngine } from '../lib/wolfParser';
import type { ServerContext } from '../server/context';

const STATIC_GAME_MEDIA_RE = /\.(png|jpg|jpeg|webp|gif|ogg|m4a|mp3|wav|woff|woff2|ttf|otf|rpgmvp|rpgmvo|ogg_|png_)$/i;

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
      if (g.exists && g.game_dir) {
        try {
          save_count = listSaveSlots(g.game_dir).slots.length;
        } catch {
          save_count = 0;
        }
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
      return { ...g, cached_count, has_backup, has_patched, needs_repatch, save_count };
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
      res.json({ ...listSaveSlots(game.game_dir), instanceId: cfg.instance_id });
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
      if (isWolfEngine(game.engine) || (isAdvEngine(game.engine) && game.engine !== 'TyranoScript')) {
        renderNoticePage(
          400,
          `此作品為桌面本機 ${game.engine} 遊戲`,
          `「${game.title}」為 ${game.engine} 桌面本機遊戲，無法於網頁瀏覽器直接串流執行；請於電腦端點擊「免轉區啟動」或遊戲資料夾內的 FapTool_免轉區啟動.bat 遊玩。`,
        );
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
    } else {
      res.setHeader('Cache-Control', 'no-cache');
    }
    res.sendFile(target);
  });
}
