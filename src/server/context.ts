/**
 * Shared FapTool server runtime context, state, middleware helpers,
 * cached game extraction, and translation task runner.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';

import {
  generateAdvNovelPdf,
  type GenerateNovelPdfResult,
} from '../lib/advNovelPdf';
import {
  extractAdvEntries,
  extractAdvTerms,
  hasAdvBackup,
  inspectAdvGame,
} from '../lib/advParser';
import {
  flushAllTranslationCaches,
  getCachePath,
  getSharedTranslationCache,
  type TranslationCache,
} from '../lib/cache';
import {
  type AppConfig,
  loadConfig,
  loadGameProfile,
  maskApiKeysSummary,
  resolveSecretKeyUpdate,
  saveConfig,
  saveGameProfile,
} from '../lib/configManager';
import { DeviceRegistry } from '../lib/deviceRegistry';
import {
  getCachedGameEntries,
  invalidateEntryCache,
  resolveGameTargetPath,
} from '../lib/fastScanner';
import { detectEngine, extractRjCode, GameLibrary } from '../lib/library';
import {
  generateQrSvg,
  isAccessGateActive,
  isDirectLocalHostRequest,
  isLocalAdminRequest,
  isPinLockActive,
  isRequestAuthenticated,
  normalizeRemoteHttpsUrl,
  resolveAiStudioPreviewHost,
  resolveAuthenticatedDevice,
  setSessionCookie,
} from '../lib/mobileAccess';
import { checkWindowsFirewallStatus, selectBestLanIp } from '../lib/networkManager';
import {
  composeStylePrompts,
  DEFAULT_STYLE_ID,
  normalizePromptStyles,
  resolveActivePromptStyle,
  UI_SYSTEM_PROMPT,
} from '../lib/prompts';
import { RemoteDesktopStreamManager } from '../lib/remoteDesktopStream';
import { RepairIncidentStore } from '../lib/repairAgent';
import {
  detectRpgmEngine,
  extractDatabaseTerms,
  extractEntries,
  hasBackupDir,
  type TextEntry,
} from '../lib/rpgmParser';
import {
  detectAppRoot,
  ensureDataDir,
  resolveRuntimePaths,
  type RuntimePaths,
} from '../lib/runtimePaths';
import {
  DEFAULT_DEEPSEEK_API_BASE,
  DEFAULT_DEEPSEEK_MODEL,
  generateGlossaryWithAi,
  isLocalOllamaEndpoint,
  parseApiKeys,
  parseFallbackApiKeys,
  parseGlossaryText,
  parseRawApiKeys,
  type StopSignal,
  translateEntries,
  type TranslatorConfig,
} from '../lib/translator';
import { TunnelManager } from '../lib/tunnelManager';
import { isUnityWebGlEngine } from '../lib/unityParser';
import { PrivateUpdater } from '../lib/updater';
import {
  extractWolfEntries,
  extractWolfTerms,
  hasWolfBackup,
  inspectWolfGame,
} from '../lib/wolfParser';

export interface ServerState {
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

export interface ServerContext {
  paths: RuntimePaths;
  configPath: string;
  assetsDir: string;
  toolsDir: string;
  webUiDir: string;
  demoGameDir: string;
  library: GameLibrary;
  devices: DeviceRegistry;
  tunnel: TunnelManager;
  remoteStream: RemoteDesktopStreamManager;
  updater: PrivateUpdater;
  incidents: RepairIncidentStore;
  state: ServerState;
  getActivePort(): number;
  setActivePort(port: number): void;
  getLocalHttpsState(): { active: boolean; port: number };
  setLocalHttpsState(active: boolean, port: number): void;
  appendLog(msg: string): void;
  resolveGameDir(rawDir: string): string;
  switchActiveGameIfNeeded(resolvedGameDir: string): boolean;
  isLocalAdmin(req: Request): boolean;
  checkCallerAuth(req: Request, cfg: AppConfig): boolean;
  ensureCallerRegisteredDevice(req: Request, res: Response, cfg: AppConfig, customName?: string): string;
  requireMobileAuth(mode: 'redirect' | 'json'): (req: Request, res: Response, next: NextFunction) => void;
  requireLanEnabled(mode: 'html' | 'json'): (req: Request, res: Response, next: NextFunction) => void;
  getLanStatus(req?: Request): ReturnType<ServerContext['_buildLanStatus']>;
  _buildLanStatus(req?: Request): {
    running: boolean;
    port: number;
    lan_ip: string;
    lan_ips: string[];
    selected_lan_ip: string;
    has_physical_lan: boolean;
    lan_candidates: ReturnType<typeof selectBestLanIp>['candidates'];
    lan_url: string;
    external_url: string;
    url: string;
    portal_path: string;
    tunnel: ReturnType<TunnelManager['getStatus']>;
    runtime_mode: RuntimePaths['mode'];
    data_dir: string;
  };
  buildMobileConnectPayload(req: Request, targetGameId?: string): Promise<Record<string, unknown>>;
  buildTranslatorConfig(cfg: Partial<AppConfig>): TranslatorConfig;
  hasUsableApiAuth(tCfg: TranslatorConfig, allowPolishOnly?: boolean): boolean;
  sanitizePublicConfigPatch(raw: unknown, existingCfg?: AppConfig): Partial<AppConfig>;
  buildPublicConfigPayload(cfg: AppConfig): Record<string, unknown>;
  validateTranslatableGameDir(rawDir: unknown): string;
  isWolfTargetDir(gameDir: string): boolean;
  isAdvTargetDir(gameDir: string): boolean;
  extractAnyEntries(gameDir: string, scanJs: boolean, forceRefresh?: boolean): TextEntry[];
  hasAnyBackup(gameDir: string): boolean;
  getGameCache(gameDir: string): TranslationCache;
  summarizeGameProgress(
    gameDir: string,
    lang: string,
    scanJs: boolean,
    forceRefresh?: boolean,
  ): {
    entries: TextEntry[];
    cache: TranslationCache;
    hasCache: boolean;
    pollutedCleaned: number;
    translatedCount: number;
    failedCount: number;
    untranslatedCount: number;
  };
  runTranslationTask(cfgDict: Partial<AppConfig>, entriesOverride?: TextEntry[]): void;
  exportGameNovelPdf(gameDir: string, cfgOverride?: Partial<AppConfig>): Promise<GenerateNovelPdfResult>;
  invalidateGameEntryCache(gameDir?: string): void;
  flushCaches(): void;
}

export function createServerContext(initialPort: number, entryMetaUrl?: string): ServerContext {
  const appRoot = detectAppRoot(entryMetaUrl);
  const paths = resolveRuntimePaths({ appRoot });
  ensureDataDir(paths);

  let activePort = initialPort;
  let localHttpsActive = false;
  let localHttpsPort = Number(process.env.HTTPS_PORT || 3443);

  const configPath = paths.configPath;
  const assetsDir = paths.assetsDir;
  const toolsDir = path.join(paths.dataDir, 'tools');
  const webUiDir = paths.webUiDir;
  const demoGameDir = paths.demoGameDir;

  const library = new GameLibrary(paths.libraryPath, paths.coversDir);
  const devices = new DeviceRegistry(paths.devicesPath);
  const incidents = new RepairIncidentStore(path.join(paths.dataDir, 'repair_incidents.json'));
  const tunnel = new TunnelManager({
    installRoot: paths.installRoot,
    appRoot: paths.appRoot,
    dataDir: paths.dataDir,
  });
  const updater = new PrivateUpdater({
    appRoot: paths.appRoot,
    installRoot: paths.installRoot,
    isPackagedPortable: paths.mode === 'portable',
    getConfig: () => {
      const c = loadConfig(configPath);
      return {
        update_repo: c.update_repo,
        update_token: c.update_token,
        update_auto_check: c.update_auto_check,
        update_dismissed_version: c.update_dismissed_version,
      };
    },
    saveConfigPatch: (patch) => {
      saveConfig(configPath, patch);
    },
  });

  const state: ServerState = {
    activeGameDir: '',
    running: false,
    done: 0,
    total: 0,
    logs: [
      fs.existsSync(path.join(demoGameDir, 'data', 'System.json'))
        ? 'FapTool 就緒。點擊「掃描」或直接拖入遊戲執行檔即可開始。'
        : 'FapTool 就緒。請輸入路徑、點擊「掃描」或直接拖入遊戲執行檔（Game.exe）開始掃描。',
    ],
    failedEntries: [],
    stopSignal: null,
    lanEnabled: true,
    lanPort: activePort,
  };

  const aiStudioPreviewHost = resolveAiStudioPreviewHost(paths.mode, process.env.APP_URL);

  const appendLog = (msg: string): void => {
    state.logs.push(msg);
    if (state.logs.length > 400) {
      state.logs = state.logs.slice(-400);
    }
  };

  const remoteStream = new RemoteDesktopStreamManager({
    toolsDir,
    onLog: appendLog,
  });

  const resolveGameDir = (rawDir: string): string => {
    return resolveGameTargetPath(rawDir, paths.appRoot);
  };

  const switchActiveGameIfNeeded = (resolvedGameDir: string): boolean => {
    if (!resolvedGameDir) return false;
    if (state.activeGameDir && state.activeGameDir !== resolvedGameDir) {
      state.failedEntries = [];
      state.done = 0;
      state.total = 0;
      appendLog(`已切換遊戲專案並清空前作執行暫存：${resolvedGameDir}`);
      state.activeGameDir = resolvedGameDir;
      return true;
    }
    state.activeGameDir = resolvedGameDir;
    return false;
  };

  const isLocalAdmin = (req: Request): boolean => {
    return isLocalAdminRequest(req, { aiStudioPreviewHost });
  };

  const checkCallerAuth = (req: Request, cfg: AppConfig): boolean => {
    return isRequestAuthenticated(req, cfg.access_pin_hash, {
      registry: devices,
      instanceId: cfg.instance_id,
      strictDeviceLock: cfg.strict_device_lock,
    });
  };

  const ensureCallerRegisteredDevice = (
    req: Request,
    res: Response,
    cfg: AppConfig,
    customName = '',
  ): string => {
    const existing = resolveAuthenticatedDevice(req, devices, cfg.instance_id);
    if (existing) return existing.id;
    const { record, cookieToken } = devices.registerDevice({
      instanceId: cfg.instance_id,
      userAgent: req.get('user-agent') || '',
      ip: String(req.ip || req.socket.remoteAddress || ''),
      customName,
      authMethod: 'owner_auto',
    });
    setSessionCookie(res, cookieToken, req);
    return record.id;
  };

  const requireMobileAuth = (mode: 'redirect' | 'json') => {
    return (req: Request, res: Response, next: NextFunction): void => {
      const cfg = loadConfig(configPath);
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
  };

  const requireLanEnabled = (mode: 'html' | 'json') => {
    return (req: Request, res: Response, next: NextFunction): void => {
      if (state.lanEnabled) {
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
  };

  const _buildLanStatus = (req?: Request) => {
    const cfg = loadConfig(configPath);
    const lanInfo = selectBestLanIp(cfg.selected_lan_ip);
    const lanIp = lanInfo.selected;
    const lanIps = lanInfo.candidates.length > 0 ? lanInfo.candidates.map((c) => c.ip) : ['127.0.0.1'];
    const tunnelStatus = tunnel.getStatus();
    const lanUrl = localHttpsActive
      ? `https://${lanIp}:${localHttpsPort}/lan/`
      : `http://${lanIp}:${activePort}/lan/`;
    const externalOrigin =
      (tunnelStatus.running && tunnelStatus.url ? tunnelStatus.url : '') ||
      (cfg.remote_https_url ? cfg.remote_https_url.replace(/\/+$/, '') : '');
    const externalUrl = externalOrigin ? `${externalOrigin}/lan/` : '';

    const hostHeader = req?.get('host') || '';
    const proto = String(req?.headers['x-forwarded-proto'] || req?.protocol || 'http').split(',')[0].trim();
    const isHostLoopback = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(hostHeader.trim());
    const portalUrl =
      externalUrl ||
      (lanIp !== '127.0.0.1' ? lanUrl : hostHeader && !isHostLoopback ? `${proto}://${hostHeader}/lan/` : lanUrl);

    return {
      running: state.lanEnabled,
      port: activePort,
      lan_ip: lanIp,
      lan_ips: lanIps,
      selected_lan_ip: cfg.selected_lan_ip || '',
      has_physical_lan: lanInfo.hasPhysicalLan,
      lan_candidates: lanInfo.candidates,
      lan_url: state.lanEnabled ? lanUrl : '',
      external_url: state.lanEnabled ? externalUrl : '',
      url: state.lanEnabled ? portalUrl : '',
      portal_path: '/lan/',
      tunnel: tunnelStatus,
      runtime_mode: paths.mode,
      data_dir: paths.dataDir,
    };
  };

  const buildMobileConnectPayload = async (req: Request, targetGameId = '') => {
    const cfg = loadConfig(configPath);
    const lanInfo = selectBestLanIp(cfg.selected_lan_ip);
    const lanIp = lanInfo.selected;
    const lanIps = lanInfo.candidates.length > 0 ? lanInfo.candidates.map((c) => c.ip) : ['127.0.0.1'];
    const hostHeader = req.get('host') || '';
    const protoHeader = String(req.headers['x-forwarded-proto'] || req.protocol || 'http')
      .split(',')[0]
      .trim();
    const isHostLoopback = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(hostHeader.trim());
    const currentOrigin =
      hostHeader && !isHostLoopback ? `${protoHeader}://${hostHeader}` : `http://${lanIp}:${activePort}`;
    const isCurrentHttps = protoHeader === 'https' && !isHostLoopback;

    const targetGame = targetGameId ? library.getGame(targetGameId) : null;
    const targetPath = targetGame ? `/play/${encodeURIComponent(targetGame.id)}/` : '/lan/';

    const tunnelStatus = tunnel.getStatus();
    const activeTunnelOrigin = tunnelStatus.running && tunnelStatus.url ? tunnelStatus.url : '';

    const lanHttpsPort = Number(cfg.lan_https_port || localHttpsPort || 3443);
    const schemeAHttpsUrl = `https://${lanIp}:${lanHttpsPort}${targetPath}`;
    const schemeAHttpUrl = `http://${lanIp}:${activePort}${targetPath}`;
    const configuredRemote = cfg.remote_https_url
      ? `${cfg.remote_https_url.replace(/\/+$/, '')}${targetPath}`
      : '';
    const schemeBUrl =
      (activeTunnelOrigin ? `${activeTunnelOrigin}${targetPath}` : '') ||
      configuredRemote ||
      (isCurrentHttps ? `${currentOrigin}${targetPath}` : '');

    const preferredUrl =
      schemeBUrl ||
      (localHttpsActive ? schemeAHttpsUrl : isCurrentHttps ? `${currentOrigin}${targetPath}` : schemeAHttpUrl);

    const [qrPreferredSvg, qrLanSvg, qrRemoteSvg, firewall] = await Promise.all([
      generateQrSvg(preferredUrl),
      generateQrSvg(localHttpsActive ? schemeAHttpsUrl : schemeAHttpUrl),
      schemeBUrl ? generateQrSvg(schemeBUrl) : Promise.resolve(''),
      checkWindowsFirewallStatus(activePort),
    ]);

    return {
      running: state.lanEnabled,
      headless_pc_mode: true,
      save_sync_enabled: true,
      port: activePort,
      lan_ip: lanIp,
      lan_ips: lanIps,
      selected_lan_ip: cfg.selected_lan_ip || '',
      has_physical_lan: lanInfo.hasPhysicalLan,
      lan_candidates: lanInfo.candidates,
      firewall,
      local_https_active: localHttpsActive,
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
      trusted_device_count: devices.countDevices(cfg.instance_id),
      instance_id_short: cfg.instance_id.slice(0, 12),
      pin_env_managed: Boolean((process.env.FAPTOOL_ACCESS_PIN || '').trim()),
      tunnel: tunnelStatus,
      runtime_mode: paths.mode,
      data_dir: paths.dataDir,
      qr_svg: qrPreferredSvg,
      qr_lan_svg: qrLanSvg,
      qr_remote_svg: qrRemoteSvg,
      commands: {
        scheme_a_mkcert: `mkcert -key-file lan-key.pem -cert-file lan-cert.pem ${lanIp} localhost 127.0.0.1`,
        scheme_a_run: `HTTPS_CERT_PATH=./lan-cert.pem HTTPS_KEY_PATH=./lan-key.pem HTTPS_PORT=${lanHttpsPort} npm run start`,
        scheme_b_tailscale: `tailscale serve --bg http://localhost:${activePort}`,
        scheme_b_cloudflare: `cloudflared tunnel --url http://127.0.0.1:${activePort} --edge-ip-version 4 --protocol http2`,
      },
    };
  };

  const buildTranslatorConfig = (cfg: Partial<AppConfig>): TranslatorConfig => {
    const saved = loadConfig(configPath);
    const styles =
      Array.isArray(cfg.prompt_styles) && cfg.prompt_styles.length > 0
        ? normalizePromptStyles(cfg.prompt_styles, cfg.r18_prompt)
        : saved.prompt_styles;
    const requestedStyleId =
      String(cfg.active_style_id || saved.active_style_id || DEFAULT_STYLE_ID).trim() || DEFAULT_STYLE_ID;
    const rawOverride = typeof cfg.r18_prompt === 'string' ? cfg.r18_prompt.trim() : '';
    const matchesDifferentStyle =
      Boolean(rawOverride) &&
      styles.some((s) => s.id !== requestedStyleId && s.system_prompt.trim() === rawOverride);
    const activeStyle = resolveActivePromptStyle(
      styles,
      requestedStyleId,
      matchesDifferentStyle ? undefined : rawOverride,
    );
    const composed = composeStylePrompts(activeStyle);

    // Write-only key fallback: if client sent blank/masked key field, automatically use server-stored key
    const effectiveMainRaw = resolveSecretKeyUpdate(cfg.api_keys_raw, saved.api_keys_raw);
    const effectivePolishRaw = resolveSecretKeyUpdate(cfg.polish_api_keys_raw, saved.polish_api_keys_raw);
    const effectiveFallbackRaw = resolveSecretKeyUpdate(cfg.fallback_api_keys_raw, saved.fallback_api_keys_raw);

    return {
      apiBase: String(
        cfg.api_base || saved.api_base || 'https://generativelanguage.googleapis.com/v1beta/openai/',
      ).trim(),
      apiKeys: parseApiKeys(effectiveMainRaw),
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
      polishApiBase: String(cfg.polish_api_base ?? saved.polish_api_base ?? '').trim(),
      polishApiKeys: parseRawApiKeys(effectivePolishRaw),
      fallbackApiBase: String(
        cfg.fallback_api_base || saved.fallback_api_base || DEFAULT_DEEPSEEK_API_BASE,
      ).trim(),
      fallbackApiKeys: parseFallbackApiKeys(effectiveFallbackRaw),
      fallbackModel: String(cfg.fallback_model || saved.fallback_model || DEFAULT_DEEPSEEK_MODEL).trim(),
    };
  };

  const hasUsableApiAuth = (tCfg: TranslatorConfig, allowPolishOnly = false): boolean => {
    const hasMain = tCfg.apiKeys.length > 0 || isLocalOllamaEndpoint(tCfg.apiBase);
    const fbBase = (tCfg.fallbackApiBase || DEFAULT_DEEPSEEK_API_BASE).trim();
    const hasFallback = (tCfg.fallbackApiKeys && tCfg.fallbackApiKeys.length > 0) || isLocalOllamaEndpoint(fbBase);
    if (hasMain || hasFallback) return true;
    if (allowPolishOnly) {
      const pBase = (tCfg.polishApiBase || '').trim();
      const hasPolish =
        (tCfg.polishApiKeys && tCfg.polishApiKeys.length > 0) ||
        (Boolean(pBase) && isLocalOllamaEndpoint(pBase));
      if (hasPolish) return true;
    }
    return false;
  };

  const sanitizePublicConfigPatch = (raw: unknown, existingCfg?: AppConfig): Partial<AppConfig> => {
    const saved = existingCfg || loadConfig(configPath);
    const rawObj = (raw || {}) as Partial<AppConfig> & {
      clear_api_keys?: boolean;
      clear_polish_api_keys?: boolean;
      clear_fallback_api_keys?: boolean;
    };
    const body: Partial<AppConfig> = { ...rawObj };
    delete (body as Record<string, unknown>).clear_api_keys;
    delete (body as Record<string, unknown>).clear_polish_api_keys;
    delete (body as Record<string, unknown>).clear_fallback_api_keys;
    delete (body as Record<string, unknown>).api_keys_configured;
    delete (body as Record<string, unknown>).api_keys_count;
    delete (body as Record<string, unknown>).api_keys_masked;
    delete (body as Record<string, unknown>).polish_api_keys_configured;
    delete (body as Record<string, unknown>).polish_api_keys_count;
    delete (body as Record<string, unknown>).polish_api_keys_masked;
    delete (body as Record<string, unknown>).fallback_api_keys_configured;
    delete (body as Record<string, unknown>).fallback_api_keys_count;
    delete (body as Record<string, unknown>).fallback_api_keys_masked;

    delete body.access_pin_hash; // Only mutable via /api/auth/pin
    delete body.instance_id; // Immutable host isolation ID
    delete body.strict_device_lock; // Only mutable via /api/devices/lock or /api/auth/pin
    delete body.update_repo; // Only mutable via /api/update/config
    delete body.update_token; // Only mutable via /api/update/config
    delete body.update_auto_check; // Only mutable via /api/update/config
    delete body.update_dismissed_version; // Only mutable via /api/update/dismiss
    delete body.prompt_styles; // Managed via /api/styles/*

    // Write-only API key semantics: preserve existing stored keys unless explicitly overwritten or cleared
    if ('api_keys_raw' in rawObj || rawObj.clear_api_keys === true) {
      body.api_keys_raw = resolveSecretKeyUpdate(rawObj.api_keys_raw, saved.api_keys_raw, rawObj.clear_api_keys);
    }
    if ('polish_api_keys_raw' in rawObj || rawObj.clear_polish_api_keys === true) {
      body.polish_api_keys_raw = resolveSecretKeyUpdate(
        rawObj.polish_api_keys_raw,
        saved.polish_api_keys_raw,
        rawObj.clear_polish_api_keys,
      );
    }
    if ('fallback_api_keys_raw' in rawObj || rawObj.clear_fallback_api_keys === true) {
      body.fallback_api_keys_raw = resolveSecretKeyUpdate(
        rawObj.fallback_api_keys_raw,
        saved.fallback_api_keys_raw,
        rawObj.clear_fallback_api_keys,
      );
    }

    if (body.remote_https_url !== undefined) {
      body.remote_https_url = normalizeRemoteHttpsUrl(String(body.remote_https_url || ''));
    }
    if (body.adv_font_scale !== undefined) {
      const parsedScale = Number(body.adv_font_scale);
      body.adv_font_scale = Number.isFinite(parsedScale)
        ? Math.max(75, Math.min(180, Math.round(parsedScale)))
        : 100;
    }
    return body;
  };

  const buildPublicConfigPayload = (cfg: AppConfig): Record<string, unknown> => {
    const mainSummary = maskApiKeysSummary(cfg.api_keys_raw);
    const polishSummary = maskApiKeysSummary(cfg.polish_api_keys_raw);
    const fallbackSummary = maskApiKeysSummary(cfg.fallback_api_keys_raw);
    const {
      access_pin_hash: _pinHash,
      update_token: _updToken,
      api_keys_raw: _rawMain,
      polish_api_keys_raw: _rawPolish,
      fallback_api_keys_raw: _rawFb,
      ...safeCfg
    } = cfg;
    return {
      ...safeCfg,
      // Never leak raw API keys back to browser on GET /api/config
      api_keys_raw: '',
      polish_api_keys_raw: '',
      fallback_api_keys_raw: '',
      api_keys_configured: mainSummary.configured,
      api_keys_count: mainSummary.count,
      api_keys_masked: mainSummary.masked,
      polish_api_keys_configured: polishSummary.configured,
      polish_api_keys_count: polishSummary.count,
      polish_api_keys_masked: polishSummary.masked,
      fallback_api_keys_configured: fallbackSummary.configured,
      fallback_api_keys_count: fallbackSummary.count,
      fallback_api_keys_masked: fallbackSummary.masked,
    };
  };

  const validateTranslatableGameDir = (rawDir: unknown): string => {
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
  };

  const isWolfTargetDir = (gameDir: string): boolean => {
    return detectRpgmEngine(gameDir) === 'Unknown' && inspectWolfGame(gameDir) !== null;
  };

  const isAdvTargetDir = (gameDir: string): boolean => {
    return detectRpgmEngine(gameDir) === 'Unknown' && !isWolfTargetDir(gameDir) && inspectAdvGame(gameDir) !== null;
  };

  const rawExtractEntries = (gameDir: string, scanJs: boolean): TextEntry[] => {
    if (isWolfTargetDir(gameDir)) {
      return extractWolfEntries(gameDir);
    }
    if (isAdvTargetDir(gameDir)) {
      return extractAdvEntries(gameDir);
    }
    return extractEntries(gameDir, scanJs);
  };

  const extractAnyEntries = (gameDir: string, scanJs: boolean, forceRefresh = false): TextEntry[] => {
    return getCachedGameEntries(gameDir, scanJs, rawExtractEntries, forceRefresh);
  };

  const hasAnyBackup = (gameDir: string): boolean => {
    return hasBackupDir(gameDir) || hasAdvBackup(gameDir) || hasWolfBackup(gameDir);
  };

  const getGameCache = (gameDir: string): TranslationCache => {
    return getSharedTranslationCache(getCachePath(gameDir), { flushDelayMs: 250, maxDirtyWrites: 40 });
  };

  const summarizeGameProgress = (gameDir: string, lang: string, scanJs: boolean, forceRefresh = false) => {
    const entries = extractAnyEntries(gameDir, scanJs, forceRefresh);
    const cachePath = getCachePath(gameDir);
    const hasCache = fs.existsSync(cachePath);
    const cache = getGameCache(gameDir);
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
  };

  const exportGameNovelPdf = async (
    rawGameDir: string,
    cfgOverride: Partial<AppConfig> = {},
  ): Promise<GenerateNovelPdfResult> => {
    const resolvedDir = resolveGameDir(rawGameDir);
    const savedCfg = loadConfig(configPath);
    const gameProfile = loadGameProfile(resolvedDir);
    const mergedCfg: Partial<AppConfig> = { ...savedCfg, ...gameProfile, ...cfgOverride, game_dir: resolvedDir };
    const tCfg = buildTranslatorConfig(mergedCfg);
    const scanJs = mergedCfg.scan_plugins_js !== undefined ? Boolean(mergedCfg.scan_plugins_js) : true;
    const cache = getGameCache(resolvedDir);
    cache.flush();
    cache.sanitizePolluted(tCfg.targetLang);
    const mapping = cache.getAllMap(tCfg.targetLang);
    const fallbackEntries = isAdvTargetDir(resolvedDir) ? undefined : extractAnyEntries(resolvedDir, scanJs);
    const libEntry = library.listGames().find((g) => path.resolve(g.game_dir) === path.resolve(resolvedDir));
    return generateAdvNovelPdf({
      gameDir: resolvedDir,
      translations: mapping,
      glossary: tCfg.glossary,
      assetsDir,
      customFontPath: String(mergedCfg.custom_font_path || '').trim(),
      targetLang: tCfg.targetLang,
      styleName: tCfg.styleName,
      gameTitle: libEntry?.title || undefined,
      productCode: extractRjCode(resolvedDir) || undefined,
      fallbackEntries,
    });
  };

  const runTranslationTask = (cfgDict: Partial<AppConfig>, entriesOverride?: TextEntry[]): void => {
    const gameDir = resolveGameDir(String(cfgDict.game_dir || ''));
    switchActiveGameIfNeeded(gameDir);
    const savedCfg = loadConfig(configPath);
    const scanJs = cfgDict.scan_plugins_js !== undefined ? Boolean(cfgDict.scan_plugins_js) : true;
    const autoGlossary =
      cfgDict.auto_glossary_on_translate !== undefined
        ? Boolean(cfgDict.auto_glossary_on_translate)
        : savedCfg.auto_glossary_on_translate;
    const autoExportNovelPdf =
      cfgDict.auto_export_novel_pdf !== undefined
        ? Boolean(cfgDict.auto_export_novel_pdf)
        : savedCfg.auto_export_novel_pdf !== false;
    const tCfg = buildTranslatorConfig(cfgDict);
    const entries = entriesOverride ?? extractAnyEntries(gameDir, scanJs);

    try {
      library.registerGame(gameDir);
    } catch {
      // ignore
    }

    state.running = true;
    state.done = 0;
    state.total = entries.length;
    state.failedEntries = [];
    const stopSignal: StopSignal = { stopped: false };
    state.stopSignal = stopSignal;

    const fbTag =
      (tCfg.fallbackApiKeys && tCfg.fallbackApiKeys.length > 0) ||
      isLocalOllamaEndpoint(tCfg.fallbackApiBase || '')
        ? ` | 備援=${tCfg.fallbackModel || DEFAULT_DEEPSEEK_MODEL}`
        : '';
    const polishTag = tCfg.twoPass ? ` | 潤色=${tCfg.polishModel || 'gemini-4-hydrogen'}` : '';
    appendLog(
      `開始翻譯：共 ${entries.length} 句 | 風格=${tCfg.styleName || '預設風格'} | 模型=${tCfg.model} (思考=${tCfg.reasoningEffort})${polishTag}${fbTag} | ` +
        `Key=${tCfg.apiKeys.length} | 批=${tCfg.batchSize} | 併發=${tCfg.concurrency}`,
    );

    void (async () => {
      const cache = getGameCache(gameDir);
      const failed: TextEntry[] = [];
      try {
        // Auto-generate per-game glossary before translation when enabled and current game has no glossary entries yet
        if (autoGlossary && !entriesOverride && Object.keys(tCfg.glossary).length === 0 && !stopSignal.stopped) {
          try {
            const terms = isWolfTargetDir(gameDir)
              ? extractWolfTerms(gameDir, 300)
              : isAdvTargetDir(gameDir)
                ? extractAdvTerms(gameDir, 300)
                : extractDatabaseTerms(gameDir, 300);
            if (terms.length > 0) {
              appendLog(`本遊戲尚未建立術語表，正自動呼叫 AI 提取專有名詞（共 ${terms.length} 筆候選）...`);
              const generatedGlossary = await generateGlossaryWithAi(terms, tCfg);
              const parsedGenerated = parseGlossaryText(generatedGlossary);
              const termCount = Object.keys(parsedGenerated).length;
              if (termCount > 0) {
                tCfg.glossary = parsedGenerated;
                fs.writeFileSync(path.join(gameDir, 'glossary.txt'), generatedGlossary, 'utf8');
                saveGameProfile(gameDir, { ...cfgDict, glossary_raw: generatedGlossary, scan_plugins_js: scanJs });
                appendLog(`自動術語表建立完成，共注入 ${termCount} 筆專有名詞對照！`);
              } else {
                appendLog('自動術語提取未產出有效詞條，將直接開始翻譯。');
              }
            }
          } catch (glossErr) {
            appendLog(
              `自動術語生成略過（不影響翻譯）：${glossErr instanceof Error ? glossErr.message : String(glossErr)}`,
            );
          }
        }

        await translateEntries(
          entries,
          tCfg,
          cache,
          (done, total, src, dst) => {
            state.done = done;
            state.total = total;
            if (src) {
              appendLog(`[${done}/${total}] ${dst.replace(/\n/g, ' ').slice(0, 65)}`);
            } else {
              appendLog(dst);
            }
          },
          stopSignal,
          failed,
        );
        state.failedEntries = failed;
        cache.flush();
        const summary = summarizeGameProgress(gameDir, tCfg.targetLang, scanJs);
        library.registerGame(gameDir, {
          cachedCount: summary.translatedCount,
          hasBackup: hasAnyBackup(gameDir),
        });
        if (stopSignal.stopped) {
          appendLog('翻譯已暫停或中止（已完成項目已安全保存於快取）。');
        } else {
          if (summary.untranslatedCount > 0 || failed.length > 0) {
            appendLog(
              `翻譯結束：已譯 ${summary.translatedCount}/${summary.entries.length}，尚有 ${summary.untranslatedCount} 句未譯/失敗（含 ${failed.length} 句本次失敗），可點擊「補譯缺漏」。`,
            );
          } else {
            appendLog('翻譯全部完成，無遺漏或汙染句！');
          }
          if (autoExportNovelPdf && isAdvTargetDir(gameDir) && summary.translatedCount > 0) {
            try {
              const pdfRes = await exportGameNovelPdf(gameDir, cfgDict);
              appendLog(
                `已自動整理並輸出小說 PDF 至遊戲資料夾：${pdfRes.fileName}（共 ${pdfRes.chapterCount} 章、${pdfRes.pageCount} 頁、${pdfRes.charCount.toLocaleString()} 字）`,
              );
            } catch (pdfErr) {
              appendLog(
                `自動輸出小說 PDF 略過：${pdfErr instanceof Error ? pdfErr.message : String(pdfErr)}`,
              );
            }
          }
        }
      } catch (err) {
        appendLog(`翻譯錯誤：${String(err)}`);
      } finally {
        cache.flush();
        state.running = false;
      }
    })();
  };

  // Seed default demo game into library on startup if present (dev/preview workspace)
  if (fs.existsSync(path.join(demoGameDir, 'data', 'System.json'))) {
    try {
      const cache = getGameCache(demoGameDir);
      const cachedCnt = cache.countValid('繁體中文');
      library.registerGame(demoGameDir, {
        cachedCount: cachedCnt,
        hasBackup: hasBackupDir(demoGameDir),
      });
    } catch {
      // ignore
    }
  }

  return {
    paths,
    configPath,
    assetsDir,
    toolsDir,
    webUiDir,
    demoGameDir,
    library,
    devices,
    tunnel,
    remoteStream,
    updater,
    incidents,
    state,
    getActivePort: () => activePort,
    setActivePort: (port: number) => {
      activePort = port;
      state.lanPort = port;
    },
    getLocalHttpsState: () => ({ active: localHttpsActive, port: localHttpsPort }),
    setLocalHttpsState: (active: boolean, port: number) => {
      localHttpsActive = active;
      localHttpsPort = port;
    },
    appendLog,
    resolveGameDir,
    switchActiveGameIfNeeded,
    isLocalAdmin,
    checkCallerAuth,
    ensureCallerRegisteredDevice,
    requireMobileAuth,
    requireLanEnabled,
    getLanStatus: _buildLanStatus,
    _buildLanStatus,
    buildMobileConnectPayload,
    buildTranslatorConfig,
    hasUsableApiAuth,
    sanitizePublicConfigPatch,
    buildPublicConfigPayload,
    validateTranslatableGameDir,
    isWolfTargetDir,
    isAdvTargetDir,
    extractAnyEntries,
    hasAnyBackup,
    getGameCache,
    summarizeGameProgress,
    runTranslationTask,
    exportGameNovelPdf,
    invalidateGameEntryCache: invalidateEntryCache,
    flushCaches: flushAllTranslationCaches,
  };
}

/**
 * Opens an OS-native file picker for selecting a game executable (Game.exe / index.html / etc.)
 * on local Windows / macOS desktop hosts. Returns empty string if cancelled or unsupported headless env.
 */
