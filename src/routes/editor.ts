/**
 * Paginated Proofread Editor routes: fast cached search/pagination, manual save, and single-row AI polish.
 */

import fs from 'node:fs';
import type { Express, Request, Response } from 'express';
import { getCachePath, resolveStageViews } from '../lib/cache';
import { loadConfig } from '../lib/configManager';
import { type ControlCodeMode, protectControlCodes } from '../lib/controlCodes';
import type { TextEntry } from '../lib/rpgmParser';
import { polishSingleWithAi } from '../lib/translator';
import type { ServerContext } from '../server/context';

const HAS_POSSIBLE_CTRL_CODE_RE = /[\\[%]/;

function matchesEditorQuery(text: string, normQuery: string, mode: ControlCodeMode = 'rpgm'): boolean {
  if (!normQuery) return true;
  if (!text) return false;
  const rawNorm = text.normalize('NFKC').toLowerCase();
  if (rawNorm.includes(normQuery)) return true;
  if (!HAS_POSSIBLE_CTRL_CODE_RE.test(text)) return false;
  const stripped = protectControlCodes(text, mode)
    .masked.replace(/__TAG_\d+__/g, '')
    .normalize('NFKC')
    .toLowerCase();
  return stripped.includes(normQuery);
}

export function registerEditorRoutes(app: Express, ctx: ServerContext): void {
  app.get('/api/editor/search', (req: Request, res: Response) => {
    const q = String(req.query.q || '').trim().normalize('NFKC').toLowerCase();
    const filter = String(req.query.filter || (req.query.only_failed === '1' ? 'untranslated' : 'all'));
    const rawPageSize = Number(req.query.page_size ?? req.query.limit ?? 100);
    const pageSize = Number.isFinite(rawPageSize) ? Math.min(500, Math.max(20, Math.floor(rawPageSize))) : 100;
    const rawPage = Number(req.query.page ?? 1);
    const requestedPage = Number.isFinite(rawPage) ? Math.max(1, Math.floor(rawPage)) : 1;

    const cfg = loadConfig(ctx.configPath);
    const rawGameDir = String(req.query.game_dir || cfg.game_dir || '');
    const gameDir = ctx.resolveGameDir(rawGameDir);

    if (!gameDir || !fs.existsSync(gameDir)) {
      res.json({
        rows: [],
        matched_count: 0,
        total_count: 0,
        translated_count: 0,
        untranslated_count: 0,
        failed_in_db: 0,
        page: 1,
        page_size: pageSize,
        total_pages: 1,
      });
      return;
    }

    const lang = String(req.query.target_lang || cfg.target_lang || '繁體中文').trim();
    const scanJs = cfg.scan_plugins_js !== undefined ? Boolean(cfg.scan_plugins_js) : true;
    const cachePath = getCachePath(gameDir);
    const cache = ctx.getGameCache(gameDir);
    if (fs.existsSync(cachePath)) {
      cache.sanitizePolluted(lang);
    }

    const editorCodeMode: ControlCodeMode = ctx.isWolfTargetDir(gameDir)
      ? 'wolf'
      : ctx.isAdvTargetDir(gameDir)
        ? 'adv'
        : 'rpgm';

    let entries: TextEntry[] = [];
    try {
      entries = ctx.extractAnyEntries(gameDir, scanJs);
    } catch {
      entries = [];
    }

    let translatedCount = 0;
    let untranslatedCount = 0;
    let failedCount = 0;

    interface CandidateItem {
      entry: TextEntry;
      rec: ReturnType<typeof cache.getRecord>;
      validDst: string | null;
      status: 'translated' | 'untranslated' | 'failed';
      rank: number;
    }

    const filtered: CandidateItem[] = [];

    for (const e of entries) {
      const rec = cache.getRecord(e.text, lang);
      const validDst = rec ? cache.get(e.text, lang) : null;
      let status: 'translated' | 'untranslated' | 'failed';
      let rank: number;

      if (validDst !== null && rec) {
        translatedCount++;
        status = 'translated';
        rank = 2;
      } else if (rec && rec.model === '__FAILED__') {
        failedCount++;
        untranslatedCount++;
        status = 'failed';
        rank = 0;
      } else {
        untranslatedCount++;
        status = 'untranslated';
        rank = 1;
      }

      const isUntranslated = status !== 'translated';
      const isFailed = status === 'failed';
      if (filter === 'untranslated' && !isUntranslated) continue;
      if (filter === 'failed' && !isFailed) continue;
      if (filter === 'translated' && isUntranslated) continue;

      if (q) {
        const dstText = validDst ?? '';
        let hit =
          matchesEditorQuery(e.text, q, editorCodeMode) ||
          (dstText.length > 0 && matchesEditorQuery(dstText, q, editorCodeMode));
        if (!hit && rec) {
          const stages = resolveStageViews(rec);
          hit = Boolean(
            (stages.mainTranslation && matchesEditorQuery(stages.mainTranslation, q, editorCodeMode)) ||
              (stages.polishTranslation && matchesEditorQuery(stages.polishTranslation, q, editorCodeMode)) ||
              (stages.fallbackTranslation && matchesEditorQuery(stages.fallbackTranslation, q, editorCodeMode)),
          );
        }
        if (!hit) continue;
      }

      filtered.push({ entry: e, rec, validDst, status, rank });
    }

    // Sort failed first, then untranslated, then translated (stable within each status)
    filtered.sort((a, b) => a.rank - b.rank);

    const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
    const safePage = Math.min(requestedPage, totalPages);
    const offset = (safePage - 1) * pageSize;

    // Resolve full stage views & build output payloads ONLY for the requested page slice
    const pageRows = filtered.slice(offset, offset + pageSize).map((item) => {
      const { entry: e, rec, validDst, status } = item;
      if (status === 'translated' && validDst !== null && rec) {
        const stages = resolveStageViews(rec);
        return {
          src: e.text,
          dst: validDst,
          model: rec.model,
          category: e.category,
          status: 'translated' as const,
          is_failed: false,
          is_untranslated: false,
          fail_reason: '',
          main_translation: stages.mainTranslation,
          main_model: stages.mainModel,
          polish_translation: stages.polishTranslation,
          polish_model: stages.polishModel,
          fallback_translation: stages.fallbackTranslation,
          fallback_model: stages.fallbackModel,
          final_source: stages.finalSource,
        };
      }
      if (status === 'failed' && rec) {
        const stages = resolveStageViews(rec);
        return {
          src: e.text,
          dst: '',
          model: '__FAILED__',
          category: e.category,
          status: 'failed' as const,
          is_failed: true,
          is_untranslated: true,
          fail_reason: rec.failReason || '翻譯失敗或遭防汙染攔截',
          main_translation: stages.mainTranslation,
          main_model: stages.mainModel,
          polish_translation: stages.polishTranslation,
          polish_model: stages.polishModel,
          fallback_translation: stages.fallbackTranslation,
          fallback_model: stages.fallbackModel,
          final_source: '',
        };
      }
      return {
        src: e.text,
        dst: '',
        model: '',
        category: e.category,
        status: 'untranslated' as const,
        is_failed: false,
        is_untranslated: true,
        fail_reason: '尚未翻譯',
        main_translation: '',
        main_model: '',
        polish_translation: '',
        polish_model: '',
        fallback_translation: '',
        fallback_model: '',
        final_source: '',
      };
    });

    res.json({
      rows: pageRows,
      matched_count: filtered.length,
      total_count: entries.length,
      translated_count: translatedCount,
      untranslated_count: untranslatedCount,
      failed_in_db: failedCount,
      page: safePage,
      page_size: pageSize,
      total_pages: totalPages,
      offset,
    });
  });

  app.post('/api/editor/save', (req: Request, res: Response) => {
    try {
      const cfg = loadConfig(ctx.configPath);
      const gameDir = ctx.resolveGameDir(String(req.body?.game_dir || cfg.game_dir || ''));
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
      const cache = ctx.getGameCache(gameDir);
      cache.set(
        src,
        lang,
        dst,
        'manual_edit',
        undefined,
        { finalSource: 'manual' },
        { preserveStages: true },
      );
      cache.flush();
      const updatedRec = cache.getRecord(src, lang);
      const stages = resolveStageViews(updatedRec);
      res.json({
        ok: true,
        dst,
        model: 'manual_edit',
        final_source: stages.finalSource || 'manual',
        main_translation: stages.mainTranslation,
        main_model: stages.mainModel,
        polish_translation: stages.polishTranslation,
        polish_model: stages.polishModel,
        fallback_translation: stages.fallbackTranslation,
        fallback_model: stages.fallbackModel,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/editor/ai_polish', async (req: Request, res: Response) => {
    try {
      const cfg = loadConfig(ctx.configPath);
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
      const tCfg = ctx.buildTranslatorConfig({ ...cfg, active_style_id: activeStyleId, target_lang: targetLang });
      if (!ctx.hasUsableApiAuth(tCfg, true)) {
        res.status(400).json({ error: '請先輸入有效的主力、潤色或備援 API Key' });
        return;
      }
      const polished = await polishSingleWithAi(src, dst.trim() ? dst : src, tCfg);
      const effectivePolishModel = (tCfg.polishModel || tCfg.model || 'ai_polish').trim();
      const gameDir = ctx.resolveGameDir(String(req.body?.game_dir || cfg.game_dir || ''));
      let stagePayload = {
        main_translation: '',
        main_model: '',
        polish_translation: polished,
        polish_model: effectivePolishModel,
        fallback_translation: '',
        fallback_model: '',
        final_source: 'polish',
      };
      if (gameDir) {
        const cache = ctx.getGameCache(gameDir);
        cache.set(
          src,
          tCfg.targetLang,
          polished,
          'ai_polish',
          undefined,
          { polishTranslation: polished, polishModel: effectivePolishModel, finalSource: 'polish' },
          { preserveStages: true },
        );
        cache.flush();
        const updatedRec = cache.getRecord(src, tCfg.targetLang);
        const stages = resolveStageViews(updatedRec);
        stagePayload = {
          main_translation: stages.mainTranslation,
          main_model: stages.mainModel,
          polish_translation: stages.polishTranslation || polished,
          polish_model: stages.polishModel || effectivePolishModel,
          fallback_translation: stages.fallbackTranslation,
          fallback_model: stages.fallbackModel,
          final_source: stages.finalSource || 'polish',
        };
      }
      res.json({
        polished,
        style_id: tCfg.styleId,
        style_name: tCfg.styleName,
        ...stagePayload,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/editor/batch_reset', (req: Request, res: Response) => {
    try {
      const cfg = loadConfig(ctx.configPath);
      const gameDir = ctx.resolveGameDir(String(req.body?.game_dir || cfg.game_dir || ''));
      const lang = String(req.body?.target_lang || cfg.target_lang || '繁體中文').trim();
      const rawSrcs: unknown[] = Array.isArray(req.body?.srcs) ? req.body.srcs : [];
      const srcs: string[] = Array.from(
        new Set<string>(rawSrcs.map((s) => (typeof s === 'string' ? s : '')).filter((s) => s.length > 0)),
      ).slice(0, 500);
      if (!gameDir) {
        res.status(400).json({ error: '缺少遊戲目錄' });
        return;
      }
      if (srcs.length === 0) {
        res.status(400).json({ error: '請先勾選至少一筆文本' });
        return;
      }
      const cache = ctx.getGameCache(gameDir);
      const resetCount = cache.deleteMany(srcs, lang);
      cache.flush();
      res.json({ ok: true, requested: srcs.length, reset_count: resetCount });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/editor/batch_polish', async (req: Request, res: Response) => {
    try {
      const cfg = loadConfig(ctx.configPath);
      const gameDir = ctx.resolveGameDir(String(req.body?.game_dir || cfg.game_dir || ''));
      const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
      const items = rawItems
        .map((it: unknown) => {
          const obj = (it && typeof it === 'object' ? it : {}) as { src?: unknown; dst?: unknown };
          return {
            src: typeof obj.src === 'string' ? obj.src : '',
            dst: typeof obj.dst === 'string' ? obj.dst : '',
          };
        })
        .filter((it: { src: string; dst: string }) => it.src.trim().length > 0)
        .slice(0, 30);

      if (items.length === 0) {
        res.status(400).json({ error: '請先勾選要潤色的文本（單次最多 30 筆）' });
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
      const tCfg = ctx.buildTranslatorConfig({ ...cfg, active_style_id: activeStyleId, target_lang: targetLang });
      if (!ctx.hasUsableApiAuth(tCfg, true)) {
        res.status(400).json({ error: '請先設定有效的 API 金鑰或本機 Ollama' });
        return;
      }

      const cache = gameDir ? ctx.getGameCache(gameDir) : null;
      const results: Array<{ src: string; polished: string }> = [];
      const errors: string[] = [];
      let cursor = 0;
      const workerCount = Math.min(4, items.length);

      const workers = Array.from({ length: workerCount }, async () => {
        while (cursor < items.length) {
          const idx = cursor++;
          const item = items[idx];
          try {
            const polished = await polishSingleWithAi(item.src, item.dst || item.src, tCfg);
            const effectivePolishModel = (tCfg.polishModel || tCfg.model || 'ai_polish').trim();
            if (cache) {
              cache.set(
                item.src,
                tCfg.targetLang,
                polished,
                'ai_polish',
                undefined,
                { polishTranslation: polished, polishModel: effectivePolishModel, finalSource: 'polish' },
                { preserveStages: true },
              );
            }
            results.push({ src: item.src, polished });
          } catch (e) {
            errors.push(e instanceof Error ? e.message : String(e));
          }
        }
      });

      await Promise.all(workers);
      if (cache) cache.flush();

      res.json({
        ok: true,
        polished_count: results.length,
        failed_count: errors.length,
        style_name: tCfg.styleName,
        results,
        errors: errors.slice(0, 5),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}
