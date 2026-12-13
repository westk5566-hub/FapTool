/**
 * Unity (Mono / IL2CPP / WebGL) game detector, multi-format text extractor,
 * atomic patcher, and backup/restore manager for FapTool.
 *
 * Zero-crash guarantee:
 * - Never mutates binary Unity assets (.assets / .bundle / globalgamemanagers / DLLs).
 * - Safely extracts & patches external text assets (StreamingAssets / Localization JSON,
 *   CSV/TSV, XML, .po, .nani, and XUnity.AutoTranslator key=value .txt files).
 * - Works hand-in-hand with unityBridge.ts (XUnity.AutoTranslator live CustomTranslate
 *   bridge) so binary-packed Mono & IL2CPP games are also fully translatable in real time.
 */

import fs from 'node:fs';
import path from 'node:path';
import { isR18Text } from './prompts';
import type { EntryCategory, TextEntry } from './rpgmParser';

export type UnityEngineType = 'Unity-Mono' | 'Unity-IL2CPP' | 'Unity-WebGL';
export type UnityArch = 'x64' | 'x86' | 'arm64' | 'unknown';
export type UnityTextFormat = 'xunity_txt' | 'json' | 'csv' | 'tsv' | 'xml' | 'po' | 'nani';

export interface UnityTextFile {
  absPath: string;
  relPath: string;
  format: UnityTextFormat;
}

export interface UnityGameInfo {
  rootDir: string;
  title: string;
  engine: UnityEngineType;
  arch: UnityArch;
  unityVersion: string;
  dataDir: string;
  exePath: string;
  webglIndexPath: string;
  hasBepInEx: boolean;
  hasXUnity: boolean;
  xunityConfigPath: string;
  xunityBridgeConfigured: boolean;
  xunityTranslationDir: string;
  staticFiles: UnityTextFile[];
  hasBackup: boolean;
}

export interface DiscoveredUnityGame {
  path: string;
  name: string;
  engine: UnityEngineType;
  data_dir: string;
  is_demo: boolean;
}

export const UNITY_BACKUP_DIR_NAME = '_faptool_unity_backup';
export const FAPTOOL_XUNITY_DICT_FILE = '_FapToolTranslations.txt';

const MAX_STATIC_FILE_BYTES = 12 * 1024 * 1024; // 12 MB safety ceiling per text file
const MAX_STATIC_FILES = 400;

const SKIP_WALK_DIRS = new Set([
  'node_modules',
  '.git',
  '.aistudio',
  '.playwright-cli',
  '__pycache__',
  'dist',
  'covers',
  'data_backup',
  'www_backup',
  UNITY_BACKUP_DIR_NAME,
  'MonoBleedingEdge',
  'Mono',
  'il2cpp_data',
  'Managed',
  'Plugins',
  'Resources',
  'Logs',
  'CrashDumps',
  'Temp',
  'cache',
  'Cache',
]);

// Technical / system filenames to skip during static Unity text scanning
const SKIP_BASENAME_RE =
  /^(?:boot|catalog|settings|config|manifest|link|version|package|package-lock|tsconfig|composer|license|readme|changelog|credits|third[-_]?party|unity|addressables|il2cpp|runtime|streamingassets|build|appinfo|steam_appid|translations_cache|rpgm_game_profile|glossary|doorstop_config|bepinex|autotranslatorconfig|config\.ini|shader|lighting|navmesh|occlusion|assetbundle)/i;

// Technical JSON keys whose string values must NEVER be translated
const TECHNICAL_JSON_KEY_RE =
  /^(?:id|uid|uuid|guid|key|keys|code|path|file|filename|filepath|dir|folder|url|uri|href|src|source|asset|assetname|bundle|prefab|sprite|image|img|icon|texture|tex|material|mat|shader|mesh|model|anim|animation|animator|clip|bone|audio|bgm|bgs|se|me|sfx|voice|vo|sound|movie|video|scene|scenename|level|layer|tag|tags|mask|font|fontname|color|colour|hex|rgb|rgba|hash|sha|md5|crc|version|ver|type|typename|class|classname|namespace|assembly|method|func|function|event|eventid|eventname|trigger|flag|flags|switch|var|variable|param|params|arg|args|cmd|command|opcode|script|expression|formula|regex|pattern|format|encoding|locale|lang|language|region|platform|os|arch|device|resolution|dpi|fps|state|status|mode|enum|index|idx|sort|order|parent|child|ref|target|next|prev|goto|jump|label|anchor|align|pivot|style|theme|skin|cursor|hotkey|shortcut|input|axis|button|action|characterid|charid|actorid|npcid|itemid|skillid|questid|mapid|groupid|categoryid|tableid|entryid|rowkey)$/i;

// Technical CSV/TSV column headers to skip
const TECHNICAL_COLUMN_RE =
  /^(?:id|uid|uuid|guid|key|cmd|command|arg\d*|param\d*|wait|waittype|type|flag|switch|var|variable|sprite|image|img|icon|bg|background|bgm|se|sfx|voice|vo|sound|audio|movie|video|file|path|asset|prefab|scene|layer|pos|position|x|y|z|scale|alpha|color|colour|fade|time|duration|speed|ease|loop|anim|animation|face|pose|emotion|expression|charid|characterid|actorid|event|label|jump|goto|next|cond|condition|comment|note|memo|debug|status|state|en|english|ko|korean|zh|zh-tw|zh-cn|zh_tw|zh_cn|cn|tw)$/i;

