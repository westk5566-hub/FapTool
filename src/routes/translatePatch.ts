/**
 * Translation execution, batch polish, patch/restore, locale emulator,
 * WOLF unpacker, local launch, and ZIP/JSON export routes.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Express, Request, Response } from 'express';
import JSZip from 'jszip';

import {
  collectAdvPatchFilesForZip,
  hasAdvBackup,
  isAdvEngine,
  needsAdvRepatch,
  patchAdvGame,
  restoreAdvGame,
} from '../lib/advParser';
import { getCachePath } from '../lib/cache';
import { type AppConfig, loadConfig, loadGameProfile, saveConfig } from '../lib/configManager';
import { applyTcFont, ensureNotoSansTc, resolveTcFontForAdv, restoreTcFont } from '../lib/fontManager';
import { detectEngine, extractRjCode, findWebRoot } from '../lib/library';
import {
  detectLocaleEmulator,
  installLocaleEmulator,
  launchGameWithLocaleEmulator,
  openWindowsRegionSettings,
} from '../lib/localeFixer';
import {
  installMenuHookPlugin,
  MENU_HOOK_PLUGIN_FILE,
  restoreMenuHookPlugin,
} from '../lib/menuHookPlugin';
import { installQolPlugin, restoreQolPlugin } from '../lib/qolPlugin';
import {
  detectRpgmEngine,
  extractPluginMenuStrings,
  findDataDir,
  hasBackupDir,
  patchGame,
  restoreDataDir,
} from '../lib/rpgmParser';
import { parseGlossaryText, polishExistingEntries, type StopSignal } from '../lib/translator';
import { inspectUnityWebGlGame } from '../lib/unityParser';
import {
  collectWolfPatchFilesForZip,
  hasWolfBackup,
  hasWolfPatchedFiles,
  isWolfEngine,
  patchWolfGame,
  restoreWolfGame,
} from '../lib/wolfParser';
import { detectWolfUnpackTool, unpackWolfGameArchives } from '../lib/wolfUnpacker';
import type { ServerContext } from '../server/context';

export function registerTranslateAndPatchRoutes(app: Express, ctx: ServerContext): void {
  app.get('/api/translate/status', (_req: Request, res: Response) => {
    res.json({
      active_game_dir: ctx.state.activeGameDir,
      running: ctx.state.running,
      done: ctx.state.done,
      total: ctx.state.total,
      failed_count: ctx.state.failedEntries.length,
      logs: ctx.state.logs.slice(-120),
    });
  });

  app.post('/api/translate/start', (req: Request, res: Response) => {
    try {
      if (ctx.state.running) {
        res.status(409).json({ error: '翻譯正在執行中' });
        return;
      }
      const body = ctx.sanitizePublicConfigPatch(req.body);
      const gameDir = ctx.validateTranslatableGameDir(body.game_dir);
      ctx.switchActiveGameIfNeeded(gameDir);
      saveConfig(ctx.configPath, body);
      const tCfg = ctx.buildTranslatorConfig(body);
      if (!ctx.hasUsableApiAuth(tCfg)) {
        res.status(400).json({ error: '請先輸入有效的主力 API Key 或備援 API Key' });
        return;
      }
      ctx.runTranslationTask(body);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/translate/retry_failed', (req: Request, res: Response) => {
    try {
      if (ctx.state.running) {
        res.status(409).json({ error: '翻譯正在執行中' });
        return;
      }
      const body = ctx.sanitizePublicConfigPatch(req.body);
      const gameDir = ctx.validateTranslatableGameDir(body.game_dir);
      ctx.switchActiveGameIfNeeded(gameDir);
      const lang = String(body.target_lang || '繁體中文').trim();
      const scanJs = body.scan_plugins_js !== undefined ? Boolean(body.scan_plugins_js) : true;

      const tCfg = ctx.buildTranslatorConfig(body);
      if (!ctx.hasUsableApiAuth(tCfg)) {
        res.status(400).json({ error: '請先輸入有效的主力 API Key 或備援 API Key' });
        return;
      }

      const { entries, cache } = ctx.summarizeGameProgress(gameDir, lang, scanJs);
      const missingEntries = entries.filter((e) => cache.get(e.text, lang) === null);
      if (missingEntries.length === 0) {
        res.status(400).json({ error: '此遊戲目前沒有未翻譯或失敗的句子' });
        return;
      }

      saveConfig(ctx.configPath, body);
      ctx.runTranslationTask(body, missingEntries);
      res.json({ ok: true, retrying: missingEntries.length });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/translate/stop', (_req: Request, res: Response) => {
    if (ctx.state.stopSignal) {
      ctx.state.stopSignal.stopped = true;
      ctx.appendLog('正在安全暫停（已完成批次已存入快取）...');
    }
    res.json({ ok: true });
  });

  app.post('/api/translate/polish_existing', (req: Request, res: Response) => {
    try {
      if (ctx.state.running) {
        res.status(409).json({ error: '翻譯正在執行中' });
        return;
      }
      const body = ctx.sanitizePublicConfigPatch(req.body);
      const gameDir = ctx.validateTranslatableGameDir(body.game_dir);
      ctx.switchActiveGameIfNeeded(gameDir);
      saveConfig(ctx.configPath, body);
      const tCfg = ctx.buildTranslatorConfig(body);
      if (!ctx.hasUsableApiAuth(tCfg, true)) {
        res.status(400).json({ error: '請先輸入有效的主力、潤色或備援 API Key' });
        return;
      }
      const scanJs = body.scan_plugins_js !== undefined ? Boolean(body.scan_plugins_js) : true;
      const entries = ctx.extractAnyEntries(gameDir, scanJs);
      ctx.state.running = true;
      ctx.state.done = 0;
      ctx.state.total = entries.length;
      const stopSignal: StopSignal = { stopped: false };
      ctx.state.stopSignal = stopSignal;
      ctx.appendLog(
        `開始批量潤色已翻譯劇情文本 (風格=${tCfg.styleName || '預設風格'} | 模型=${tCfg.polishModel || tCfg.model})...`,
      );

      void (async () => {
        const cache = ctx.getGameCache(gameDir);
        try {
          const cnt = await polishExistingEntries(
            entries,
            tCfg,
            cache,
            (done, total, src, dst) => {
              ctx.state.done = done;
              ctx.state.total = Math.max(1, total);
              ctx.appendLog(src ? `[潤色 ${done}/${total}] ${dst.replace(/\n/g, ' ').slice(0, 65)}` : dst);
            },
            stopSignal,
          );
          ctx.appendLog(`批量潤色完成！共更新 ${cnt} 句。`);
          const savedAfter = loadConfig(ctx.configPath);
          const autoPdf =
            body.auto_export_novel_pdf !== undefined
              ? Boolean(body.auto_export_novel_pdf)
              : savedAfter.auto_export_novel_pdf !== false;
          if (!stopSignal.stopped && cnt > 0 && autoPdf && ctx.isAdvTargetDir(gameDir)) {
            try {
              const pdfRes = await ctx.exportGameNovelPdf(gameDir, body);
              ctx.appendLog(
                `已自動更新遊戲資料夾內的小說 PDF：${pdfRes.fileName}（共 ${pdfRes.chapterCount} 章、${pdfRes.pageCount} 頁）`,
              );
            } catch (pdfErr) {
              ctx.appendLog(
                `自動更新小說 PDF 略過：${pdfErr instanceof Error ? pdfErr.message : String(pdfErr)}`,
              );
            }
          }
        } catch (err) {
          ctx.appendLog(`批量潤色錯誤：${String(err)}`);
        } finally {
          cache.flush();
          ctx.state.running = false;
        }
      })();

      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/translate/retranslate_all', (req: Request, res: Response) => {
    try {
      if (ctx.state.running) {
        res.status(409).json({ error: '翻譯正在執行中' });
        return;
      }
      const body = ctx.sanitizePublicConfigPatch(req.body);
      const gameDir = ctx.validateTranslatableGameDir(body.game_dir);
      ctx.switchActiveGameIfNeeded(gameDir);
      saveConfig(ctx.configPath, body);
      const tCfg = ctx.buildTranslatorConfig(body);
      if (!ctx.hasUsableApiAuth(tCfg)) {
        res.status(400).json({ error: '請先輸入有效的主力 API Key 或備援 API Key' });
        return;
      }
      const cachePath = getCachePath(gameDir);
      if (fs.existsSync(cachePath)) {
        const cache = ctx.getGameCache(gameDir);
        const cleared = cache.clearLanguage(tCfg.targetLang);
        cache.flush();
        ctx.appendLog(`已清空本遊戲 ${cleared} 筆舊快取，準備全部重新翻譯...`);
      }
      ctx.runTranslationTask(body);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/patch', async (req: Request, res: Response) => {
    try {
      if (ctx.state.running) {
        res.status(409).json({ error: '翻譯或潤色正在執行中，請等待完成或先點擊「暫停」後再寫回遊戲' });
        return;
      }
      const fromLibrary = Boolean(req.body?.from_library);
      const body = ctx.sanitizePublicConfigPatch(req.body);
      const gameDir = ctx.validateTranslatableGameDir(body.game_dir);
      const effectiveCfg: Record<string, unknown> = fromLibrary
        ? { ...loadConfig(ctx.configPath), ...loadGameProfile(gameDir), ...body, game_dir: gameDir }
        : body;
      if (!fromLibrary) {
        ctx.switchActiveGameIfNeeded(gameDir);
        saveConfig(ctx.configPath, body);
      }
      const lang = String(effectiveCfg.target_lang || '繁體中文').trim();
      const wrapW = Math.max(0, Number(effectiveCfg.wrap_width ?? 24));
      const autoFont = effectiveCfg.auto_replace_font !== false;
      const customFont = String(effectiveCfg.custom_font_path || '').trim();
      const scanJs = effectiveCfg.scan_plugins_js !== undefined ? Boolean(effectiveCfg.scan_plugins_js) : true;
      const installQol = effectiveCfg.install_qol_plugin !== false;

      const cache = ctx.getGameCache(gameDir);
      cache.flush();
      const pollutedBlocked = cache.sanitizePolluted(lang);
      const mapping = cache.getAllMap(lang);
      const isWolfDir = ctx.isWolfTargetDir(gameDir);
      const isAdvDir = !isWolfDir && ctx.isAdvTargetDir(gameDir);
      const isKiriKiriQolOnlyAllowed = isAdvDir && installQol && detectEngine(gameDir) === 'KiriKiri';
      if (Object.keys(mapping).length === 0 && !isKiriKiriQolOnlyAllowed) {
        res.status(400).json({ error: '本遊戲快取中尚無有效翻譯資料' });
        return;
      }

      if (ctx.isWolfTargetDir(gameDir)) {
        const leStatus = detectLocaleEmulator(ctx.toolsDir);
        const wolfStats = patchWolfGame(gameDir, mapping, {
          createBackup: true,
          targetLang: lang,
          managedLeProcPath: leStatus.le_proc_path || undefined,
        });
        ctx.invalidateGameEntryCache(gameDir);
        const summary = ctx.summarizeGameProgress(gameDir, lang, scanJs);
        ctx.library.registerGame(gameDir, {
          cachedCount: summary.translatedCount,
          hasBackup: true,
        });
        ctx.appendLog(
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

      if (ctx.isAdvTargetDir(gameDir)) {
        const leStatus = detectLocaleEmulator(ctx.toolsDir);
        const advProfile = loadGameProfile(gameDir);
        const advGlossary = parseGlossaryText(
          String(effectiveCfg.glossary_raw || advProfile.glossary_raw || ''),
        );
        const rawScale = Number(effectiveCfg.adv_font_scale ?? advProfile.adv_font_scale ?? 100);
        const advFontScale = Number.isFinite(rawScale)
          ? Math.max(75, Math.min(180, Math.round(rawScale)))
          : 100;
        const advEngine = detectEngine(gameDir);
        const tcFontPath =
          autoFont && advEngine === 'Artemis'
            ? await resolveTcFontForAdv(ctx.assetsDir, customFont)
            : '';
        const advStats = patchAdvGame(gameDir, mapping, {
          createBackup: true,
          applyLocaleFix: true,
          enableCgUnlock: installQol,
          managedLeProcPath: leStatus.le_proc_path || undefined,
          glossary: advGlossary,
          fontScalePct: advFontScale,
          tcFontPath: tcFontPath || undefined,
        });
        ctx.invalidateGameEntryCache(gameDir);
        const summary = ctx.summarizeGameProgress(gameDir, lang, scanJs);
        ctx.library.registerGame(gameDir, {
          cachedCount: summary.translatedCount,
          hasBackup: true,
        });
        const xp3Desc = advStats.xp3_patched_in_place?.length
          ? `（已原地寫入 ${advStats.xp3_patched_in_place.join(', ')}${advStats.patch_xp3 ? ` 並生成 ${advStats.patch_xp3}` : ''}，UTF-16LE BOM 編碼）`
          : advStats.patch_xp3
            ? `（已生成 ${advStats.patch_xp3}，UTF-16LE BOM 編碼）`
            : advStats.patch_pfs
              ? `（已無損生成遞增補丁封包 ${advStats.patch_pfs}，未改動原始 .pfs 封包）`
              : '';
        const artemisFixParts: string[] = [];
        if (advStats.artemis_system_ini_patched) artemisFixParts.push('system.ini UTF-8 編碼');
        if (advStats.artemis_fonts_replaced) artemisFixParts.push(`替換 ${advStats.artemis_fonts_replaced} 個繁體字型`);
        if (advStats.artemis_shiftjis_transcoded) artemisFixParts.push(`轉碼 ${advStats.artemis_shiftjis_transcoded} 個 Shift-JIS 系統檔`);
        const artemisFixDesc = artemisFixParts.length > 0 ? `；已修復亂碼（${artemisFixParts.join('、')}）` : '';
        const scaleDesc =
          advStats.font_scale_pct && advStats.font_scale_pct !== 100
            ? `；字體大小已調整為 ${advStats.font_scale_pct}%`
            : '';
        const cgDesc = advStats.cg_unlock_enabled
          ? `；已啟用 ${advStats.engine} 安全全開 CG／回想 (F8，偵測 ${advStats.cg_flags_detected || 0} 項旗標)`
          : '';
        ctx.appendLog(
          `ADV 寫回完成 [${advStats.engine}]：修改 ${advStats.files_modified} 個劇本檔，替換 ${advStats.strings_replaced} 處字串` +
            xp3Desc +
            artemisFixDesc +
            scaleDesc +
            (advStats.locale_fixed ? '；已自動套用商業作免轉區／繁體字型與術語表人名掛載' : '') +
            cgDesc +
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
          const fontPath = await ensureNotoSansTc(ctx.assetsDir, customFont);
          fontInfo = applyTcFont(gameDir, fontPath);
          ctx.appendLog(`已替換繁體字型：${JSON.stringify(fontInfo.replaced_files)}`);
        } catch (fontErr) {
          fontWarning = `字型替換略過：${fontErr instanceof Error ? fontErr.message : String(fontErr)}`;
          ctx.appendLog(fontWarning);
        }
      }

      let qolInfo: Record<string, unknown> = {};
      let qolWarning = '';
      if (installQol) {
        try {
          qolInfo = installQolPlugin(gameDir);
          ctx.appendLog(
            `已加入外掛：回想地圖=${String(qolInfo.recollection_map_id)}，` +
              `安全回想開關=${String(qolInfo.safe_switch_count)} 個（已排除 ${String(qolInfo.excluded_danger_switches)} 個自動/並列事件開關）`,
          );
        } catch (qolErr) {
          qolWarning = `外掛安裝略過（劇本譯文已成功寫回）：${qolErr instanceof Error ? qolErr.message : String(qolErr)}`;
          ctx.appendLog(qolWarning);
        }
      }

      let menuHookInfo: Record<string, unknown> = {};
      let menuHookWarning = '';
      if (scanJs) {
        try {
          const priorityMenuStrings = extractPluginMenuStrings(gameDir);
          menuHookInfo = installMenuHookPlugin(gameDir, mapping, priorityMenuStrings);
          ctx.appendLog(
            `已加入選單插件 (${MENU_HOOK_PLUGIN_FILE})：執行期攔截 ${String(menuHookInfo.entry_count)} 筆硬編碼選單譯文（未改動原插件程式碼）`,
          );
        } catch (menuErr) {
          menuHookWarning = `選單翻譯插件略過（劇本譯文已成功寫回）：${menuErr instanceof Error ? menuErr.message : String(menuErr)}`;
          ctx.appendLog(menuHookWarning);
        }
      }

      ctx.invalidateGameEntryCache(gameDir);
      const summary = ctx.summarizeGameProgress(gameDir, lang, scanJs);
      ctx.library.registerGame(gameDir, {
        cachedCount: summary.translatedCount,
        hasBackup: true,
      });
      ctx.appendLog(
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
      if (ctx.state.running) {
        res.status(409).json({ error: '翻譯或潤色正在執行中，請先暫停後再還原遊戲備份' });
        return;
      }
      const body = (req.body || {}) as Partial<AppConfig>;
      const gameDir = ctx.validateTranslatableGameDir(body.game_dir);
      ctx.switchActiveGameIfNeeded(gameDir);

      if (ctx.isWolfTargetDir(gameDir) || hasWolfBackup(gameDir)) {
        const wolfRes = restoreWolfGame(gameDir);
        ctx.invalidateGameEntryCache(gameDir);
        if (wolfRes.ok) {
          ctx.library.registerGame(gameDir, { hasBackup: false });
        }
        ctx.appendLog(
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

      if (ctx.isAdvTargetDir(gameDir) || hasAdvBackup(gameDir)) {
        const advRes = restoreAdvGame(gameDir);
        ctx.invalidateGameEntryCache(gameDir);
        if (advRes.ok) {
          ctx.library.registerGame(gameDir, { hasBackup: false });
        }
        ctx.appendLog(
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
      ctx.invalidateGameEntryCache(gameDir);
      if (ok) {
        ctx.library.registerGame(gameDir, { hasBackup: false });
      }
      ctx.appendLog(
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

  // ---- Locale Emulator ----
  app.get('/api/locale/status', (_req: Request, res: Response) => {
    res.json(detectLocaleEmulator(ctx.toolsDir));
  });

  app.post('/api/locale/setup', async (req: Request, res: Response) => {
    if (!ctx.isLocalAdmin(req)) {
      res.status(403).json({ error: '僅限本機主機安裝轉區元件，遠端裝置無法執行' });
      return;
    }
    try {
      const forceReinstall = Boolean((req.body as { force?: boolean } | undefined)?.force);
      const result = await installLocaleEmulator(ctx.toolsDir, fetch, { forceReinstall });
      ctx.appendLog(`已就緒 Locale Emulator 轉區元件 (${result.version})：${result.le_proc_path}`);
      res.json({ ...result, status: detectLocaleEmulator(ctx.toolsDir) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/locale/launch', async (req: Request, res: Response) => {
    if (!ctx.isLocalAdmin(req)) {
      res.status(403).json({ error: '僅限本機主機啟動桌面遊戲，遠端裝置無法執行' });
      return;
    }
    try {
      const rawDir = ctx.resolveGameDir(String(req.body?.game_dir || ''));
      if (!rawDir || !fs.existsSync(rawDir) || !fs.statSync(rawDir).isDirectory()) {
        res.status(404).json({ error: `找不到遊戲目錄：${rawDir || '(空白)'}` });
        return;
      }

      const autoPatch = Boolean(req.body?.auto_patch);
      const forceUnpatched = Boolean(req.body?.force_unpatched);
      const cfg = loadConfig(ctx.configPath);
      const profile = loadGameProfile(rawDir);
      const lang = String(profile.target_lang || cfg.target_lang || '繁體中文').trim();
      const wrapW = Math.max(0, Number(profile.wrap_width ?? cfg.wrap_width ?? 24));
      const scanJs = Boolean(profile.scan_plugins_js ?? cfg.scan_plugins_js ?? true);

      let mapping: Record<string, string> = {};
      let cachedCount = 0;
      if (fs.existsSync(getCachePath(rawDir))) {
        const cache = ctx.getGameCache(rawDir);
        cache.flush();
        cache.sanitizePolluted(lang);
        mapping = cache.getAllMap(lang);
        cachedCount = Object.keys(mapping).length;
      }

      const isWolf = ctx.isWolfTargetDir(rawDir);
      const isAdv = !isWolf && ctx.isAdvTargetDir(rawDir);
      const hasPatched = isWolf
        ? hasWolfPatchedFiles(rawDir)
        : isAdv
          ? hasAdvBackup(rawDir)
          : hasBackupDir(rawDir);
      const staleAdvPatch = isAdv && hasPatched && needsAdvRepatch(rawDir);

      let autoPatchedStats: Record<string, unknown> | null = null;
      if (!ctx.state.running && ((cachedCount > 0 && (autoPatch || staleAdvPatch)) || staleAdvPatch)) {
        const leStatus = detectLocaleEmulator(ctx.toolsDir);
        if (isWolf) {
          const wolfStats = patchWolfGame(rawDir, mapping, {
            createBackup: true,
            targetLang: lang,
            managedLeProcPath: leStatus.le_proc_path || undefined,
          });
          autoPatchedStats = wolfStats as unknown as Record<string, unknown>;
          ctx.appendLog(
            `啟動前自動寫回 WOLF 繁體補丁：修改 ${wolfStats.files_modified} 個檔案，替換 ${wolfStats.strings_replaced} 處字串`,
          );
        } else if (isAdv) {
          const advGlossary = parseGlossaryText(
            String(profile.glossary_raw || cfg.glossary_raw || ''),
          );
          const rawScale = Number(profile.adv_font_scale ?? cfg.adv_font_scale ?? 100);
          const advFontScale = Number.isFinite(rawScale)
            ? Math.max(75, Math.min(180, Math.round(rawScale)))
            : 100;
          const autoFont = cfg.auto_replace_font !== false;
          const customFont = String(cfg.custom_font_path || '').trim();
          const tcFontPath =
            autoFont && detectEngine(rawDir) === 'Artemis'
              ? await resolveTcFontForAdv(ctx.assetsDir, customFont)
              : '';
          const advStats = patchAdvGame(rawDir, mapping, {
            createBackup: true,
            applyLocaleFix: true,
            enableCgUnlock: cfg.install_qol_plugin !== false,
            managedLeProcPath: leStatus.le_proc_path || undefined,
            glossary: advGlossary,
            fontScalePct: advFontScale,
            tcFontPath: tcFontPath || undefined,
          });
          autoPatchedStats = advStats as unknown as Record<string, unknown>;
          const xp3Note = advStats.xp3_patched_in_place?.length
            ? `（原地更新 ${advStats.xp3_patched_in_place.join(', ')}${advStats.patch_xp3 ? ` + ${advStats.patch_xp3}` : ''}）`
            : advStats.patch_xp3
              ? `（已生成 ${advStats.patch_xp3}）`
              : advStats.patch_pfs
                ? `（已生成 ${advStats.patch_pfs}）`
                : '';
          ctx.appendLog(
            `${staleAdvPatch && !autoPatch ? `啟動前自動升級 ${advStats.engine} 繁體補丁格式` : '啟動前自動寫回 ADV 繁體補丁'} [${advStats.engine}]：修改 ${advStats.files_modified} 個劇本檔，替換 ${advStats.strings_replaced} 處字串${xp3Note}`,
          );
        } else {
          const rpgmStats = patchGame(rawDir, mapping, {
            createBackup: true,
            wrapWidth: wrapW,
            scanPluginsJs: scanJs,
          });
          autoPatchedStats = rpgmStats as unknown as Record<string, unknown>;
          ctx.appendLog(
            `啟動前自動寫回繁體補丁：修改 ${rpgmStats.files_modified} 個檔案，替換 ${rpgmStats.strings_replaced} 處字串`,
          );
        }
        ctx.invalidateGameEntryCache(rawDir);
        ctx.library.registerGame(rawDir, {
          cachedCount,
          hasBackup: true,
        });
      } else if (!hasPatched && cachedCount > 0 && !forceUnpatched) {
        const engine = detectEngine(rawDir);
        res.json({
          ok: false,
          unpatched_warning: true,
          cached_count: cachedCount,
          engine,
          translation_running: ctx.state.running,
        });
        return;
      }

      const launched = await launchGameWithLocaleEmulator(rawDir, ctx.toolsDir, { autoInstall: true });
      const modeDesc =
        launched.mode === 'direct_x64'
          ? `已啟動 64 位元原生 Unicode 遊戲：${launched.exe_name}`
          : launched.mode === 'locale_remulator'
            ? `已透過 Locale Remulator (CP932 / UTF-8 系統相容) 啟動遊戲：${launched.exe_name}`
            : `已透過日本區碼 (ja-JP / CP932) 啟動遊戲：${launched.exe_name}`;
      const jDesc = launched.used_ascii_junction ? '（已使用純英文路徑連結）' : '';
      ctx.appendLog(`${modeDesc}${jDesc}`);
      res.json({
        ...launched,
        ...(autoPatchedStats ? { auto_patched: true, patch_stats: autoPatchedStats } : {}),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/locale/open_region_settings', (req: Request, res: Response) => {
    if (!ctx.isLocalAdmin(req)) {
      res.status(403).json({ error: '僅限本機主機開啟 Windows 地區設定' });
      return;
    }
    try {
      res.json(openWindowsRegionSettings());
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- WOLF RPG Automatic Unpacker ----
  app.get('/api/wolf/unpack_status', (_req: Request, res: Response) => {
    res.json(detectWolfUnpackTool(ctx.toolsDir));
  });

  app.post('/api/wolf/unpack', async (req: Request, res: Response) => {
    if (!ctx.isLocalAdmin(req)) {
      res.status(403).json({ error: '僅限本機電腦執行 WOLF RPG 封包解包，遠端裝置無法執行' });
      return;
    }
    if (ctx.state.running) {
      res.status(409).json({ error: '翻譯或潤色正在執行中，請先暫停後再解包封包' });
      return;
    }
    try {
      const body = (req.body || {}) as {
        game_dir?: string;
        backup_archives?: boolean;
        archive_backup_only?: boolean;
      };
      const rawDir = ctx.resolveGameDir(String(body.game_dir || ''));
      if (!rawDir || !fs.existsSync(rawDir) || !fs.statSync(rawDir).isDirectory()) {
        res.status(404).json({ error: `找不到遊戲目錄：${rawDir || '(空白)'}` });
        return;
      }
      const result = await unpackWolfGameArchives(rawDir, ctx.toolsDir, {
        backupArchives: body.backup_archives !== false,
        archiveBackupOnly: Boolean(body.archive_backup_only),
        onLog: ctx.appendLog,
      });
      ctx.invalidateGameEntryCache(rawDir);
      res.json({
        ...result,
        tool_status: detectWolfUnpackTool(ctx.toolsDir),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/launch_game', (req: Request, res: Response) => {
    const body = (req.body || {}) as { game_dir?: string };
    const rawDir = ctx.resolveGameDir(String(body.game_dir || ''));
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
    const entry = ctx.library.registerGame(unityWebGl ? unityWebGl.rootDir : rawDir);
    ctx.state.lanEnabled = true;
    res.json({
      ok: true,
      web_play_url: `/play/${entry.id}/`,
    });
  });

  // ---- Export Patch ZIP & JSON ----
  app.get('/api/export_patch_zip', async (req: Request, res: Response) => {
    try {
      const cfg = loadConfig(ctx.configPath);
      const gameDir = ctx.resolveGameDir(String(req.query.game_dir || cfg.game_dir || ''));
      if (!gameDir) {
        res.status(400).json({ error: '未設定遊戲目錄' });
        return;
      }

      const zip = new JSZip();

      if (ctx.isWolfTargetDir(gameDir)) {
        for (const pf of collectWolfPatchFilesForZip(gameDir)) {
          zip.file(pf.relPath, fs.readFileSync(pf.filePath));
        }
      } else if (ctx.isAdvTargetDir(gameDir)) {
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
    const cfg = loadConfig(ctx.configPath);
    const gameDir = ctx.resolveGameDir(String(req.query.game_dir || cfg.game_dir || ''));
    if (!gameDir) {
      res.status(400).json({ error: '未設定遊戲目錄' });
      return;
    }
    const cachePath = getCachePath(gameDir);
    if (!fs.existsSync(cachePath)) {
      res.status(400).json({ error: '此遊戲尚無翻譯快取' });
      return;
    }
    const cache = ctx.getGameCache(gameDir);
    cache.flush();
    const mapping = cache.getAllMap(String(cfg.target_lang || '繁體中文'));
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="translations_export.json"');
    res.send(JSON.stringify(mapping, null, 2));
  });

  // ---- Export Translated Novel PDF Directly Into Game Folder ----
  app.post('/api/export_novel_pdf', async (req: Request, res: Response) => {
    try {
      const savedCfg = loadConfig(ctx.configPath);
      const fromLibrary = Boolean(req.body?.from_library);
      const body = ctx.sanitizePublicConfigPatch(req.body);
      const gameDir = ctx.validateTranslatableGameDir(body.game_dir || savedCfg.game_dir);
      if (!fromLibrary && body.game_dir) {
        saveConfig(ctx.configPath, body);
      }
      const pdfRes = await ctx.exportGameNovelPdf(gameDir, fromLibrary ? { game_dir: gameDir } : body);
      ctx.appendLog(
        `已整理並輸出小說 PDF 至遊戲資料夾：${pdfRes.pdfPath}（共 ${pdfRes.chapterCount} 章、${pdfRes.pageCount} 頁、${pdfRes.charCount.toLocaleString()} 字）`,
      );
      res.json({
        ok: true,
        pdf_path: pdfRes.pdfPath,
        file_name: pdfRes.fileName,
        game_title: pdfRes.gameTitle,
        engine: pdfRes.engine,
        chapter_count: pdfRes.chapterCount,
        line_count: pdfRes.lineCount,
        translated_line_count: pdfRes.translatedLineCount,
        char_count: pdfRes.charCount,
        page_count: pdfRes.pageCount,
        bytes_written: pdfRes.bytesWritten,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/export_novel_pdf', async (req: Request, res: Response) => {
    try {
      const cfg = loadConfig(ctx.configPath);
      const gameDir = ctx.validateTranslatableGameDir(String(req.query.game_dir || cfg.game_dir || ''));
      const pdfRes = await ctx.exportGameNovelPdf(gameDir);
      const asciiFallback = 'novel_tc.pdf';
      const encodedName = encodeURIComponent(pdfRes.fileName);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `${req.query.inline === '1' ? 'inline' : 'attachment'}; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`,
      );
      res.send(fs.readFileSync(pdfRes.pdfPath));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}
