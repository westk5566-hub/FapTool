/**
 * Safe RPG Maker MV/MZ `js/plugins.js` parser & updater.
 *
 * Why naive regex + JSON.parse fails on real games:
 * - Comments, trailing commas, or extra JS lines after `var $plugins = [...];`
 *   cause `JSON.parse` to throw, and a `catch { arr = []; }` fallback silently
 *   wipes all game plugins and their parameters — causing `PluginManager.parameters`
 *   to return `{}` and plugins to crash with `SyntaxError: "undefined" is not valid JSON`.
 *
 * This helper evaluates `js/plugins.js` safely inside an isolated Node `vm` context,
 * never wipes an unparseable non-empty file, and auto-recovers original game plugins
 * from `plugins.js.bak` if an earlier tool run left only FapTool plugins behind.
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

export interface RpgmPluginEntry {
  name: string;
  status: boolean;
  description: string;
  parameters: Record<string, unknown>;
  [key: string]: unknown;
}

const FAPTOOL_PLUGIN_NAMES = new Set(['R18Translator_QoL', 'FapTool_MenuTranslate']);

function normalizePluginArray(candidate: unknown): RpgmPluginEntry[] | null {
  if (!Array.isArray(candidate)) return null;
  const out: RpgmPluginEntry[] = [];
  for (const item of candidate) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.name !== 'string') continue;
    const rawParams =
      rec.parameters && typeof rec.parameters === 'object' && !Array.isArray(rec.parameters)
        ? (rec.parameters as Record<string, unknown>)
        : {};
    out.push({
      ...rec,
      name: rec.name,
      status: Boolean(rec.status),
      description: typeof rec.description === 'string' ? rec.description : '',
      parameters: rawParams,
    });
  }
  return out;
}

/**
 * Parses an RPG Maker `js/plugins.js` file safely.
 * Returns `null` if the file contains non-empty content that cannot be parsed cleanly.
 */
export function parsePluginsJs(raw: string): RpgmPluginEntry[] | null {
  const cleaned = String(raw || '').replace(/^\uFEFF/, '').trim();
  if (!cleaned) return [];

  // Primary: evaluate in an isolated VM sandbox (handles comments, trailing commas, ES syntax)
  try {
    const sandbox: Record<string, unknown> = { $plugins: undefined };
    vm.runInNewContext(`${cleaned}\n;this.$plugins = typeof $plugins !== "undefined" ? $plugins : this.$plugins;`, sandbox, {
      timeout: 500,
    });
    const normalized = normalizePluginArray(sandbox.$plugins);
    if (normalized !== null) return normalized;
  } catch {
    // Fall through to strict JSON array extraction fallback
  }

  // Fallback: extract strict JSON array literal
  const eqIdx = cleaned.indexOf('=');
  const startIdx = cleaned.indexOf('[', eqIdx >= 0 ? eqIdx : 0);
  const endIdx = cleaned.lastIndexOf(']');
  if (startIdx >= 0 && endIdx > startIdx) {
    try {
      const parsed = JSON.parse(cleaned.slice(startIdx, endIdx + 1));
      const normalized = normalizePluginArray(parsed);
      if (normalized !== null) return normalized;
    } catch {
      // Unparseable
    }
  }

  return null;
}

function hasOnlyFapToolPlugins(arr: RpgmPluginEntry[]): boolean {
  return arr.length > 0 && arr.every((p) => FAPTOOL_PLUGIN_NAMES.has(p.name));
}

/**
 * Safely upserts a FapTool plugin entry into `<jsDir>/plugins.js` without ever
 * wiping or corrupting existing game plugins and their parameters.
 */
