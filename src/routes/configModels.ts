/**
 * Configuration (with write-only masked API keys), Prompt Styles Studio,
 * Multi-Provider AI Models catalog/discovery, and Private Auto-Updater routes.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Express, Request, Response } from 'express';
import {
  type AppConfig,
  loadConfig,
  loadGameProfile,
  resolveSecretKeyUpdate,
  saveConfig,
  saveGameProfile,
} from '../lib/configManager';
import { isPinLockActive } from '../lib/mobileAccess';
import {
  buildRoleModelCatalogs,
  discoverProviderModels,
  GEMINI_MODEL_CATALOG,
  POPULAR_AI_MODELS,
  PROVIDER_PRESETS,
} from '../lib/pricing';
import {
  DEFAULT_STYLE_ID,
  getBuiltinPromptStyle,
  R18_SYSTEM_PROMPT,
  sanitizeStyleId,
  type PromptStylePreset,
} from '../lib/prompts';
import {
  DEFAULT_DEEPSEEK_API_BASE,
  isLocalOllamaEndpoint,
  parseApiKeys,
  parseFallbackApiKeys,
  parseRawApiKeys,
} from '../lib/translator';
import { maskSecretToken, validateGithubRepo } from '../lib/updater';
import type { ServerContext } from '../server/context';

export function registerConfigAndModelRoutes(app: Express, ctx: ServerContext): void {
  app.get('/api/default_prompt', (req: Request, res: Response) => {
    const id = String(req.query.id || DEFAULT_STYLE_ID).trim() || DEFAULT_STYLE_ID;
    const builtin = getBuiltinPromptStyle(id) || getBuiltinPromptStyle(DEFAULT_STYLE_ID);
    res.json({
      r18_prompt: builtin ? builtin.system_prompt : R18_SYSTEM_PROMPT,
      polish_prompt: builtin ? builtin.polish_prompt || '' : '',
      style: builtin,
    });
  });

  // ---- Translation Prompt Style Presets Management ----
  app.get('/api/styles', (_req: Request, res: Response) => {
    const cfg = loadConfig(ctx.configPath);
    res.json({
      active_style_id: cfg.active_style_id,
      styles: cfg.prompt_styles,
    });
  });

  app.post('/api/styles/select', (req: Request, res: Response) => {
    const id = String(req.body?.id || '').trim();
    const cfg = loadConfig(ctx.configPath);
    const found = cfg.prompt_styles.find((s) => s.id === id);
    if (!found) {
      res.status(404).json({ error: '找不到指定的翻譯風格' });
      return;
    }
    saveConfig(ctx.configPath, {
      active_style_id: found.id,
      r18_prompt: found.system_prompt,
    });
    const updated = loadConfig(ctx.configPath);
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

      const cfg = loadConfig(ctx.configPath);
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
      saveConfig(ctx.configPath, {
        prompt_styles: styles,
        active_style_id: activeObj.id,
        r18_prompt: activeObj.system_prompt,
      });
      const updated = loadConfig(ctx.configPath);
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
    const cfg = loadConfig(ctx.configPath);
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
    saveConfig(ctx.configPath, {
      prompt_styles: nextStyles,
      active_style_id: activeObj.id,
      r18_prompt: activeObj.system_prompt,
    });
    const updated = loadConfig(ctx.configPath);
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
    const cfg = loadConfig(ctx.configPath);
    const nextStyles = cfg.prompt_styles.map((s) => (s.id === id ? { ...factory } : s));
    const activeObj = nextStyles.find((s) => s.id === cfg.active_style_id) || nextStyles[0];
    saveConfig(ctx.configPath, {
      prompt_styles: nextStyles,
      active_style_id: activeObj.id,
      r18_prompt: activeObj.system_prompt,
    });
    const updated = loadConfig(ctx.configPath);
    res.json({
      ok: true,
      style: updated.prompt_styles.find((s) => s.id === id) || factory,
      active_style_id: updated.active_style_id,
      styles: updated.prompt_styles,
    });
  });

  // ---- Config endpoints (never return PIN hash, update token, or raw API keys) ----
  app.get('/api/config', (_req: Request, res: Response) => {
    const cfg = loadConfig(ctx.configPath);
    const activeResolved = ctx.resolveGameDir(cfg.game_dir);
    if (activeResolved && fs.existsSync(activeResolved)) {
      ctx.state.activeGameDir = activeResolved;
      const profile = loadGameProfile(activeResolved);
      if (profile.glossary_raw !== undefined) cfg.glossary_raw = profile.glossary_raw;
    }
    const publicCfg = ctx.buildPublicConfigPayload(cfg);
    res.json({
      ...publicCfg,
      has_access_pin: isPinLockActive(cfg.access_pin_hash),
      pin_enabled: isPinLockActive(cfg.access_pin_hash),
      strict_device_lock: Boolean(cfg.strict_device_lock),
      has_update_token: Boolean(cfg.update_token || process.env.FAPTOOL_GITHUB_TOKEN),
      update_token_masked: maskSecretToken(process.env.FAPTOOL_GITHUB_TOKEN || cfg.update_token || ''),
    });
  });

  app.post('/api/config', (req: Request, res: Response) => {
    const existing = loadConfig(ctx.configPath);
    let body: Partial<AppConfig>;
    try {
      body = ctx.sanitizePublicConfigPatch(req.body, existing);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
    const gdir = ctx.resolveGameDir(String(body.game_dir || ''));
    const switched = Boolean(gdir && ctx.state.activeGameDir && gdir !== ctx.state.activeGameDir);
    saveConfig(ctx.configPath, body);
    if (!switched && gdir && fs.existsSync(gdir)) {
      saveGameProfile(gdir, body);
    }
    const updated = loadConfig(ctx.configPath);
    const publicCfg = ctx.buildPublicConfigPayload(updated);
    res.json({
      ok: true,
      api_keys_configured: publicCfg.api_keys_configured,
      api_keys_count: publicCfg.api_keys_count,
      api_keys_masked: publicCfg.api_keys_masked,
      polish_api_keys_configured: publicCfg.polish_api_keys_configured,
      polish_api_keys_count: publicCfg.polish_api_keys_count,
      polish_api_keys_masked: publicCfg.polish_api_keys_masked,
      fallback_api_keys_configured: publicCfg.fallback_api_keys_configured,
      fallback_api_keys_count: publicCfg.fallback_api_keys_count,
      fallback_api_keys_masked: publicCfg.fallback_api_keys_masked,
    });
  });

  // ---- Private GitHub Release Dual-Track Auto-Updater ----
  app.get('/api/update/status', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(ctx.updater.getPublicStatus());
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
      saveConfig(ctx.configPath, patch);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, status: ctx.updater.getPublicStatus() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/update/check', async (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = await ctx.updater.checkForUpdate({ manual: true });
      if (result.update_available) {
        console.log(`FAPTOOL_UPDATE_AVAILABLE version=${result.latest_version} track=${result.track}`);
      }
      res.json({ ok: true, result, status: ctx.updater.getPublicStatus() });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : String(err),
        status: ctx.updater.getPublicStatus(),
      });
    }
  });

  app.post('/api/update/dismiss', (req: Request, res: Response) => {
    const version = String((req.body as { version?: string } | undefined)?.version || '').trim();
    ctx.updater.dismissVersion(version);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, status: ctx.updater.getPublicStatus() });
  });

  app.post('/api/update/apply', async (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (ctx.state.running) {
      res.status(409).json({ error: '目前有翻譯任務正在執行中，請先暫停或等待完成後再進行更新。' });
      return;
    }
    try {
      const result = await ctx.updater.applyCheckedUpdate();
      res.json(result);
      setTimeout(() => {
        try {
          ctx.flushCaches();
          ctx.tunnel.stop();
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
        status: ctx.updater.getPublicStatus(),
      });
    }
  });

  // ---- Multi-Provider AI Models Catalog & Live Discovery ----
  app.get('/api/models', (_req: Request, res: Response) => {
    res.json({
      ...buildRoleModelCatalogs([]),
      catalog: GEMINI_MODEL_CATALOG,
      popular_models: POPULAR_AI_MODELS,
      provider_presets: PROVIDER_PRESETS,
    });
  });

  app.post('/api/models/discover', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as {
        role?: 'main' | 'polish' | 'fallback';
        api_base?: string;
        api_keys_raw?: string;
        polish_api_base?: string;
        polish_api_keys_raw?: string;
        fallback_api_base?: string;
        fallback_api_keys_raw?: string;
      };
      const role = body.role === 'fallback' || body.role === 'polish' ? body.role : 'main';
      const cfg = loadConfig(ctx.configPath);

      let apiBase = '';
      let rawKeys = '';
      let keys: string[] = [];

      if (role === 'fallback') {
        apiBase = String(body.fallback_api_base ?? body.api_base ?? cfg.fallback_api_base ?? DEFAULT_DEEPSEEK_API_BASE).trim();
        rawKeys = resolveSecretKeyUpdate(body.fallback_api_keys_raw ?? body.api_keys_raw, cfg.fallback_api_keys_raw);
        keys = parseFallbackApiKeys(rawKeys);
        if (typeof body.fallback_api_keys_raw === 'string' && body.fallback_api_keys_raw.trim() && keys.length > 0) {
          saveConfig(ctx.configPath, {
            fallback_api_base: apiBase || cfg.fallback_api_base,
            fallback_api_keys_raw: rawKeys,
          });
        }
      } else if (role === 'polish') {
        const customBase = String(body.polish_api_base ?? cfg.polish_api_base ?? '').trim();
        const customRawKeys = resolveSecretKeyUpdate(body.polish_api_keys_raw, cfg.polish_api_keys_raw);
        const customKeys = parseRawApiKeys(customRawKeys);
        apiBase = customBase || String(body.api_base ?? cfg.api_base ?? '').trim();
        rawKeys = customKeys.length > 0 ? customRawKeys : resolveSecretKeyUpdate(body.api_keys_raw, cfg.api_keys_raw);
        keys = customKeys.length > 0 ? customKeys : parseApiKeys(rawKeys);
        if (typeof body.polish_api_keys_raw === 'string' && body.polish_api_keys_raw.trim() && customKeys.length > 0) {
          saveConfig(ctx.configPath, {
            polish_api_base: customBase,
            polish_api_keys_raw: customRawKeys,
          });
        }
      } else {
        apiBase = String(body.api_base ?? cfg.api_base ?? '').trim();
        rawKeys = resolveSecretKeyUpdate(body.api_keys_raw, cfg.api_keys_raw);
        keys = parseApiKeys(rawKeys);
        if (typeof body.api_keys_raw === 'string' && body.api_keys_raw.trim() && keys.length > 0) {
          saveConfig(ctx.configPath, {
            api_base: apiBase || cfg.api_base,
            api_keys_raw: rawKeys,
          });
        }
      }

      const apiKey = keys[0] || '';
      const discovered = await discoverProviderModels(apiBase, apiKey);
      const catalogs =
        role === 'fallback'
          ? buildRoleModelCatalogs([], { fallbackDiscoveredIds: discovered.models })
          : role === 'polish'
            ? buildRoleModelCatalogs([], { polishDiscoveredIds: discovered.models })
            : buildRoleModelCatalogs(discovered.models);
      res.json({
        ...catalogs,
        role,
        role_discovered_count: discovered.models.length,
        source: discovered.source,
        warning: discovered.warning || '',
        has_key: Boolean(apiKey) || isLocalOllamaEndpoint(apiBase),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}