// String values that look like paths, identifiers, URLs, hex codes, or formulas
const NON_TEXT_VALUE_RE =
  /^(?:https?:\/\/|mailto:|file:\/\/|#[0-9a-fA-F]{3,8}$|0x[0-9a-fA-F]+$|[A-Za-z]:\\|\/[\w./-]+$|\.\.?\/|[\w.-]+\.(?:png|jpg|jpeg|webp|gif|bmp|tga|psd|wav|ogg|mp3|m4a|mp4|webm|avi|mov|ttf|otf|woff2?|json|xml|csv|tsv|txt|yaml|yml|ini|cfg|dll|exe|so|dylib|bundle|assets|unity3d|prefab|mat|shader|anim|controller|fbx|obj|wasm|js|css|html)$)/i;

const ASCII_IDENTIFIER_RE = /^[A-Za-z0-9_./:@$#+-]+$/;
const HAS_CJK_OR_KANA_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;
const HAS_LETTER_RE = /[A-Za-z\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;
const UNITY_VERSION_RE = /\b((?:20\d\d|6000|5)\.\d+\.\d+[a-z]\d+)\b/;

export function isUnityEngine(engine: string | undefined | null): boolean {
  return typeof engine === 'string' && engine.startsWith('Unity');
}

function readPeArchitecture(exePath: string): UnityArch {
  try {
    const fd = fs.openSync(exePath, 'r');
    try {
      const header = Buffer.alloc(1024);
      const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
      if (bytesRead < 64 || header[0] !== 0x4d || header[1] !== 0x5a) return 'unknown'; // 'MZ'
      const peOffset = header.readUInt32LE(0x3c);
      if (peOffset < 0 || peOffset > 1024 * 1024) return 'unknown';
      const peBuf = Buffer.alloc(6);
      const peRead = fs.readSync(fd, peBuf, 0, 6, peOffset);
      if (peRead < 6) return 'unknown';
      if (peBuf[0] !== 0x50 || peBuf[1] !== 0x45 || peBuf[2] !== 0 || peBuf[3] !== 0) return 'unknown';
      const machine = peBuf.readUInt16LE(4);
      if (machine === 0x8664) return 'x64';
      if (machine === 0x014c) return 'x86';
      if (machine === 0xaa64) return 'arm64';
      return 'unknown';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return 'unknown';
  }
}

function readUnityVersionFromDataDir(dataDir: string): string {
  const candidates = ['globalgamemanagers', 'data.unity3d', 'mainData', 'level0', 'resources.assets'];
  for (const name of candidates) {
    const fp = path.join(dataDir, name);
    if (!fs.existsSync(fp)) continue;
    try {
      const fd = fs.openSync(fp, 'r');
      try {
        const buf = Buffer.alloc(4096);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        const ascii = buf.subarray(0, n).toString('latin1');
        const m = UNITY_VERSION_RE.exec(ascii);
        if (m) return m[1];
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      continue;
    }
  }
  return '';
}

function isUnityDataDir(dirPath: string): boolean {
  try {
    if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) return false;
    const markers = [
      'globalgamemanagers',
      'data.unity3d',
      'resources.assets',
      'sharedassets0.assets',
      'level0',
      'mainData',
      'boot.config',
      'Managed',
      'il2cpp_data',
    ];
    let hits = 0;
    for (const marker of markers) {
      if (fs.existsSync(path.join(dirPath, marker))) {
        hits++;
        if (
          marker === 'globalgamemanagers' ||
          marker === 'data.unity3d' ||
          marker === 'resources.assets' ||
          marker === 'il2cpp_data'
        ) {
          return true;
        }
      }
    }
    return hits >= 2;
  } catch {
    return false;
  }
}

function findUnityWebGlBuildDir(rootDir: string): { indexPath: string; buildDir: string } | null {
  const indexPath = path.join(rootDir, 'index.html');
  const buildDir = path.join(rootDir, 'Build');
  if (!fs.existsSync(indexPath) || !fs.existsSync(buildDir)) return null;
  try {
    if (!fs.statSync(indexPath).isFile() || !fs.statSync(buildDir).isDirectory()) return null;
    const files = fs.readdirSync(buildDir);
    const hasUnityWebGlArtifact = files.some((f) =>
      /\.(?:wasm|framework\.js|loader\.js|unityweb|data)(?:\.(?:gz|br))?$/i.test(f),
    );
    if (hasUnityWebGlArtifact) {
      return { indexPath, buildDir };
    }
  } catch {
    return null;
  }
  return null;
}

function findUnityDesktopLayout(rootDir: string): {
  resolvedRoot: string;
  dataDir: string;
  exePath: string;
  title: string;
  engine: 'Unity-Mono' | 'Unity-IL2CPP';
} | null {
  const checkSingleDir = (dir: string) => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }

    const dataDirs = entries
      .filter((e) => e.isDirectory() && e.name.endsWith('_Data'))
      .map((e) => path.join(dir, e.name))
      .filter((p) => isUnityDataDir(p));

    if (dataDirs.length === 0) return null;

    // Prefer the *_Data folder that has a matching <Name>.exe
    let chosenDataDir = dataDirs[0];
    let chosenExe = '';
    for (const dd of dataDirs) {
      const baseName = path.basename(dd).slice(0, -5); // strip '_Data'
      const matchingExe = path.join(dir, `${baseName}.exe`);
      if (fs.existsSync(matchingExe) && fs.statSync(matchingExe).isFile()) {
        chosenDataDir = dd;
        chosenExe = matchingExe;
        break;
      }
    }
    if (!chosenExe) {
      const exes = entries
        .filter(
          (e) =>
            e.isFile() &&
            e.name.toLowerCase().endsWith('.exe') &&
            !/^(?:unitycrashhandler|crashhandler|unins|setup|bepinex|reipatcher)/i.test(e.name),
        )
        .map((e) => path.join(dir, e.name));
      if (exes.length > 0) chosenExe = exes[0];
    }

    const hasIl2Cpp =
      fs.existsSync(path.join(dir, 'GameAssembly.dll')) ||
      fs.existsSync(path.join(dir, 'GameAssembly.so')) ||
      fs.existsSync(path.join(chosenDataDir, 'il2cpp_data'));
    const engine: 'Unity-Mono' | 'Unity-IL2CPP' = hasIl2Cpp ? 'Unity-IL2CPP' : 'Unity-Mono';
    const dataBaseTitle = path.basename(chosenDataDir).slice(0, -5).trim();
    const title = dataBaseTitle || path.basename(dir);

    return {
      resolvedRoot: dir,
      dataDir: chosenDataDir,
      exePath: chosenExe,
      title,
      engine,
    };
  };

  const direct = checkSingleDir(rootDir);
  if (direct) return direct;

  // Support 1-level wrapper directory from unzip (e.g. RJ123456/GameFolder/Game_Data)
  try {
    const subs = fs.readdirSync(rootDir, { withFileTypes: true });
    for (const sub of subs) {
      if (!sub.isDirectory() || SKIP_WALK_DIRS.has(sub.name) || sub.name.startsWith('.')) continue;
      const nested = checkSingleDir(path.join(rootDir, sub.name));
      if (nested) return nested;
    }
  } catch {
    // ignore
  }
  return null;
}

export function normalizeXUnityLangCode(targetLang: string): string {
  const low = (targetLang || '').trim().toLowerCase();
  if (low.includes('簡') || low === 'zh-cn' || low === 'zh_cn' || low === 'zh-hans') return 'zh-CN';
  if (low.includes('英') || low === 'en' || low.startsWith('en-')) return 'en';
  if (low.includes('韓') || low === 'ko' || low.startsWith('ko-')) return 'ko';
  return 'zh-TW';
}

function detectXUnityStatus(rootDir: string): {
  hasBepInEx: boolean;
  hasXUnity: boolean;
  configPath: string;
  bridgeConfigured: boolean;
  translationDir: string;
} {
  const bepCoreCandidates = [
    path.join(rootDir, 'BepInEx', 'core', 'BepInEx.Core.dll'),
    path.join(rootDir, 'BepInEx', 'core', 'BepInEx.dll'),
    path.join(rootDir, 'BepInEx', 'core', 'BepInEx.Unity.IL2CPP.dll'),
    path.join(rootDir, 'BepInEx', 'core', 'BepInEx.Unity.Mono.dll'),
  ];
  const hasBepInEx = bepCoreCandidates.some((p) => fs.existsSync(p));

  const xunityPluginCandidates = [
    path.join(rootDir, 'BepInEx', 'plugins', 'XUnity.AutoTranslator', 'XUnity.AutoTranslator.Plugin.Core.dll'),
    path.join(rootDir, 'BepInEx', 'plugins', 'XUnity.AutoTranslator', 'XUnity.AutoTranslator.Plugin.BepInEx-IL2CPP.dll'),
    path.join(rootDir, 'BepInEx', 'plugins', 'XUnity.AutoTranslator.Plugin.Core.dll'),
    path.join(rootDir, 'AutoTranslator', 'XUnity.AutoTranslator.Plugin.Core.dll'),
  ];
  const hasXUnity = xunityPluginCandidates.some((p) => fs.existsSync(p));

  const configCandidates = [
    path.join(rootDir, 'BepInEx', 'config', 'AutoTranslatorConfig.ini'),
    path.join(rootDir, 'AutoTranslator', 'Config.ini'),
  ];
  const existingConfig = configCandidates.find((p) => fs.existsSync(p)) || '';
  const configPath =
    existingConfig ||
    (hasBepInEx || !fs.existsSync(path.join(rootDir, 'AutoTranslator'))
      ? path.join(rootDir, 'BepInEx', 'config', 'AutoTranslatorConfig.ini')
      : path.join(rootDir, 'AutoTranslator', 'Config.ini'));

  let bridgeConfigured = false;
  if (existingConfig) {
    try {
      const ini = fs.readFileSync(existingConfig, 'utf8');
      bridgeConfigured =
        /^\s*Endpoint\s*=\s*CustomTranslate\s*$/im.test(ini) &&
        /\/api\/unity\/translate/i.test(ini);
    } catch {
      bridgeConfigured = false;
    }
  }

  const translationDir =
    fs.existsSync(path.join(rootDir, 'AutoTranslator', 'Translation')) && !hasBepInEx
      ? path.join(rootDir, 'AutoTranslator', 'Translation')
      : path.join(rootDir, 'BepInEx', 'Translation');

  return { hasBepInEx, hasXUnity, configPath, bridgeConfigured, translationDir };
}

function collectUnityStaticFiles(rootDir: string, dataDir: string): UnityTextFile[] {
  const found: UnityTextFile[] = [];
  const seen = new Set<string>();

  const pushFile = (absPath: string, format: UnityTextFormat) => {
    if (found.length >= MAX_STATIC_FILES) return;
    const norm = path.resolve(absPath);
    if (seen.has(norm)) return;
    try {
      const st = fs.statSync(norm);
      if (!st.isFile() || st.size === 0 || st.size > MAX_STATIC_FILE_BYTES) return;
    } catch {
      return;
    }
    seen.add(norm);
    found.push({
      absPath: norm,
      relPath: path.relative(rootDir, norm).replace(/\\/g, '/'),
      format,
    });
  };

  // 1. Scan XUnity.AutoTranslator Translation/**/Text/*.txt files
  for (const transRoot of [
    path.join(rootDir, 'BepInEx', 'Translation'),
    path.join(rootDir, 'AutoTranslator', 'Translation'),
  ]) {
    if (!fs.existsSync(transRoot)) continue;
    const walkXUnity = (dir: string, depth: number) => {
      if (depth > 4 || found.length >= MAX_STATIC_FILES) return;
      let ents: fs.Dirent[] = [];
      try {
        ents = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of ents) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walkXUnity(full, depth + 1);
        } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.txt')) {
          if (ent.name === FAPTOOL_XUNITY_DICT_FILE) continue;
          if (/substitution|preprocess|postprocess|resizer/i.test(ent.name)) continue;
          pushFile(full, 'xunity_txt');
        }
      }
    };
    walkXUnity(transRoot, 0);
  }

  // 2. Scan safe text asset directories (StreamingAssets + common external localization/scenario folders)
  const candidateRoots = [
    path.join(dataDir, 'StreamingAssets'),
    path.join(rootDir, 'StreamingAssets'),
    path.join(rootDir, 'Localization'),
    path.join(rootDir, 'Localizations'),
    path.join(rootDir, 'Text'),
    path.join(rootDir, 'Texts'),
    path.join(rootDir, 'Scenario'),
    path.join(rootDir, 'Scenarios'),
    path.join(rootDir, 'Dialogue'),
    path.join(rootDir, 'Dialogues'),
    path.join(rootDir, 'Script'),
    path.join(rootDir, 'Scripts'),
    path.join(rootDir, 'Data'),
    path.join(rootDir, 'lang'),
    path.join(rootDir, 'Language'),
    path.join(rootDir, 'Languages'),
  ];

  const walkTextAssets = (dir: string, depth: number) => {
    if (depth > 5 || found.length >= MAX_STATIC_FILES) return;
    if (!fs.existsSync(dir)) return;
    let ents: fs.Dirent[] = [];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      if (found.length >= MAX_STATIC_FILES) break;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_WALK_DIRS.has(ent.name) || ent.name.startsWith('.')) continue;
        walkTextAssets(full, depth + 1);
        continue;
      }
      if (!ent.isFile()) continue;
      if (SKIP_BASENAME_RE.test(ent.name)) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (ext === '.json') pushFile(full, 'json');
      else if (ext === '.csv') pushFile(full, 'csv');
      else if (ext === '.tsv') pushFile(full, 'tsv');
      else if (ext === '.xml') pushFile(full, 'xml');
      else if (ext === '.po') pushFile(full, 'po');
      else if (ext === '.nani') pushFile(full, 'nani');
    }
  };

  for (const cand of candidateRoots) {
    if (cand && fs.existsSync(cand)) {
      walkTextAssets(cand, 0);
    }
  }

  found.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return found;
}