export function openNativeExePicker(): Promise<{ path: string; cancelled: boolean; unsupported?: boolean }> {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      const psScript = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$f = New-Object System.Windows.Forms.OpenFileDialog',
        '$f.Title = "選擇遊戲執行檔（例如 Game.exe）"',
        '$f.Filter = "遊戲執行檔或專案 (*.exe;*.rpgproject;*.rmmzproject;*.html;*.wolf;*.xp3)|*.exe;*.rpgproject;*.rmmzproject;*.html;*.wolf;*.xp3|所有檔案 (*.*)|*.*"',
        'if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $f.FileName }',
      ].join('; ');
      execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript], { timeout: 120_000 }, (err, stdout) => {
        if (err) {
          resolve({ path: '', cancelled: true });
          return;
        }
        const picked = String(stdout || '').trim();
        resolve({ path: picked, cancelled: !picked });
      });
      return;
    }

    if (process.platform === 'darwin') {
      execFile(
        'osascript',
        ['-e', 'POSIX path of (choose file with prompt "選擇遊戲執行檔或遊戲主檔")'],
        { timeout: 120_000 },
        (err, stdout) => {
          if (err) {
            resolve({ path: '', cancelled: true });
            return;
          }
          const picked = String(stdout || '').trim();
          resolve({ path: picked, cancelled: !picked });
        },
      );
      return;
    }

    resolve({ path: '', cancelled: true, unsupported: true });
  });
}

export { isDirectLocalHostRequest };