export function upsertFapToolPlugin(
  jsDir: string,
  entry: RpgmPluginEntry,
  options: { placeAtEnd?: boolean } = {},
): RpgmPluginEntry[] {
  const pluginsJs = path.join(jsDir, 'plugins.js');
  const bak = path.join(jsDir, 'plugins.js.bak');

  let arr: RpgmPluginEntry[] = [];

  if (fs.existsSync(pluginsJs)) {
    if (!fs.existsSync(bak)) {
      fs.copyFileSync(pluginsJs, bak);
    }
    const raw = fs.readFileSync(pluginsJs, 'utf8');
    const parsed = parsePluginsJs(raw);

    if (parsed !== null && !hasOnlyFapToolPlugins(parsed)) {
      arr = parsed;
    } else if (fs.existsSync(bak)) {
      // Auto-heal: if plugins.js was previously wiped to only FapTool plugins or corrupted,
      // recover original game plugins from plugins.js.bak and preserve existing FapTool entries.
      const bakParsed = parsePluginsJs(fs.readFileSync(bak, 'utf8'));
      if (bakParsed !== null) {
        const preservedFapTool = (parsed || []).filter((p) => FAPTOOL_PLUGIN_NAMES.has(p.name));
        const existingNames = new Set(bakParsed.map((p) => p.name));
        arr = [...bakParsed];
        for (const fp of preservedFapTool) {
          if (!existingNames.has(fp.name)) {
            arr.push(fp);
          }
        }
      } else if (parsed !== null) {
        arr = parsed;
      } else {
        throw new Error('無法安全解析 js/plugins.js，已中止寫入以保護原本的遊戲外掛設定');
      }
    } else if (parsed !== null) {
      arr = parsed;
    } else {
      throw new Error('無法安全解析 js/plugins.js，已中止寫入以保護原本的遊戲外掛設定');
    }
  }

  if (options.placeAtEnd) {
    arr = arr.filter((p) => p.name !== entry.name);
    arr.push(entry);
  } else {
    const existingIdx = arr.findIndex((p) => p.name === entry.name);
    if (existingIdx >= 0) {
      arr[existingIdx] = entry;
    } else {
      arr.push(entry);
    }
  }

  const output = `// Generated by FapTool\nvar $plugins =\n${JSON.stringify(arr, null, 2)};\n`;
  const tmpPath = `${pluginsJs}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, output, 'utf8');
  fs.renameSync(tmpPath, pluginsJs);
  return arr;
}

/**
 * Checks whether `<jsDir>/plugins.js` was previously damaged, stripped down to only
 * FapTool plugins, or lost original plugin entries/parameters while `<jsDir>/plugins.js.bak`
 * still holds the original game's plugin list.
 * If so, restores the missing entries/parameters + preserves active FapTool plugins atomically.
 * Returns true if a repair was performed.
 */
export function healPluginsJsIfNeeded(jsDir: string): boolean {
  const pluginsJs = path.join(jsDir, 'plugins.js');
  const bak = path.join(jsDir, 'plugins.js.bak');
  if (!fs.existsSync(pluginsJs) || !fs.existsSync(bak)) return false;

  let curParsed: RpgmPluginEntry[] | null = null;
  try {
    curParsed = parsePluginsJs(fs.readFileSync(pluginsJs, 'utf8'));
  } catch {
    curParsed = null;
  }

  let bakParsed: RpgmPluginEntry[] | null = null;
  try {
    bakParsed = parsePluginsJs(fs.readFileSync(bak, 'utf8'));
  } catch {
    bakParsed = null;
  }
  if (!bakParsed || bakParsed.length === 0 || hasOnlyFapToolPlugins(bakParsed)) {
    return false;
  }

  // Case 1: Completely unparseable, empty, or wiped down to only FapTool plugins
  if (curParsed === null || curParsed.length === 0 || hasOnlyFapToolPlugins(curParsed)) {
    const preservedFapTool = (curParsed || []).filter((p) => FAPTOOL_PLUGIN_NAMES.has(p.name));
    const existingNames = new Set(bakParsed.map((p) => p.name));
    const healed: RpgmPluginEntry[] = [...bakParsed];
    for (const fp of preservedFapTool) {
      if (!existingNames.has(fp.name)) {
        healed.push(fp);
      }
    }
    const output = `// Generated by FapTool\nvar $plugins =\n${JSON.stringify(healed, null, 2)};\n`;
    const tmpPath = `${pluginsJs}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, output, 'utf8');
    fs.renameSync(tmpPath, pluginsJs);
    return true;
  }

  // Case 2: Non-FapTool plugin had its parameters wiped to {} compared to plugins.js.bak
  const bakByName = new Map<string, RpgmPluginEntry>();
  for (const bp of bakParsed) {
    if (!FAPTOOL_PLUGIN_NAMES.has(bp.name)) {
      bakByName.set(bp.name.toLowerCase(), bp);
    }
  }
  let changed = false;
  const healed = curParsed.map((cp) => {
    if (FAPTOOL_PLUGIN_NAMES.has(cp.name)) return cp;
    const bp = bakByName.get(cp.name.toLowerCase());
    if (!bp) return cp;
    const curKeys = Object.keys(cp.parameters || {});
    const bakKeys = Object.keys(bp.parameters || {});
    if (curKeys.length === 0 && bakKeys.length > 0) {
      changed = true;
      return { ...cp, parameters: { ...bp.parameters } };
    }
    return cp;
  });

  if (!changed) return false;

  const output = `// Generated by FapTool\nvar $plugins =\n${JSON.stringify(healed, null, 2)};\n`;
  const tmpPath = `${pluginsJs}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, output, 'utf8');
  fs.renameSync(tmpPath, pluginsJs);
  return true;
}

/**
 * Restores a legacy mutated third-party plugin JS file from its `.js.bak` backup if present.
 * Older FapTool versions directly patched `js/plugins/*.js` (which could rename Japanese
 * `PluginManager.parameters['...']` keys and cause `JSON.parse(undefined)` crashes).
 * Returns true if the file was restored.
 */
export function healMutatedPluginFileIfNeeded(pluginJsPath: string): boolean {
  const base = path.basename(pluginJsPath);
  if (
    !base.endsWith('.js') ||
    base === 'R18Translator_QoL.js' ||
    base === 'FapTool_MenuTranslate.js'
  ) {
    return false;
  }
  const bakPath = `${pluginJsPath}.bak`;
  if (!fs.existsSync(bakPath) || !fs.existsSync(pluginJsPath)) return false;
  try {
    const curBuf = fs.readFileSync(pluginJsPath);
    const bakBuf = fs.readFileSync(bakPath);
    if (bakBuf.length === 0 || curBuf.equals(bakBuf)) return false;
    const tmpPath = `${pluginJsPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, bakBuf);
    fs.renameSync(tmpPath, pluginJsPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Extracts `@param` -> `@default` mappings from an RPG Maker MV/MZ plugin's `/*:` / `/*:ja`
 * JSDoc header block (ignoring `/*~struct~` struct blocks).
 */
export function extractPluginHeaderDefaults(pluginSource: string): Record<string, string> {
  const defaults: Record<string, string> = {};
  if (!pluginSource) return defaults;

  // Match plugin metadata blocks /*: or /*:ja / /*:en (NOT /*~struct~)
  const blockRe = /\/\*:([a-zA-Z_-]*)([\s\S]*?)\*\//g;
  const blocks: Array<{ lang: string; body: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(pluginSource)) !== null) {
    blocks.push({ lang: (m[1] || '').toLowerCase(), body: m[2] || '' });
  }
  if (blocks.length === 0) return defaults;

  // Prefer base `/*:` first, then `/*:ja` to fill any missing defaults
  blocks.sort((a, b) => {
    const rank = (l: string) => (l === '' ? 0 : l === 'ja' ? 1 : 2);
    return rank(a.lang) - rank(b.lang);
  });

  const PARAM_CONTEXT_TAGS = new Set([
    'text',
    'desc',
    'type',
    'parent',
    'dir',
    'require',
    'min',
    'max',
    'decimals',
    'option',
    'value',
    'on',
    'off',
    'default',
  ]);

  for (const blk of blocks) {
    const lines = blk.body.split(/\r?\n/);
    let currentParam: string | null = null;
    let collectingDefault = false;

    for (const rawLine of lines) {
      const line = rawLine.replace(/^\s*\*\s?/, '');
      const tagMatch = /^@([a-zA-Z0-9_-]+)(?:\s+(.*))?$/.exec(line.trim());
      if (tagMatch) {
        const tag = tagMatch[1].toLowerCase();
        const rest = (tagMatch[2] ?? '').trimEnd();
        collectingDefault = false;
        if (tag === 'param') {
          currentParam = rest.trim() || null;
        } else if (tag === 'default' && currentParam) {
          if (!Object.prototype.hasOwnProperty.call(defaults, currentParam)) {
            defaults[currentParam] = rest;
            collectingDefault = true;
          }
        } else if (!PARAM_CONTEXT_TAGS.has(tag)) {
          currentParam = null;
        }
      } else if (collectingDefault && currentParam) {
        // Support multi-line JSON @default blocks if the current value starts with { or [ and is incomplete
        const curVal = defaults[currentParam] || '';
        const trimmedStart = curVal.trimStart();
        if (trimmedStart.startsWith('{') || trimmedStart.startsWith('[')) {
          try {
            JSON.parse(curVal);
            collectingDefault = false;
          } catch {
            const trimmedLine = line.trim();
            if (trimmedLine) {
              defaults[currentParam] = `${curVal}\n${line.trimEnd()}`;
            } else {
              collectingDefault = false;
            }
          }
        } else {
          collectingDefault = false;
        }
      }
    }
  }

  return defaults;
}

/**
 * In-memory hydration for `/game/:gid/js/plugins.js`: fills ONLY missing (`undefined`)
 * parameter keys using each enabled plugin's own `@default` metadata header so plugins
 * calling `JSON.parse(parameters['key'])` never crash with `SyntaxError: "undefined" is not valid JSON`.
 * Never overwrites any existing key or modifies disk files.
 * Returns the hydrated JS string if any missing key was filled, otherwise `null`.
 */
export function renderHydratedPluginsJs(jsDir: string): string | null {
  const pluginsJs = path.join(jsDir, 'plugins.js');
  if (!fs.existsSync(pluginsJs)) return null;

  const parsed = parsePluginsJs(fs.readFileSync(pluginsJs, 'utf8'));
  if (!parsed || parsed.length === 0) return null;

  const pluginsSubDir = path.join(jsDir, 'plugins');
  if (!fs.existsSync(pluginsSubDir)) return null;

  let hydratedAny = false;
  const nextEntries = parsed.map((entry) => {
    if (!entry.status || FAPTOOL_PLUGIN_NAMES.has(entry.name)) return entry;
    const pluginFile = path.resolve(pluginsSubDir, `${entry.name}.js`);
    if (
      !pluginFile.startsWith(path.resolve(pluginsSubDir) + path.sep) ||
      !fs.existsSync(pluginFile)
    ) {
      return entry;
    }
    try {
      const src = fs.readFileSync(pluginFile, 'utf8');
      const headerDefaults = extractPluginHeaderDefaults(src);
      const keys = Object.keys(headerDefaults);
      if (keys.length === 0) return entry;

      let entryChanged = false;
      const mergedParams: Record<string, unknown> = { ...(entry.parameters || {}) };
      for (const k of keys) {
        if (
          !Object.prototype.hasOwnProperty.call(mergedParams, k) ||
          mergedParams[k] === undefined
        ) {
          mergedParams[k] = headerDefaults[k];
          entryChanged = true;
        }
      }
      if (!entryChanged) return entry;
      hydratedAny = true;
      return { ...entry, parameters: mergedParams };
    } catch {
      return entry;
    }
  });

  if (!hydratedAny) return null;
  return `// Generated by FapTool (runtime @default param hydration)\nvar $plugins =\n${JSON.stringify(nextEntries, null, 2)};\n`;
}