export function inspectUnityGame(gameRoot: string): UnityGameInfo | null {
  let root = path.resolve(gameRoot);
  if (!fs.existsSync(root)) return null;
  if (fs.statSync(root).isFile()) {
    root = path.dirname(root);
  }
  if (!fs.statSync(root).isDirectory()) return null;

  // Check Desktop Unity (Mono / IL2CPP) first
  const desktop = findUnityDesktopLayout(root);
  if (desktop) {
    const xunity = detectXUnityStatus(desktop.resolvedRoot);
    const staticFiles = collectUnityStaticFiles(desktop.resolvedRoot, desktop.dataDir);
    const backupDir = path.join(desktop.resolvedRoot, UNITY_BACKUP_DIR_NAME);
    return {
      rootDir: desktop.resolvedRoot,
      title: desktop.title,
      engine: desktop.engine,
      arch: desktop.exePath ? readPeArchitecture(desktop.exePath) : 'unknown',
      unityVersion: readUnityVersionFromDataDir(desktop.dataDir),
      dataDir: desktop.dataDir,
      exePath: desktop.exePath,
      webglIndexPath: '',
      hasBepInEx: xunity.hasBepInEx,
      hasXUnity: xunity.hasXUnity,
      xunityConfigPath: xunity.configPath,
      xunityBridgeConfigured: xunity.bridgeConfigured,
      xunityTranslationDir: xunity.translationDir,
      staticFiles,
      hasBackup: fs.existsSync(backupDir) && fs.statSync(backupDir).isDirectory(),
    };
  }

  // Check Unity WebGL
  const webgl = findUnityWebGlBuildDir(root);
  if (webgl) {
    const staticFiles = collectUnityStaticFiles(root, root);
    const backupDir = path.join(root, UNITY_BACKUP_DIR_NAME);
    let title = path.basename(root);
    try {
      const html = fs.readFileSync(webgl.indexPath, 'utf8');
      const m = /<title>([^<]{1,120})<\/title>/i.exec(html);
      if (m && m[1].trim() && !/^unity webgl player$/i.test(m[1].trim())) {
        title = m[1].trim().replace(/^Unity WebGL Player\s*\|\s*/i, '').trim() || title;
      }
    } catch {
      // keep folder name
    }
    return {
      rootDir: root,
      title,
      engine: 'Unity-WebGL',
      arch: 'unknown',
      unityVersion: '',
      dataDir: webgl.buildDir,
      exePath: '',
      webglIndexPath: webgl.indexPath,
      hasBepInEx: false,
      hasXUnity: false,
      xunityConfigPath: '',
      xunityBridgeConfigured: false,
      xunityTranslationDir: '',
      staticFiles,
      hasBackup: fs.existsSync(backupDir) && fs.statSync(backupDir).isDirectory(),
    };
  }

  return null;
}

