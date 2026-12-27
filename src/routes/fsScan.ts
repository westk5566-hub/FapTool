/**
 * High-speed filesystem browsing, drag-and-drop executable/folder resolution,
 * game scanning, cost estimation, R18 preview, and AI glossary generation routes.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Express, Request, Response } from 'express';

import { extractAdvTerms, inspectAdvGame, needsAdvRepatch } from '../lib/advParser';
import { type AppConfig, loadConfig, loadGameProfile, saveConfig, saveGameProfile } from '../lib/configManager';
import {
  fastBrowseDirectory,
  invalidateBrowseCache,
  resolveDroppedGameTarget,
  type DropResolveInput,
} from '../lib/fastScanner';
import {
  detectLocaleEmulator,
  detectMojibakeFilenames,
  detectPeArchitecture,
  findNonShiftJisChars,
  findPrimaryGameExe,
  LOCALE_LAUNCHER_BAT_NAME,
} from '../lib/localeFixer';
import { estimateCostAndTime } from '../lib/pricing';
import { detectRpgmEngine, extractDatabaseTerms, findDataDir } from '../lib/rpgmParser';
import { listWindowsDrives } from '../lib/runtimePaths';
import { generateGlossaryWithAi, previewR18Samples } from '../lib/translator';
import { isUnityWebGlDir } from '../lib/unityParser';
import { extractWolfTerms, inspectWolfGame } from '../lib/wolfParser';
import { detectWolfUnpackTool, unpackWolfGameArchives } from '../lib/wolfUnpacker';
import { openNativeExePicker, type ServerContext } from '../server/context';

export function registerFsAndScanRoutes(app: Express, ctx: ServerContext): void {
  // Single-pass async directory browse with 15s TTL cache (drastically faster search & navigation)
  app.get('/api/fs/browse', async (req: Request, res: Response) => {
    try {
      const rawDir = String(req.query.dir || '').trim();
      const q = String(req.query.q || '').trim().normalize('NFKC').toLowerCase();
      const forceRefresh = String(req.query.refresh || '') === '1';
      const defaultStartDir =
        process.platform === 'win32' && ctx.paths.mode !== 'workspace'
          ? os.homedir()
          : ctx.paths.appRoot;
      const targetDir = rawDir ? ctx.resolveGameDir(rawDir) : defaultStartDir;

      if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
        res.status(400).json({ error: `找不到目錄：${targetDir}` });
        return;
      }

      const parent = path.dirname(targetDir);
      const hasParent = parent !== targetDir;
      const drives = listWindowsDrives();

      const browsed = await fastBrowseDirectory(targetDir, {
        demoGameDir: ctx.demoGameDir,
        appRoot: ctx.paths.appRoot,
        maxDepth: 3,
        forceRefresh,
      });

      const subdirs = q
        ? browsed.subdirs.filter(
            (s) =>
              s.name.normalize('NFKC').toLowerCase().includes(q) ||
              s.path.normalize('NFKC').toLowerCase().includes(q),
          )
        : browsed.subdirs;

      const detectedGames = q
        ? browsed.detectedGames.filter(
            (g) =>
              g.name.normalize('NFKC').toLowerCase().includes(q) ||
              g.path.normalize('NFKC').toLowerCase().includes(q) ||
              g.engine.toLowerCase().includes(q),
          )
        : browsed.detectedGames;

      res.json({
        current_dir: targetDir,
        parent_dir: hasParent ? parent : '',
        drives,
        platform: process.platform,
        current_is_rpgm: browsed.currentIsGame,
        current_engine: browsed.currentEngine,
        subdirs: subdirs.slice(0, 120),
        detected_games: detectedGames,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Resolve dragged-and-dropped game executable (.exe / .bat / index.html / .rpgproject) or folder -> game root dir
  app.post('/api/fs/resolve_drop', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as DropResolveInput;
      const cfg = loadConfig(ctx.configPath);
      const extraRoots: string[] = [];
      if (cfg.game_dir) {
        const cur = ctx.resolveGameDir(cfg.game_dir);
        if (cur) {
          extraRoots.push(cur, path.dirname(cur));
        }
      }
      if (ctx.state.activeGameDir) {
        extraRoots.push(ctx.state.activeGameDir, path.dirname(ctx.state.activeGameDir));
      }
      for (const g of ctx.library.listGames()) {
        if (g.game_dir) {
          extraRoots.push(path.dirname(g.game_dir));
        }
      }

      const result = await resolveDroppedGameTarget(body, {
        appRoot: ctx.paths.appRoot,
        extraRoots,
        timeoutMs: 2600,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Native OS executable picker (Windows/macOS local desktop host fallback when browser hides dropped file path)
  app.post('/api/browse_exe', async (req: Request, res: Response) => {
    if (!ctx.isLocalAdmin(req)) {
      res.status(403).json({ error: '僅限本機主機開啟系統選檔視窗' });
      return;
    }
    const picked = await openNativeExePicker();
    if (picked.unsupported) {
      res.json({ ok: false, unsupported: true, path: '', resolved_dir: '' });
      return;
    }
    if (picked.cancelled || !picked.path) {
      res.json({ ok: false, cancelled: true, path: '', resolved_dir: '' });
      return;
    }
    const resolvedDir = ctx.resolveGameDir(picked.path);
    res.json({
      ok: true,
      path: picked.path,
      resolved_dir: resolvedDir,
    });
  });

  app.post('/api/browse_dir', (_req: Request, res: Response) => {
    res.json({
      path: './demo_game',
    });
  });

  app.post('/api/scan', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as Partial<AppConfig> & {
        auto_unpack_wolf?: boolean;
        force_refresh?: boolean;
      };
      const gameDir = ctx.resolveGameDir(String(body.game_dir || ''));
      if (!gameDir) {
        res.status(400).json({ error: '請先輸入遊戲目錄路徑、拖入遊戲執行檔，或點擊「掃描」瀏覽目錄' });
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
        (wolfInfo.unpackedDataRequired || wolfInfo.hasProtectedDatFiles) &&
        body.auto_unpack_wolf !== false &&
        process.platform === 'win32'
      ) {
        try {
          if (wolfInfo.unpackedDataRequired) {
            ctx.appendLog(
              `偵測到未解包 WOLF RPG 封包 (${wolfInfo.wolfArchives.map((p) => path.basename(p)).join(', ')})，正在自動解包至 Data/...`,
            );
          } else {
            ctx.appendLog('偵測到 WolfPro 保護的 BasicData 資料檔，正在自動解除保護...');
          }
          const unpackRes = await unpackWolfGameArchives(gameDir, ctx.toolsDir, {
            backupArchives: true,
            onLog: ctx.appendLog,
          });
          wolfAutoUnpacked = Boolean(unpackRes.ok && !unpackRes.already_unpacked);
          wolfUnpackTool = unpackRes.tool_used || '';
          wolfArchivedBackups = unpackRes.archived_backups || [];
          wolfInfo = inspectWolfGame(gameDir) || wolfInfo;
          ctx.invalidateGameEntryCache(gameDir);
        } catch (uErr) {
          wolfUnpackError = uErr instanceof Error ? uErr.message : String(uErr);
          ctx.appendLog(`WOLF RPG 自動解包未完成：${wolfUnpackError}`);
        }
      }

      const gameChanged = ctx.switchActiveGameIfNeeded(gameDir);
      const profile = loadGameProfile(gameDir);
      const lang = String(profile.target_lang || body.target_lang || '繁體中文').trim();
      const scanJs = Boolean(
        profile.scan_plugins_js !== undefined
          ? profile.scan_plugins_js
          : gameChanged
            ? true
            : (body.scan_plugins_js ?? true),
      );
      const dataDir = wolfInfo
        ? wolfInfo.dataDir
        : advInfo
          ? advInfo.webRoot || advInfo.rootDir
          : findDataDir(gameDir);
      const engine = wolfInfo ? wolfInfo.engine : advInfo ? advInfo.engine : rpgmEngine;
      const summary = ctx.summarizeGameProgress(gameDir, lang, scanJs, Boolean(body.force_refresh));

      const r18Cnt = summary.entries.filter((e) => e.category === 'r18').length;
      const dlgCnt = summary.entries.filter((e) => e.category === 'dialogue').length;
      const uiCnt = summary.entries.filter((e) => e.category === 'ui').length;
      const totalChars = summary.entries.reduce((sum, e) => sum + e.text.length, 0);
      const hasBak = ctx.hasAnyBackup(gameDir);

      ctx.library.registerGame(gameDir, {
        cachedCount: summary.translatedCount,
        hasBackup: hasBak,
      });
      invalidateBrowseCache(gameDir);

      const isolatedProfile: Partial<AppConfig> = {
        glossary_raw: profile.glossary_raw ?? (gameChanged ? '' : (body.glossary_raw ?? '')),
        target_lang: lang,
        wrap_width: profile.wrap_width ?? Number(body.wrap_width ?? 24),
        scan_plugins_js: scanJs,
      };

      const needsLocaleInfo = Boolean(
        wolfInfo || (advInfo && (advInfo.engine === 'KiriKiri' || advInfo.engine === 'Artemis')),
      );
      const primaryExe = needsLocaleInfo ? findPrimaryGameExe(gameDir) : null;
      const leStatus = needsLocaleInfo ? detectLocaleEmulator(ctx.toolsDir) : null;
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
      const artemisDiag =
        advInfo && advInfo.engine === 'Artemis' && (advInfo.pfsFiles?.length || 0) > 0
          ? (() => {
              const fmts = Object.entries(advInfo.pfsScriptFormats || {})
                .map(([ext, cnt]) => `${ext}×${cnt}`)
                .join(', ');
              const vers = (advInfo.pfsArchiveVersions || []).join('/') || advInfo.pfsFormat || 'pf8';
              if (fmts) return ` | PFS(${vers}) 內含劇本：${fmts}`;
              const topExts = (advInfo.pfsTopExtensions || [])
                .slice(0, 6)
                .map((x) => `${x.ext}×${x.count}`)
                .join(', ');
              return ` | PFS(${vers}) 共 ${advInfo.pfsTotalFiles || 0} 檔${topExts ? ` [${topExts}]` : ''}`;
            })()
          : '';
      ctx.appendLog(
        `掃描完成 [${engine}]：${path.basename(gameDir)} | 總計 ${summary.entries.length} 句 (${totalChars.toLocaleString()} 字) | ` +
          `已譯 ${summary.translatedCount} / 未譯 ${summary.untranslatedCount} (含失敗 ${summary.failedCount})${cleanedNote}${encWarn}${artemisDiag}`,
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
                pfs_count: advInfo.pfsFiles?.length || 0,
                pfs_files: (advInfo.pfsFiles || []).map((p) => path.basename(p)),
                pfs_script_count: advInfo.pfsScriptCount || 0,
                pfs_total_files: advInfo.pfsTotalFiles || 0,
                pfs_archive_versions: advInfo.pfsArchiveVersions || [],
                pfs_script_formats: advInfo.pfsScriptFormats || {},
                pfs_top_extensions: advInfo.pfsTopExtensions || [],
                patch_pfs_exists: Boolean(advInfo.patchPfsExists),
                unpacked_rpy_required: Boolean(advInfo.unpackedRpyRequired),
                patch_xp3_exists: advInfo.patchXp3Exists,
                needs_repatch: needsAdvRepatch(gameDir),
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
                unpack_tool_status: detectWolfUnpackTool(ctx.toolsDir),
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
                non_sjis_path_chars: findNonShiftJisChars(primaryExe || gameDir),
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
        needs_repatch: advInfo ? needsAdvRepatch(gameDir) : false,
        game_profile: isolatedProfile,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/estimate', (req: Request, res: Response) => {
    try {
      const body = ctx.sanitizePublicConfigPatch(req.body);
      const gameDir = ctx.validateTranslatableGameDir(body.game_dir);
      ctx.switchActiveGameIfNeeded(gameDir);
      saveConfig(ctx.configPath, body);
      const scanJs = body.scan_plugins_js !== undefined ? Boolean(body.scan_plugins_js) : true;
      const entries = ctx.extractAnyEntries(gameDir, scanJs);
      const tCfg = ctx.buildTranslatorConfig(body);
      const cache = ctx.getGameCache(gameDir);
      const est = estimateCostAndTime(entries, cache, tCfg);
      res.json(est);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/preview_r18', async (req: Request, res: Response) => {
    try {
      const body = ctx.sanitizePublicConfigPatch(req.body);
      const gameDir = ctx.validateTranslatableGameDir(body.game_dir);
      ctx.switchActiveGameIfNeeded(gameDir);
      saveConfig(ctx.configPath, body);
      const scanJs = body.scan_plugins_js !== undefined ? Boolean(body.scan_plugins_js) : true;
      const entries = ctx.extractAnyEntries(gameDir, scanJs);
      const tCfg = ctx.buildTranslatorConfig(body);
      if (!ctx.hasUsableApiAuth(tCfg)) {
        res.status(400).json({ error: '請先輸入有效的主力 API Key 或備援 API Key' });
        return;
      }
      const samples = await previewR18Samples(entries, tCfg, 3);
      res.json({ samples, style_id: tCfg.styleId, style_name: tCfg.styleName });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/glossary/auto_generate', async (req: Request, res: Response) => {
    try {
      const body = ctx.sanitizePublicConfigPatch(req.body);
      const gameDir = ctx.validateTranslatableGameDir(body.game_dir);
      ctx.switchActiveGameIfNeeded(gameDir);
      saveConfig(ctx.configPath, body);
      const tCfg = ctx.buildTranslatorConfig(body);
      if (!ctx.hasUsableApiAuth(tCfg)) {
        res.status(400).json({ error: '請先輸入有效的主力 API Key 或備援 API Key' });
        return;
      }
      const terms = ctx.isWolfTargetDir(gameDir)
        ? extractWolfTerms(gameDir, 300)
        : ctx.isAdvTargetDir(gameDir)
          ? extractAdvTerms(gameDir, 300)
          : extractDatabaseTerms(gameDir, 300);
      if (terms.length === 0) {
        res.json({ glossary: '' });
        return;
      }
      const glossaryText = await generateGlossaryWithAi(terms, tCfg);
      fs.writeFileSync(path.join(gameDir, 'glossary.txt'), glossaryText, 'utf8');
      saveGameProfile(gameDir, { ...body, glossary_raw: glossaryText });
      ctx.appendLog('AI 術語表生成完成！');
      res.json({ glossary: glossaryText });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}
