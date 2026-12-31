/**
 * Local AI Repair Agent REST & SSE Streaming Routes.
 *
 * Security Boundaries:
 * - `POST /api/games/:gid/incidents` is open to authenticated Play Shell sessions (both local PC
 *   and paired remote mobile devices) strictly to enqueue diagnostic/error snapshots. It never
 *   exposes local filesystem paths, API keys, or triggers file writes.
 * - All `/api/agent/*` routes strictly require `ctx.isLocalAdmin(req)` (enforced both by the
 *   global firewall in `server.ts` and an explicit route guard here).
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Express, NextFunction, Request, Response } from 'express';

import { patchAdvGame } from '../lib/advParser';
import { loadConfig, loadGameProfile, saveConfig } from '../lib/configManager';
import { resolveTcFontForAdv } from '../lib/fontManager';
import { detectEngine } from '../lib/library';
import { detectLocaleEmulator } from '../lib/localeFixer';
import { installMenuHookPlugin } from '../lib/menuHookPlugin';
import {
  type RepairIncident,
  resolveAgentEndpoint,
  runRepairAgentSession,
} from '../lib/repairAgent';
import {
  applyRepairProposal,
  listRepairSnapshots,
  type RepairProposal,
  rollbackRepairSnapshot,
  runStaticIssuePreScan,
} from '../lib/repairSandbox';
import { extractPluginMenuStrings, patchGame } from '../lib/rpgmParser';
import { parseGlossaryText, type StopSignal } from '../lib/translator';
import { APP_VERSION } from '../lib/updater';
import { patchWolfGame } from '../lib/wolfParser';
import type { ServerContext } from '../server/context';

export function registerRepairAgentRoutes(app: Express, ctx: ServerContext): void {
  let activeAgentStopSignal: StopSignal | null = null;
  let activeAgentRunning = false;

  // 1. Play Shell -> Incident Queue (allowed from both local Play Shell & authenticated remote mobile Play Shell)
  app.post(
    '/api/games/:gid/incidents',
    ctx.requireMobileAuth('json'),
    ctx.requireLanEnabled('json'),
    (req: Request, res: Response) => {
      try {
        const gid = String(req.params.gid || '').trim();
        const game = gid ? ctx.library.getGame(gid) : null;
        if (!game || !fs.existsSync(game.game_dir)) {
          res.status(404).json({ error: '找不到指定的書庫遊戲' });
          return;
        }
        const isLocal = ctx.isLocalAdmin(req);
        const errorTitle = String(req.body?.error_title || '遊戲執行期診斷回報').trim();
        const errorReport = String(req.body?.error_report || '').trim();
        const untranslatedSamples = Array.isArray(req.body?.untranslated_samples)
          ? (req.body.untranslated_samples as unknown[]).map((s) => String(s || ''))
          : [];

        if (!errorReport && untranslatedSamples.length === 0) {
          res.status(400).json({ error: '診斷內容為空，請先觸發報錯或執行期診斷' });
          return;
        }

        const incident = ctx.incidents.createIncident({
          source: isLocal ? 'play_shell_local' : 'play_shell_remote',
          game_id: game.id,
          game_title: game.title,
          game_dir: game.game_dir,
          error_title: errorTitle,
          error_report: errorReport,
          untranslated_samples: untranslatedSamples,
        });

        ctx.appendLog(
          `[AI 修復佇列] 已收到「${game.title}」現場診斷回報（來源：${isLocal ? '本機遊玩視窗' : '遠端行動裝置'}）：${incident.error_title}`,
        );

        res.json({
          ok: true,
          is_local_admin: isLocal,
          incident: {
            id: incident.id,
            created_at: incident.created_at,
            game_id: incident.game_id,
            game_title: incident.game_title,
            error_title: incident.error_title,
            status: incident.status,
          },
        });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  );

  // Strict Local-Admin Guard for all `/api/agent/*` endpoints
  const requireLocalAdminJson = (req: Request, res: Response, next: NextFunction): void => {
    if (!ctx.isLocalAdmin(req)) {
      res.status(403).json({
        error: 'AI 修復 Agent 涉及本機檔案讀寫與金鑰呼叫，僅限本機電腦管理端操作',
        remote_play_only: true,
      });
      return;
    }
    next();
  };

  const resolveTargetGameDir = (rawGameDir: unknown, incident?: RepairIncident | null): string => {
    const rawStr = String(rawGameDir || '').trim();
    if (rawStr) {
      return ctx.validateTranslatableGameDir(rawStr);
    }
    if (incident?.game_dir && fs.existsSync(incident.game_dir)) {
      return ctx.validateTranslatableGameDir(incident.game_dir);
    }
    const saved = loadConfig(ctx.configPath);
    if (ctx.state.activeGameDir && fs.existsSync(ctx.state.activeGameDir)) {
      return ctx.validateTranslatableGameDir(ctx.state.activeGameDir);
    }
    if (saved.game_dir && fs.existsSync(saved.game_dir)) {
      return ctx.validateTranslatableGameDir(saved.game_dir);
    }
    if (fs.existsSync(path.join(ctx.demoGameDir, 'data', 'System.json'))) {
      return ctx.demoGameDir;
    }
    return '';
  };

  const buildRepatchCallback = (gameDir: string) => {
    return () => {
      const savedCfg = loadConfig(ctx.configPath);
      const profile = loadGameProfile(gameDir);
      const merged = { ...savedCfg, ...profile };
      const lang = String(merged.target_lang || '繁體中文').trim() || '繁體中文';
      const wrapW = Number(merged.wrap_width ?? 24);
      const scanJs = merged.scan_plugins_js !== false;
      const cache = ctx.getGameCache(gameDir);
      cache.flush();
      cache.sanitizePolluted(lang);
      const mapping = cache.getAllMap(lang);
      if (Object.keys(mapping).length === 0) return;

      if (ctx.isWolfTargetDir(gameDir)) {
        const leStatus = detectLocaleEmulator(ctx.toolsDir);
        patchWolfGame(gameDir, mapping, {
          createBackup: true,
          targetLang: lang,
          managedLeProcPath: leStatus.le_proc_path || undefined,
        });
      } else if (ctx.isAdvTargetDir(gameDir)) {
        const leStatus = detectLocaleEmulator(ctx.toolsDir);
        const glossary = parseGlossaryText(String(merged.glossary_raw || ''));
        const scale = Math.max(75, Math.min(180, Math.round(Number(merged.adv_font_scale || 100))));
        patchAdvGame(gameDir, mapping, {
          createBackup: true,
          applyLocaleFix: true,
          enableCgUnlock: merged.install_qol_plugin !== false,
          managedLeProcPath: leStatus.le_proc_path || undefined,
          glossary,
          fontScalePct: scale,
        });
      } else {
        patchGame(gameDir, mapping, {
          createBackup: true,
          wrapWidth: wrapW,
          scanPluginsJs: scanJs,
        });
        if (scanJs) {
          const pluginSources = extractPluginMenuStrings(gameDir);
          installMenuHookPlugin(gameDir, mapping, pluginSources);
        }
      }
      ctx.invalidateGameEntryCache(gameDir);
    };
  };

  // 2. Get current Agent state, resolved shared-pool model, incidents, and snapshots
  app.get('/api/agent/state', requireLocalAdminJson, (req: Request, res: Response) => {
    try {
      const cfg = loadConfig(ctx.configPath);
      const tCfg = ctx.buildTranslatorConfig(cfg);
      const endpoint = resolveAgentEndpoint(cfg, tCfg);
      const rawDir = String(req.query.game_dir || '').trim();
      let gameDir = '';
      try {
        gameDir = resolveTargetGameDir(rawDir);
      } catch {
        gameDir = '';
      }

      const snapshots = gameDir && fs.existsSync(gameDir) ? listRepairSnapshots(gameDir) : [];
      const incidents = ctx.incidents.listIncidents();
      const pendingCount = ctx.incidents.countPending();

      res.json({
        running: activeAgentRunning,
        game_dir: gameDir,
        engine: gameDir && fs.existsSync(gameDir) ? detectEngine(gameDir) : '',
        agent_model_configured: cfg.agent_model || '',
        agent_reasoning_effort: cfg.agent_reasoning_effort || 'high',
        resolved_model: endpoint.model,
        key_source_label: endpoint.keySourceLabel,
        has_api_auth: endpoint.apiKeys.length > 0 || /(?:localhost|127\.0\.0\.1):11434/i.test(endpoint.apiBase),
        pending_incident_count: pendingCount,
        incidents,
        snapshots,
        library_games: ctx.library.listGames().map((g) => ({
          id: g.id,
          title: g.title,
          engine: g.engine,
          game_dir: g.game_dir,
        })),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // 3. Dismiss or mark incident
  app.post('/api/agent/incidents/dismiss', requireLocalAdminJson, (req: Request, res: Response) => {
    const id = String(req.body?.id || '').trim();
    if (!id) {
      res.status(400).json({ error: '缺少事件 ID' });
      return;
    }
    ctx.incidents.updateStatus(id, 'dismissed');
    res.json({
      ok: true,
      pending_incident_count: ctx.incidents.countPending(),
      incidents: ctx.incidents.listIncidents(),
    });
  });

  // 4. Instant 0-token deterministic static pre-scan
  app.post('/api/agent/prescan', requireLocalAdminJson, (req: Request, res: Response) => {
    try {
      const incidentId = String(req.body?.incident_id || '').trim();
      const incident = incidentId ? ctx.incidents.getIncident(incidentId) : null;
      const gameDir = resolveTargetGameDir(req.body?.game_dir, incident);
      if (!gameDir) {
        res.status(400).json({ error: '請先選擇要健檢的遊戲資料夾' });
        return;
      }
      const cfg = loadConfig(ctx.configPath);
      const profile = loadGameProfile(gameDir);
      const targetLang = String(profile.target_lang || cfg.target_lang || '繁體中文').trim();
      const cache = ctx.getGameCache(gameDir);
      const report = runStaticIssuePreScan({
        gameDir,
        cache,
        targetLang,
        untranslatedSamples: incident?.untranslated_samples,
        appVersion: APP_VERSION,
      });
      res.json({
        ok: true,
        game_dir: gameDir,
        report,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // 5. Stop running Agent session
  app.post('/api/agent/stop', requireLocalAdminJson, (_req: Request, res: Response) => {
    if (activeAgentStopSignal) {
      activeAgentStopSignal.stopped = true;
    }
    res.json({ ok: true });
  });

  // 6. SSE Streaming AI Investigation & Repair Proposal Generation
  app.post('/api/agent/diagnose_stream', requireLocalAdminJson, async (req: Request, res: Response) => {
    if (activeAgentRunning) {
      res.status(409).json({ error: '目前已有正在進行中的 AI 診斷工作，請稍候或先點擊中止' });
      return;
    }

    const incidentId = String(req.body?.incident_id || '').trim();
    const incident = incidentId ? ctx.incidents.getIncident(incidentId) : null;
    let gameDir = '';
    try {
      gameDir = resolveTargetGameDir(req.body?.game_dir, incident);
      if (!gameDir) {
        res.status(400).json({ error: '請先選擇或載入目標遊戲目錄' });
        return;
      }
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }

    // Persist optional agent model / effort update cleanly
    const patchCfg: Record<string, unknown> = {};
    if (typeof req.body?.agent_model === 'string') {
      patchCfg.agent_model = req.body.agent_model.trim();
    }
    if (typeof req.body?.agent_reasoning_effort === 'string' && req.body.agent_reasoning_effort.trim()) {
      patchCfg.agent_reasoning_effort = req.body.agent_reasoning_effort.trim();
    }
    if (Object.keys(patchCfg).length > 0) {
      saveConfig(ctx.configPath, ctx.sanitizePublicConfigPatch(patchCfg));
    }

    const savedCfg = loadConfig(ctx.configPath);
    const profile = loadGameProfile(gameDir);
    const mergedCfg = { ...savedCfg, ...profile };
    const tCfg = ctx.buildTranslatorConfig(mergedCfg);
    const userPrompt = String(req.body?.prompt || '').trim();

    req.setTimeout?.(0);
    res.setTimeout?.(0);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const sendEvent = (eventType: string, payload: unknown) => {
      if (res.writableEnded) return;
      res.write(`event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    const stopSignal: StopSignal = { stopped: false };
    activeAgentStopSignal = stopSignal;
    activeAgentRunning = true;

    // Node 16+/20+/22+ emits `req` 'close' as soon as `express.json()` finishes reading
    // the POST body (before the SSE response completes). Always detect genuine client
    // disconnect via `res.on('close')` while `!res.writableEnded`.
    res.on('close', () => {
      if (!res.writableEnded) {
        stopSignal.stopped = true;
      }
    });

    const keepAliveTimer = setInterval(() => {
      if (res.writableEnded) return;
      try {
        res.write(': keepalive\n\n');
      } catch {
        stopSignal.stopped = true;
      }
    }, 15_000);

    try {
      const cache = ctx.getGameCache(gameDir);
      const result = await runRepairAgentSession({
        gameDir,
        cache,
        cfg: mergedCfg,
        tCfg,
        userPrompt,
        incident,
        appVersion: APP_VERSION,
        stopSignal,
        onStep: (step) => {
          sendEvent('step', step);
        },
      });

      if (incident) {
        ctx.incidents.updateStatus(incident.id, 'diagnosed', result.proposal.id);
      }
      ctx.appendLog(
        `[AI 修復] 已完成「${path.basename(gameDir)}」診斷 (${result.endpoint_used.model})：產出 ${result.proposal.hunks.length} 項修補建議`,
      );

      sendEvent('result', {
        ok: true,
        game_dir: gameDir,
        prescan: result.prescan,
        proposal: result.proposal,
        endpoint_used: result.endpoint_used,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendEvent('error', { error: message });
    } finally {
      clearInterval(keepAliveTimer);
      activeAgentRunning = false;
      activeAgentStopSignal = null;
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // 7. Confirm Backup & Apply Selected Proposal Hunks
  app.post('/api/agent/apply', requireLocalAdminJson, async (req: Request, res: Response) => {
    try {
      const proposal = req.body?.proposal as RepairProposal | undefined;
      if (!proposal || !Array.isArray(proposal.hunks)) {
        res.status(400).json({ error: '缺少有效的修復提案資料' });
        return;
      }
      const gameDir = resolveTargetGameDir(req.body?.game_dir || proposal.game_dir);
      const selectedIds = Array.isArray(req.body?.selected_hunk_ids)
        ? (req.body.selected_hunk_ids as unknown[]).map((x) => String(x || '').trim()).filter(Boolean)
        : undefined;
      const incidentId = String(req.body?.incident_id || '').trim();

      const savedCfg = loadConfig(ctx.configPath);
      const profile = loadGameProfile(gameDir);
      const targetLang = String(profile.target_lang || savedCfg.target_lang || '繁體中文').trim();
      const cache = ctx.getGameCache(gameDir);

      // Ensure Artemis TC font is resolved ahead of sync repatch if needed
      if (ctx.isAdvTargetDir(gameDir) && detectEngine(gameDir) === 'Artemis' && savedCfg.auto_replace_font !== false) {
        await resolveTcFontForAdv(ctx.assetsDir, String(savedCfg.custom_font_path || '').trim()).catch(() => '');
      }

      const applied = applyRepairProposal({
        gameDir,
        proposal,
        selectedHunkIds: selectedIds,
        cache,
        targetLang,
        repatchGameCallback: buildRepatchCallback(gameDir),
      });

      ctx.invalidateGameEntryCache(gameDir);
      if (incidentId) {
        ctx.incidents.updateStatus(incidentId, 'applied', proposal.id);
      }
      ctx.appendLog(
        `[AI 修復] 已建立備份快照 (${applied.snapshot.id}) 並套用 ${applied.applied_count} 項修復：${applied.snapshot.summary}`,
      );

      res.json({
        ok: true,
        snapshot: applied.snapshot,
        applied_count: applied.applied_count,
        snapshots: listRepairSnapshots(gameDir),
        incidents: ctx.incidents.listIncidents(),
        pending_incident_count: ctx.incidents.countPending(),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // 8. 1-Click Lossless Rollback of an Applied Repair Snapshot
  app.post('/api/agent/rollback', requireLocalAdminJson, (req: Request, res: Response) => {
    try {
      const snapshotId = String(req.body?.snapshot_id || '').trim();
      if (!snapshotId) {
        res.status(400).json({ error: '缺少要回滾的快照編號' });
        return;
      }
      const gameDir = resolveTargetGameDir(req.body?.game_dir);
      const cache = ctx.getGameCache(gameDir);

      const rolledBack = rollbackRepairSnapshot({
        gameDir,
        snapshotId,
        cache,
        repatchGameCallback: buildRepatchCallback(gameDir),
      });

      ctx.invalidateGameEntryCache(gameDir);
      ctx.appendLog(`[AI 修復] 已一鍵回滾快照 (${rolledBack.id})，受影響檔案與快取已恢復至套用前狀態。`);

      res.json({
        ok: true,
        rolled_back: rolledBack,
        snapshots: listRepairSnapshots(gameDir),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}