export function detectUnityEngine(gameRoot: string): UnityEngineType | null {
  const info = inspectUnityGame(gameRoot);
  return info ? info.engine : null;
}

export function discoverUnityGames(rootDirs: string[], maxDepth = 3): DiscoveredUnityGame[] {
  const results: DiscoveredUnityGame[] = [];
  const seenRoots = new Set<string>();

  const walk = (dir: string, depth: number) => {
    const resolved = path.resolve(dir);
    if (!fs.existsSync(resolved)) return;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      return;
    }
    if (!stat.isDirectory()) return;

    // Direct check (non-nested) to avoid duplicate wrapper hits
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(resolved, { withFileTypes: true });
    } catch {
      return;
    }

    const hasDirectUnityData = entries.some(
      (e) => e.isDirectory() && e.name.endsWith('_Data') && isUnityDataDir(path.join(resolved, e.name)),
    );
    const hasDirectWebGl = findUnityWebGlBuildDir(resolved) !== null;

    if (hasDirectUnityData || hasDirectWebGl) {
      const info = inspectUnityGame(resolved);
      if (info && !seenRoots.has(info.rootDir)) {
        seenRoots.add(info.rootDir);
        results.push({
          path: info.rootDir,
          name: info.title,
          engine: info.engine,
          data_dir: info.dataDir,
          is_demo: false,
        });
      }
      return; // Do not recurse inside an already detected Unity game
    }

    if (depth >= maxDepth) return;
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (SKIP_WALK_DIRS.has(ent.name) || ent.name.startsWith('.') || ent.name.endsWith('_backup')) continue;
      walk(path.join(resolved, ent.name), depth + 1);
    }
  };

  for (const r of rootDirs) {
    if (r) walk(r, 0);
  }
  results.sort((a, b) => a.name.localeCompare(b.name));
  return results;
}

