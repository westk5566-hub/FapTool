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
  fallback_api_base: string;
  fallback_api_keys_raw: string;
  fallback_model: string;
  auto_replace_font: boolean;
  custom_font_path: string;
  install_qol_plugin: boolean;
  scan_plugins_js: boolean;
  auto_glossary_on_translate: boolean;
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
  fallback_api_base: 'https://api.deepseek.com',
  fallback_api_keys_raw: '',
  fallback_model: 'deepseek-chat',
  auto_replace_font: true,
  custom_font_path: '',
  install_qol_plugin: true,
  scan_plugins_js: false,
  auto_glossary_on_translate: true,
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
  'scan_plugins_js',
];

export function loadConfig(configPath: string): AppConfig {
  const cfg: AppConfig = {
    ...DEFAULT_CONFIG,
    prompt_styles: createBuiltinPromptStyles(),
  };
  let needsPersistInstanceId = false;
  let savedRawStyles: unknown = undefined;
  try {
    if (fs.existsSync(configPath)) {
      const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (saved && typeof saved === 'object') {
        savedRawStyles = (saved as Record<string, unknown>).prompt_styles;
        Object.assign(cfg, saved);
      }
    }
  } catch {
    // Fallback to defaults
  }
  cfg.prompt_styles = normalizePromptStyles(savedRawStyles, cfg.r18_prompt);
  const activeStyle = resolveActivePromptStyle(cfg.prompt_styles, cfg.active_style_id);
  cfg.active_style_id = activeStyle.id;
  cfg.r18_prompt = activeStyle.system_prompt;

  if (!cfg.instance_id || typeof cfg.instance_id !== 'string' || cfg.instance_id.length < 16) {
    cfg.instance_id = `ft_${crypto.randomBytes(12).toString('hex')}`;
    needsPersistInstanceId = true;
  }
  if (needsPersistInstanceId) {
    try {
      writeJsonAtomic(configPath, cfg);
    } catch {
      // Read-only fallback
    }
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
  const existing = loadConfig(configPath);
  const merged: AppConfig = { ...existing, ...data, instance_id: existing.instance_id };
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
  writeJsonAtomic(configPath, merged);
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
