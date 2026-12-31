/**
 * Persistent configuration manager (config.json) + Per-Game Profile (rpgm_game_profile.json).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createBuiltinPromptStyles,
  DEFAULT_STYLE_ID,
  normalizePromptStyles,
  R18_SYSTEM_PROMPT,
  resolveActivePromptStyle,
  type PromptStylePreset,
} from './prompts';

export interface AppConfig {
  game_dir: string;
  api_base: string;
  api_keys_raw: string;
  model: string;
  reasoning_effort: string;
  target_lang: string;
  batch_size: number;
  concurrency: number;
  wrap_width: number;
  two_pass: boolean;
  polish_model: string;
  polish_reasoning_effort: string;
  polish_api_base: string;
  polish_api_keys_raw: string;
  fallback_api_base: string;
  fallback_api_keys_raw: string;
  fallback_model: string;
  agent_model: string;
  agent_reasoning_effort: string;
  auto_replace_font: boolean;
  custom_font_path: string;
  adv_font_scale: number;
  install_qol_plugin: boolean;
  scan_plugins_js: boolean;
  scan_plugins_default_migrated?: boolean;
  auto_glossary_on_translate: boolean;
  auto_export_novel_pdf: boolean;
  glossary_raw: string;
  r18_prompt: string;
  active_style_id: string;
  prompt_styles: PromptStylePreset[];
  remote_https_url: string;
  selected_lan_ip: string;
  lan_https_port: number;
  access_pin_hash: string;
  strict_device_lock: boolean;
  instance_id: string;
  update_repo: string;
  update_token: string;
  update_auto_check: boolean;
  update_dismissed_version: string;
}

export const DEFAULT_CONFIG: AppConfig = {
  game_dir: '',
  api_base: 'https://generativelanguage.googleapis.com/v1beta/openai/',
  api_keys_raw: '',
  model: 'gemini-3.8-flash',
  reasoning_effort: 'low',
  target_lang: '繁體中文',
  batch_size: 20,
  concurrency: 15,
  wrap_width: 24,
  two_pass: true,
  polish_model: 'gemini-4-hydrogen',
  polish_reasoning_effort: 'low',
  polish_api_base: '',
  polish_api_keys_raw: '',
  fallback_api_base: 'https://api.deepseek.com',
  fallback_api_keys_raw: '',
  fallback_model: 'deepseek-chat',
  agent_model: '',
  agent_reasoning_effort: 'high',
  auto_replace_font: true,
  custom_font_path: '',
  adv_font_scale: 100,
  install_qol_plugin: true,
  scan_plugins_js: true,
  scan_plugins_default_migrated: true,
  auto_glossary_on_translate: true,
  auto_export_novel_pdf: true,
  glossary_raw: '# 範例：\n# ハルカ=遙\n',
  r18_prompt: R18_SYSTEM_PROMPT,
  active_style_id: DEFAULT_STYLE_ID,
  prompt_styles: createBuiltinPromptStyles(),
  remote_https_url: '',
  selected_lan_ip: '',
  lan_https_port: 3443,
  access_pin_hash: '',
  strict_device_lock: false,
  instance_id: '',
  update_repo: '',
  update_token: '',
  update_auto_check: true,
  update_dismissed_version: '',
};

const PER_GAME_KEYS: Array<keyof AppConfig> = [
  'glossary_raw',
  'target_lang',
  'wrap_width',
  'adv_font_scale',
  'scan_plugins_js',
];

interface CachedConfigEntry {
  mtimeMs: number;
  size: number;
  cfg: AppConfig;
}

const CONFIG_MEMORY_CACHE = new Map<string, CachedConfigEntry>();

function cloneAppConfig(src: AppConfig): AppConfig {
  return {
    ...src,
    prompt_styles: src.prompt_styles.map((s) => ({ ...s })),
  };
}

function storeCachedConfig(resolvedPath: string, cfg: AppConfig, st?: fs.Stats): void {
  let statObj = st;
  if (!statObj) {
    try {
      statObj = fs.statSync(resolvedPath);
    } catch {
      return;
    }
  }
  if (CONFIG_MEMORY_CACHE.size > 32) {
    const oldest = CONFIG_MEMORY_CACHE.keys().next().value;
    if (oldest) CONFIG_MEMORY_CACHE.delete(oldest);
  }
  CONFIG_MEMORY_CACHE.set(resolvedPath, {
    mtimeMs: statObj.mtimeMs,
    size: statObj.size,
    cfg: cloneAppConfig(cfg),
  });
}

export function loadConfig(configPath: string): AppConfig {
  const resolved = path.resolve(configPath);
  let fileStat: fs.Stats | null = null;
  try {
    fileStat = fs.statSync(resolved);
  } catch {
    fileStat = null;
  }

  // Race-free mtime+size cache: only serve from memory when file exists and is older than 50ms
  // (prevents racy-filesystem same-millisecond overwrites in rapid sequential writes while hitting 100% on normal HTTP traffic)
  if (fileStat && Date.now() - fileStat.mtimeMs > 50) {
    const hit = CONFIG_MEMORY_CACHE.get(resolved);
    if (hit && hit.mtimeMs === fileStat.mtimeMs && hit.size === fileStat.size) {
      return cloneAppConfig(hit.cfg);
    }
  } else if (!fileStat) {
    CONFIG_MEMORY_CACHE.delete(resolved);
  }

  const cfg: AppConfig = {
    ...DEFAULT_CONFIG,
    prompt_styles: createBuiltinPromptStyles(),
  };
  let needsPersist = false;
  let savedRawStyles: unknown = undefined;
  let savedObj: Record<string, unknown> | null = null;
  try {
    if (fileStat) {
      const saved = JSON.parse(fs.readFileSync(resolved, 'utf8'));
      if (saved && typeof saved === 'object') {
        savedObj = saved as Record<string, unknown>;
        savedRawStyles = savedObj.prompt_styles;
        Object.assign(cfg, saved);
      }
    }
  } catch {
    // Fallback to defaults
  }
  // One-time migration: existing config files created before Menu Plugin became default-ON
  if (savedObj && savedObj.scan_plugins_default_migrated !== true) {
    cfg.scan_plugins_js = true;
    cfg.scan_plugins_default_migrated = true;
    needsPersist = true;
  }
  cfg.prompt_styles = normalizePromptStyles(savedRawStyles, cfg.r18_prompt);
  const activeStyle = resolveActivePromptStyle(cfg.prompt_styles, cfg.active_style_id);
  cfg.active_style_id = activeStyle.id;
  cfg.r18_prompt = activeStyle.system_prompt;

  if (!cfg.instance_id || typeof cfg.instance_id !== 'string' || cfg.instance_id.length < 16) {
    cfg.instance_id = `ft_${crypto.randomBytes(12).toString('hex')}`;
    needsPersist = true;
  }
  if (needsPersist) {
    try {
      writeJsonAtomic(resolved, cfg);
      storeCachedConfig(resolved, cfg);
      return cloneAppConfig(cfg);
    } catch {
      // Read-only fallback
    }
  }
  if (fileStat) {
    storeCachedConfig(resolved, cfg, fileStat);
  }
  return cfg;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function saveConfig(configPath: string, data: Partial<AppConfig>): void {
  const resolved = path.resolve(configPath);
  const existing = loadConfig(resolved);
  const merged: AppConfig = {
    ...existing,
    ...data,
    instance_id: existing.instance_id,
    scan_plugins_default_migrated: true,
  };
  merged.prompt_styles = normalizePromptStyles(merged.prompt_styles, merged.r18_prompt);
  const activeStyle = resolveActivePromptStyle(merged.prompt_styles, merged.active_style_id);
  merged.active_style_id = activeStyle.id;
  // Keep legacy r18_prompt synchronized with active style (and update active style if r18_prompt was explicitly changed without prompt_styles)
  if (
    typeof data.r18_prompt === 'string' &&
    data.r18_prompt.trim() &&
    data.prompt_styles === undefined &&
    data.active_style_id === undefined &&
    data.r18_prompt.trim() !== activeStyle.system_prompt.trim()
  ) {
    merged.prompt_styles = merged.prompt_styles.map((s) =>
      s.id === activeStyle.id
        ? { ...s, system_prompt: data.r18_prompt!.trim(), updated_at: new Date().toISOString() }
        : s,
    );
    merged.r18_prompt = data.r18_prompt.trim();
  } else {
    merged.r18_prompt = activeStyle.system_prompt;
  }
  writeJsonAtomic(resolved, merged);
  storeCachedConfig(resolved, merged);
}

export function loadGameProfile(gameDir: string): Partial<AppConfig> {
  const result: Partial<AppConfig> = {};
  if (!gameDir) return result;
  const profilePath = path.join(gameDir, 'rpgm_game_profile.json');
  const glossaryPath = path.join(gameDir, 'glossary.txt');
  try {
    if (fs.existsSync(profilePath)) {
      const data = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
      if (data && typeof data === 'object') {
        Object.assign(result, data);
      }
    } else if (fs.existsSync(glossaryPath)) {
      result.glossary_raw = fs.readFileSync(glossaryPath, 'utf8');
    }
  } catch {
    // Ignore read error
  }
  return result;
}

export function saveGameProfile(gameDir: string, data: Partial<AppConfig>): void {
  if (!gameDir || !fs.existsSync(gameDir) || !fs.statSync(gameDir).isDirectory()) {
    return;
  }
  const profile: Record<string, unknown> = {};
  for (const k of PER_GAME_KEYS) {
    if (k in data) {
      profile[k] = data[k];
    }
  }
  writeJsonAtomic(path.join(gameDir, 'rpgm_game_profile.json'), profile);
}

export interface MaskedApiKeysSummary {
  configured: boolean;
  count: number;
  masked: string;
}

export function maskSingleApiKey(rawKey: string): string {
  const k = rawKey.trim();
  if (!k) return '';
  if (k.length <= 4) {
    return '••••';
  }
  if (k.length <= 8) {
    return '••••' + k.slice(-2);
  }
  return `${k.slice(0, 4)}••••${k.slice(-4)}`;
}

export function isMaskedKeyPlaceholder(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const lines = trimmed.split(/[\r\n,]+/).map((s) => s.trim()).filter(Boolean);
  return lines.length > 0 && lines.every((line) => line.includes('••••') || /^\*+$/.test(line));
}

export function maskApiKeysSummary(raw: string): MaskedApiKeysSummary {
  const keys = String(raw || '')
    .trim()
    .split(/[\r\n,]+/)
    .map((k) => k.trim())
    .filter((k) => k.length > 0 && !/^<.*>$/.test(k));
  if (keys.length === 0) {
    return { configured: false, count: 0, masked: '' };
  }
  const preview = keys.slice(0, 2).map(maskSingleApiKey).join(', ');
  const suffix = keys.length > 2 ? ` (+${keys.length - 2})` : '';
  return {
    configured: true,
    count: keys.length,
    masked: `${preview}${suffix}`,
  };
}

/**
 * Write-only secret update semantics:
 * - If clearFlag === true -> clears stored keys ('').
 * - If incoming is a non-empty, non-masked string -> overwrites stored keys.
 * - Otherwise (omitted, empty string, or masked placeholder) -> preserves existing stored keys.
 */
export function resolveSecretKeyUpdate(
  incoming: unknown,
  existingRaw: string,
  clearFlag?: boolean,
): string {
  if (clearFlag === true) return '';
  if (typeof incoming === 'string') {
    const trimmed = incoming.trim();
    if (trimmed && !isMaskedKeyPlaceholder(trimmed)) {
      return trimmed;
    }
  }
  return existingRaw || '';
}