// ---------------------------------------------------------------------------
// Translatable string heuristics (conservative & safe against code/key corruption)
// ---------------------------------------------------------------------------
export function shouldTranslateUnityText(raw: unknown, keyHint = ''): raw is string {
  if (typeof raw !== 'string') return false;
  if (keyHint && TECHNICAL_JSON_KEY_RE.test(keyHint.trim())) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4000) return false;
  if (!HAS_LETTER_RE.test(trimmed)) return false;
  if (NON_TEXT_VALUE_RE.test(trimmed)) return false;
  // Never translate JSON objects/arrays embedded inside strings
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') return false;
    } catch {
      // e.g. "[選項] 你好" is fine
    }
  }
  // If it contains Japanese/CJK/Korean, it is almost certainly real natural-language text
  if (HAS_CJK_OR_KANA_RE.test(trimmed)) return true;

  // For pure ASCII / English strings: require whitespace (sentence/phrase) and reject code identifiers
  if (ASCII_IDENTIFIER_RE.test(trimmed)) return false;
  if (!/\s/.test(trimmed)) return false;
  // Require at least 2 ASCII words with alphabetic chars
  const words = trimmed.match(/[A-Za-z]{2,}/g) || [];
  return words.length >= 2;
}

function classifyUnityText(text: string): EntryCategory {
  if (isR18Text(text)) return 'r18';
  const stripped = text.trim();
  if (
    stripped.length >= 18 ||
    /[。！？…「」『』\n]/.test(stripped) ||
    /[.!?]$/.test(stripped)
  ) {
    return 'dialogue';
  }
  return 'ui';
}

// ---------------------------------------------------------------------------
// XUnity.AutoTranslator key=value escape/unescape helpers
// ---------------------------------------------------------------------------
export function escapeXUnityLinePart(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/=/g, '\\=');
}

export function unescapeXUnityLinePart(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      const next = text[i + 1];
      if (next === 'n') {
        out += '\n';
        i++;
        continue;
      }
      if (next === 'r') {
        out += '\r';
        i++;
        continue;
      }
      if (next === '=') {
        out += '=';
        i++;
        continue;
      }
      if (next === '\\') {
        out += '\\';
        i++;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

export function splitXUnityKeyValue(line: string): [string, string] | null {
  // Find first unescaped '='
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') {
      i++;
      continue;
    }
    if (line[i] === '=') {
      return [line.slice(0, i), line.slice(i + 1)];
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// RFC-4180 CSV / TSV parser & serializer (preserves quotes & embedded newlines)
// ---------------------------------------------------------------------------
export function parseDelimitedTable(raw: string, delimiter: ',' | '\t'): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  const text = raw.replace(/^\uFEFF/, '');

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

export function serializeDelimitedTable(rows: string[][], delimiter: ',' | '\t'): string {
  const needsQuote = (s: string) =>
    s.includes(delimiter) || s.includes('"') || s.includes('\n') || s.includes('\r');
  return rows
    .map((r) =>
      r
        .map((c) => (needsQuote(c) ? `"${c.replace(/"/g, '""')}"` : c))
        .join(delimiter),
    )
    .join('\r\n');
}

// ---------------------------------------------------------------------------
// Per-format Visitor (Extract + Patch)
// ---------------------------------------------------------------------------
type TextVisitor = (text: string, category: EntryCategory) => string | null;

function visitJsonValue(val: unknown, visitor: TextVisitor, keyHint = ''): unknown {
  if (typeof val === 'string') {
    if (shouldTranslateUnityText(val, keyHint)) {
      const next = visitor(val, classifyUnityText(val));
      return next !== null ? next : val;
    }
    return val;
  }
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      val[i] = visitJsonValue(val[i], visitor, keyHint);
    }
    return val;
  }
  if (val && typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    for (const k of Object.keys(obj)) {
      if (TECHNICAL_JSON_KEY_RE.test(k.trim())) continue;
      obj[k] = visitJsonValue(obj[k], visitor, k);
    }
    return obj;
  }
  return val;
}

function unescapeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function escapeXmlEntities(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function processFileContent(
  format: UnityTextFormat,
  rawContent: string,
  visitor: TextVisitor,
): { modifiedContent: string; replacedCount: number } {
  let replacedCount = 0;
  const wrappedVisitor: TextVisitor = (text, cat) => {
    const res = visitor(text, cat);
    if (res !== null && res !== text) {
      replacedCount++;
      return res;
    }
    return null;
  };

  if (format === 'json') {
    const cleaned = rawContent.replace(/^\uFEFF/, '');
    const data = JSON.parse(cleaned);
    visitJsonValue(data, wrappedVisitor);
    const out = replacedCount > 0 ? JSON.stringify(data, null, 2) : rawContent;
    if (replacedCount > 0) JSON.parse(out); // Round-trip safety check
    return { modifiedContent: out, replacedCount };
  }

  if (format === 'csv' || format === 'tsv') {
    const delim: ',' | '\t' = format === 'tsv' ? '\t' : ',';
    const rows = parseDelimitedTable(rawContent, delim);
    if (rows.length === 0) return { modifiedContent: rawContent, replacedCount: 0 };

    // Detect if row 0 looks like a header row
    const headerRow = rows[0];
    const hasHeader = headerRow.every((cell) => cell.length <= 40 && !/[。！？]/.test(cell));
    const skippedCols = new Set<number>();
    if (hasHeader) {
      headerRow.forEach((h, idx) => {
        const cleanH = h.trim().replace(/^\*/, '');
        if (TECHNICAL_COLUMN_RE.test(cleanH)) skippedCols.add(idx);
      });
    }

    const startRow = hasHeader ? 1 : 0;
    for (let r = startRow; r < rows.length; r++) {
      const row = rows[r];
      // Skip comment rows starting with // or #
      if (row[0] && /^\s*(?:\/\/|#)/.test(row[0])) continue;
      for (let c = 0; c < row.length; c++) {
        if (skippedCols.has(c)) continue;
        const val = row[c];
        // For CSV/TSV, require CJK/Kana OR non-technical multi-word English so command/ID columns are never broken
        if (shouldTranslateUnityText(val)) {
          const next = wrappedVisitor(val, classifyUnityText(val));
          if (next !== null) row[c] = next;
        }
      }
    }
    const out = replacedCount > 0 ? serializeDelimitedTable(rows, delim) : rawContent;
    return { modifiedContent: out, replacedCount };
  }

  if (format === 'xunity_txt') {
    const eol = rawContent.includes('\r\n') ? '\r\n' : '\n';
    const lines = rawContent.replace(/^\uFEFF/, '').split(/\r?\n/);
    const outLines = lines.map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#')) return line;
      const pair = splitXUnityKeyValue(line);
      if (!pair) return line;
      const [rawKey, rawVal] = pair;
      const src = unescapeXUnityLinePart(rawKey);
      if (!shouldTranslateUnityText(src)) return line;
      const next = wrappedVisitor(src, classifyUnityText(src));
      if (next !== null) {
        return `${rawKey}=${escapeXUnityLinePart(next)}`;
      }
      // Keep original line untouched if not replaced
      void rawVal;
      return line;
    });
    return { modifiedContent: replacedCount > 0 ? outLines.join(eol) : rawContent, replacedCount };
  }

  if (format === 'xml') {
    const out = rawContent.replace(/>([^<>]+)</g, (full, inner: string) => {
      const leading = /^\s*/.exec(inner)?.[0] || '';
      const trailing = /\s*$/.exec(inner)?.[0] || '';
      const core = inner.trim();
      if (!core) return full;
      const unescaped = unescapeXmlEntities(core);
      if (!shouldTranslateUnityText(unescaped)) return full;
      const next = wrappedVisitor(unescaped, classifyUnityText(unescaped));
      if (next !== null) {
        return `>${leading}${escapeXmlEntities(next)}${trailing}<`;
      }
      return full;
    });
    return { modifiedContent: replacedCount > 0 ? out : rawContent, replacedCount };
  }

  if (format === 'po') {
    // Simple, safe Gettext .po parser for single-line & multi-line msgid/msgstr pairs
    const eol = rawContent.includes('\r\n') ? '\r\n' : '\n';
    const blocks = rawContent.replace(/^\uFEFF/, '').split(/\r?\n\r?\n/);
    const outBlocks = blocks.map((block) => {
      const idMatch = /^msgid\s+"((?:[^"\\]|\\.)*)"/m.exec(block);
      if (!idMatch || !idMatch[1]) return block;
      const src = idMatch[1]
        .replace(/\\n/g, '\n')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
      if (!shouldTranslateUnityText(src)) return block;
      const next = wrappedVisitor(src, classifyUnityText(src));
      if (next !== null) {
        const escaped = next
          .replace(/\\/g, '\\\\')
          .replace(/"/g, '\\"')
          .replace(/\n/g, '\\n');
        return block.replace(/^msgstr\s+"(?:[^"\\]|\\.)*"/m, `msgstr "${escaped}"`);
      }
      return block;
    });
    return { modifiedContent: replacedCount > 0 ? outBlocks.join(eol + eol) : rawContent, replacedCount };
  }

  if (format === 'nani') {
    // Naninovel dialogue script (.nani): skip @commands, #labels, ;comments
    const eol = rawContent.includes('\r\n') ? '\r\n' : '\n';
    const lines = rawContent.replace(/^\uFEFF/, '').split(/\r?\n/);
    const outLines = lines.map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('@') || trimmed.startsWith('#') || trimmed.startsWith(';')) {
        return line;
      }
      // Speaker prefix format: "CharName: dialogue text"
      const colonMatch = /^([A-Za-z0-9_.-]+(?:\.[A-Za-z0-9_.-]+)?:\s+)(.+)$/.exec(line);
      if (colonMatch) {
        const prefix = colonMatch[1];
        const body = colonMatch[2];
        if (shouldTranslateUnityText(body)) {
          const next = wrappedVisitor(body, classifyUnityText(body));
          if (next !== null) return `${prefix}${next}`;
        }
        return line;
      }
      if (shouldTranslateUnityText(trimmed)) {
        const next = wrappedVisitor(trimmed, classifyUnityText(trimmed));
        if (next !== null) return line.replace(trimmed, next);
      }
      return line;
    });
    return { modifiedContent: replacedCount > 0 ? outLines.join(eol) : rawContent, replacedCount };
  }

  return { modifiedContent: rawContent, replacedCount: 0 };
}

function resolveUnitySourceFile(rootDir: string, file: UnityTextFile): string {
  const backupPath = path.join(rootDir, UNITY_BACKUP_DIR_NAME, ...file.relPath.split('/'));
  if (fs.existsSync(backupPath) && fs.statSync(backupPath).isFile()) {
    return backupPath;
  }
  return file.absPath;
}

export function extractUnityEntries(gameRoot: string): TextEntry[] {
  const info = inspectUnityGame(gameRoot);
  if (!info) {
    throw new Error(`找不到 Unity 遊戲結構（缺少 *_Data 目錄或 WebGL Build）：${gameRoot}`);
  }

  const seen = new Map<string, number>();
  const ordered: TextEntry[] = [];

  const collect: TextVisitor = (text, category) => {
    const idx = seen.get(text);
    if (idx === undefined) {
      seen.set(text, ordered.length);
      ordered.push({ text, category });
    } else if (category === 'r18' && ordered[idx].category !== 'r18') {
      ordered[idx].category = 'r18';
    }
    return null;
  };

  for (const file of info.staticFiles) {
    try {
      const srcPath = resolveUnitySourceFile(info.rootDir, file);
      const raw = fs.readFileSync(srcPath, 'utf8');
      processFileContent(file.format, raw, collect);
    } catch {
      // Skip malformed individual files safely
    }
  }

  return ordered;
}

export function extractUnityTerms(gameRoot: string, limit = 300): string[] {
  const entries = extractUnityEntries(gameRoot);
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const e of entries) {
    if (terms.length >= limit) break;
    const s = e.text.trim();
    if (s.length >= 2 && s.length <= 24 && !/[。！？\n]/.test(s) && !seen.has(s)) {
      seen.add(s);
      terms.push(s);
    }
  }
  return terms;
}

export function hasUnityBackup(gameRoot: string): boolean {
  const info = inspectUnityGame(gameRoot);
  return Boolean(info?.hasBackup);
}

/**
 * Exports validated FapTool translations into BepInEx/Translation/<lang>/Text/_FapToolTranslations.txt
 * so XUnity.AutoTranslator picks them up immediately without incurring any runtime LLM cost.
 */
export function exportFapToolXUnityDictionary(
  gameRoot: string,
  translations: Record<string, string>,
  targetLang = '繁體中文',
): { path: string; count: number } | null {
  const info = inspectUnityGame(gameRoot);
  if (!info || info.engine === 'Unity-WebGL') return null;

  const langCode = normalizeXUnityLangCode(targetLang);
  const textDir = path.join(info.xunityTranslationDir, langCode, 'Text');
  fs.mkdirSync(textDir, { recursive: true });
  const dictPath = path.join(textDir, FAPTOOL_XUNITY_DICT_FILE);

  const lines: string[] = [
    '// Auto-generated by FapTool — validated translations synced from translations_cache.json',
  ];
  let count = 0;
  for (const [src, dst] of Object.entries(translations)) {
    if (!src || !dst || !dst.trim() || src === dst) continue;
    lines.push(`${escapeXUnityLinePart(src)}=${escapeXUnityLinePart(dst)}`);
    count++;
  }

  const tmpPath = `${dictPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, lines.join('\r\n') + '\r\n', 'utf8');
  fs.renameSync(tmpPath, dictPath);
  return { path: dictPath, count };
}

export function patchUnityGame(
  gameRoot: string,
  translations: Record<string, string>,
  options: {
    createBackup?: boolean;
    targetLang?: string;
    exportXUnityDict?: boolean;
  } = {},
): {
  files_modified: number;
  strings_replaced: number;
  xunity_exported: number;
  xunity_dict_path: string;
} {
  const info = inspectUnityGame(gameRoot);
  if (!info) {
    throw new Error(`找不到 Unity 遊戲結構：${gameRoot}`);
  }
  const createBackup = options.createBackup !== false;
  const targetLang = options.targetLang || '繁體中文';

  let filesModified = 0;
  let stringsReplaced = 0;

  for (const file of info.staticFiles) {
    try {
      const srcPath = resolveUnitySourceFile(info.rootDir, file);
      const raw = fs.readFileSync(srcPath, 'utf8');
      const { modifiedContent, replacedCount } = processFileContent(file.format, raw, (text) => {
        const dst = translations[text];
        if (typeof dst === 'string' && dst.trim().length > 0 && dst !== text) {
          return dst;
        }
        return null;
      });
      if (replacedCount > 0) {
        if (createBackup) {
          const backupPath = path.join(info.rootDir, UNITY_BACKUP_DIR_NAME, ...file.relPath.split('/'));
          if (!fs.existsSync(backupPath)) {
            fs.mkdirSync(path.dirname(backupPath), { recursive: true });
            fs.copyFileSync(file.absPath, backupPath);
          }
        }
        const tmpPath = `${file.absPath}.tmp.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmpPath, modifiedContent, 'utf8');
        fs.renameSync(tmpPath, file.absPath);
        filesModified++;
        stringsReplaced += replacedCount;
      }
    } catch {
      // Never abort entire patch because of one unparseable file
    }
  }

  let xunityExported = 0;
  let xunityDictPath = '';
  const shouldExportXUnity =
    options.exportXUnityDict !== false &&
    info.engine !== 'Unity-WebGL' &&
    (info.hasBepInEx || info.hasXUnity || fs.existsSync(info.xunityTranslationDir));

  if (shouldExportXUnity) {
    const exported = exportFapToolXUnityDictionary(info.rootDir, translations, targetLang);
    if (exported) {
      xunityExported = exported.count;
      xunityDictPath = exported.path;
      if (exported.count > 0) {
        filesModified++;
      }
    }
  }

  return {
    files_modified: filesModified,
    strings_replaced: stringsReplaced,
    xunity_exported: xunityExported,
    xunity_dict_path: xunityDictPath,
  };
}

export function restoreUnityGame(gameRoot: string): { ok: boolean; files_restored: number } {
  const info = inspectUnityGame(gameRoot);
  if (!info) return { ok: false, files_restored: 0 };

  const backupRoot = path.join(info.rootDir, UNITY_BACKUP_DIR_NAME);
  let filesRestored = 0;

  if (fs.existsSync(backupRoot) && fs.statSync(backupRoot).isDirectory()) {
    const walkRestore = (curDir: string) => {
      for (const ent of fs.readdirSync(curDir, { withFileTypes: true })) {
        const src = path.join(curDir, ent.name);
        const rel = path.relative(backupRoot, src);
        const dest = path.join(info.rootDir, rel);
        if (ent.isDirectory()) {
          walkRestore(src);
        } else if (ent.isFile()) {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.copyFileSync(src, dest);
          filesRestored++;
        }
      }
    };
    walkRestore(backupRoot);
  }

  // Also remove generated _FapToolTranslations.txt if present
  if (info.xunityTranslationDir && fs.existsSync(info.xunityTranslationDir)) {
    const walkCleanup = (curDir: string, depth: number) => {
      if (depth > 4) return;
      try {
        for (const ent of fs.readdirSync(curDir, { withFileTypes: true })) {
          const full = path.join(curDir, ent.name);
          if (ent.isDirectory()) walkCleanup(full, depth + 1);
          else if (ent.isFile() && ent.name === FAPTOOL_XUNITY_DICT_FILE) {
            fs.unlinkSync(full);
            filesRestored++;
          }
        }
      } catch {
        // ignore
      }
    };
    walkCleanup(info.xunityTranslationDir, 0);
  }

  return { ok: filesRestored > 0, files_restored: filesRestored };
}
