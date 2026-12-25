/**
 * RPG Maker MV/MZ JSON extractor, patcher, and backup manager.
 */

import fs from 'node:fs';
import path from 'node:path';
import { repairTranslatedControlCodes, wrapRpgmText } from './controlCodes';
import { healMutatedPluginFileIfNeeded } from './pluginsConfig';
import {
  extractSafePluginJsStrings,
  extractSafePluginsConfigStrings,
} from './pluginScanner';
import { isR18Text } from './prompts';

export const DB_ARRAY_FILES = new Set([
  'Actors.json',
  'Classes.json',
  'Skills.json',
  'Items.json',
  'Weapons.json',
  'Armors.json',
  'Enemies.json',
  'States.json',
]);

export const DB_TEXT_FIELDS = [
  'name',
  'nickname',
  'profile',
  'description',
  'message1',
  'message2',
  'message3',
  'message4',
] as const;

const HAS_TRANSLATABLE_CHAR =
  /[A-Za-z\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;

export type EntryCategory = 'ui' | 'dialogue' | 'r18';

export interface TextEntry {
  text: string;
  category: EntryCategory;
  engineMode?: 'rpgm' | 'adv' | 'wolf';
}

const SKIP_SCAN_DIRS = new Set([
  'node_modules',
  '.git',
  '.playwright-cli',
  '.aistudio',
  'data_backup',
  'www_backup',
  'assets',
  'covers',
  'dist',
  '__pycache__',
]);

function isSystemJsonFile(dirPath: string): boolean {
  try {
    const sysPath = path.join(dirPath, 'System.json');
    return fs.existsSync(sysPath) && fs.statSync(sysPath).isFile();
  } catch {
    return false;
  }
}

function searchNestedDataDir(rootDir: string, maxDepth = 3): string | null {
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  const visited = new Set<string>();

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const resolved = path.resolve(cur.dir);
    if (visited.has(resolved)) continue;
    visited.add(resolved);

    // Direct checks for standard MZ, MV, and macOS MV/MZ app bundle layouts
    const directCandidates = [
      resolved,
      path.join(resolved, 'data'),
      path.join(resolved, 'www', 'data'),
      path.join(resolved, 'Contents', 'Resources', 'app.nw', 'www', 'data'),
      path.join(resolved, 'Contents', 'Resources', 'app.nw', 'data'),
    ];
    for (const cand of directCandidates) {
      if (isSystemJsonFile(cand)) {
        return cand;
      }
    }

    if (cur.depth >= maxDepth) continue;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(resolved, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (SKIP_SCAN_DIRS.has(ent.name) || ent.name.endsWith('_backup')) continue;
      queue.push({ dir: path.join(resolved, ent.name), depth: cur.depth + 1 });
    }
  }
  return null;
}

export function findDataDir(gameRoot: string): string {
  let root = path.resolve(gameRoot);
  if (fs.existsSync(root) && fs.statSync(root).isFile()) {
    root = path.dirname(root);
  }
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`找不到指定的遊戲目錄：${root}`);
  }

  const found = searchNestedDataDir(root, 3);
  if (found) return found;

  throw new Error(
    `找不到 RPG Maker MV/MZ 的 data 目錄 (支援 data/System.json、www/data/System.json 或嵌套資料夾)：${root}`,
  );
}

export function detectRpgmEngine(gameRoot: string): 'MV' | 'MZ' | 'Unknown' {
  try {
    const dataDir = findDataDir(gameRoot);
    const baseDir = path.dirname(dataDir);
    if (fs.existsSync(path.join(baseDir, 'js', 'rmmz_core.js'))) return 'MZ';
    if (fs.existsSync(path.join(baseDir, 'js', 'rpg_core.js'))) return 'MV';
    if (path.basename(baseDir).toLowerCase() === 'www') return 'MV';
    if (fs.existsSync(path.join(baseDir, 'index.html'))) return 'MZ';
    return 'MZ';
  } catch {
    return 'Unknown';
  }
}

export interface DiscoveredGameDir {
  path: string;
  name: string;
  engine: 'MV' | 'MZ' | 'Unknown';
  data_dir: string;
  is_demo: boolean;
}

export function discoverRpgmGames(
  rootDirs: string[],
  maxDepth = 3,
  demoDir?: string,
): DiscoveredGameDir[] {
  const results: DiscoveredGameDir[] = [];
  const seenDataDirs = new Set<string>();
  const resolvedDemo = demoDir ? path.resolve(demoDir) : '';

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

    const mvData = path.join(resolved, 'www', 'data');
    const mzData = path.join(resolved, 'data');
    let matchedData: string | null = null;
    if (isSystemJsonFile(mvData)) matchedData = mvData;
    else if (isSystemJsonFile(mzData)) matchedData = mzData;

    if (matchedData) {
      const normData = path.resolve(matchedData);
      if (!seenDataDirs.has(normData)) {
        seenDataDirs.add(normData);
        let title = path.basename(resolved);
        try {
          const sys = JSON.parse(fs.readFileSync(path.join(normData, 'System.json'), 'utf8').replace(/^\uFEFF/, ''));
          if (sys?.gameTitle && String(sys.gameTitle).trim()) {
            title = String(sys.gameTitle).trim();
          }
        } catch {
          // keep folder name
        }
        results.push({
          path: resolved,
          name: title,
          engine: detectRpgmEngine(resolved),
          data_dir: normData,
          is_demo: Boolean(resolvedDemo && resolved === resolvedDemo),
        });
      }
      return; // Do not recurse inside an already detected game root
    }

    if (depth >= maxDepth) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(resolved, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (SKIP_SCAN_DIRS.has(ent.name) || ent.name.startsWith('.') || ent.name.endsWith('_backup')) {
        continue;
      }
      walk(path.join(resolved, ent.name), depth + 1);
    }
  };

  for (const r of rootDirs) {
    if (r) walk(r, 0);
  }

  results.sort((a, b) => Number(b.is_demo) - Number(a.is_demo) || a.name.localeCompare(b.name));
  return results;
}

export function hasBackupDir(gameRoot: string): boolean {
  try {
    const dataDir = findDataDir(gameRoot);
    const backupDir = path.join(path.dirname(dataDir), `${path.basename(dataDir)}_backup`);
    return fs.existsSync(path.join(backupDir, 'System.json'));
  } catch {
    return false;
  }
}

export function findSourceDataDir(gameRoot: string): string {
  const dataDir = findDataDir(gameRoot);
  const backupDir = path.join(path.dirname(dataDir), `${path.basename(dataDir)}_backup`);
  if (fs.existsSync(path.join(backupDir, 'System.json'))) {
    return backupDir;
  }
  return dataDir;
}

export function shouldTranslate(text: unknown): text is string {
  if (typeof text !== 'string') return false;
  const stripped = text.trim();
  if (!stripped) return false;
  if (!HAS_TRANSLATABLE_CHAR.test(stripped)) return false;
  // Never translate raw JSON objects/arrays stored in database or event fields by RPG Maker plugins
  if (
    (stripped.startsWith('{') && stripped.endsWith('}')) ||
    (stripped.startsWith('[') && stripped.endsWith(']'))
  ) {
    try {
      const parsed = JSON.parse(stripped);
      if (parsed && typeof parsed === 'object') return false;
    } catch {
      // Not valid JSON (e.g. "[對話] 你好" or "{選項}") — safe to translate
    }
  }
  return true;
}

type Visitor = (text: string, category: EntryCategory, allowWrap?: boolean) => string | null;

function visitEventList(commands: unknown, visitor: Visitor): void {
  if (!Array.isArray(commands)) return;
  for (const cmd of commands) {
    if (!cmd || typeof cmd !== 'object') continue;
    const rec = cmd as Record<string, unknown>;
    const code = rec.code;
    const params = rec.parameters;
    if (!Array.isArray(params)) continue;

    // 401: Show Text, 405: Show Scrolling Text
    if ((code === 401 || code === 405) && params.length >= 1 && shouldTranslate(params[0])) {
      const cat: EntryCategory = isR18Text(params[0]) ? 'r18' : 'dialogue';
      const newVal = visitor(params[0], cat, true);
      if (newVal !== null) params[0] = newVal;
    } else if (code === 102 && params.length >= 1 && Array.isArray(params[0])) {
      // 102: Show Choices
      const choices = params[0] as unknown[];
      for (let idx = 0; idx < choices.length; idx++) {
        const choice = choices[idx];
        if (shouldTranslate(choice)) {
          const cat: EntryCategory = isR18Text(choice) ? 'r18' : 'ui';
          const newVal = visitor(choice, cat);
          if (newVal !== null) choices[idx] = newVal;
        }
      }
    } else if (
      (code === 320 || code === 324 || code === 325) &&
      params.length >= 2 &&
      shouldTranslate(params[1])
    ) {
      // 320: Change Name, 324: Change Nickname, 325: Change Profile
      const newVal = visitor(params[1], 'ui');
      if (newVal !== null) params[1] = newVal;
    }
  }
}

function visitJsonData(filename: string, data: unknown, visitor: Visitor): void {
  if (DB_ARRAY_FILES.has(filename) && Array.isArray(data)) {
    for (const entry of data) {
      if (!entry || typeof entry !== 'object') continue;
      const obj = entry as Record<string, unknown>;
      for (const field of DB_TEXT_FIELDS) {
        const val = obj[field];
        if (shouldTranslate(val)) {
          const cat: EntryCategory = isR18Text(val) ? 'r18' : 'ui';
          const newVal = visitor(val, cat);
          if (newVal !== null) obj[field] = newVal;
        }
      }
    }
  } else if (filename === 'CommonEvents.json' && Array.isArray(data)) {
    for (const event of data) {
      if (event && typeof event === 'object' && 'list' in event) {
        visitEventList((event as Record<string, unknown>).list, visitor);
      }
    }
  } else if (filename === 'Troops.json' && Array.isArray(data)) {
    for (const troop of data) {
      if (!troop || typeof troop !== 'object') continue;
      const pages = (troop as Record<string, unknown>).pages;
      if (Array.isArray(pages)) {
        for (const page of pages) {
          if (page && typeof page === 'object' && 'list' in page) {
            visitEventList((page as Record<string, unknown>).list, visitor);
          }
        }
      }
    }
  } else if (
    filename.startsWith('Map') &&
    filename !== 'MapInfos.json' &&
    data &&
    typeof data === 'object' &&
    !Array.isArray(data)
  ) {
    const mapObj = data as Record<string, unknown>;
    if (shouldTranslate(mapObj.displayName)) {
      const newVal = visitor(mapObj.displayName, 'ui');
      if (newVal !== null) mapObj.displayName = newVal;
    }
    const events = mapObj.events;
    if (Array.isArray(events)) {
      for (const event of events) {
        if (!event || typeof event !== 'object') continue;
        const pages = (event as Record<string, unknown>).pages;
        if (Array.isArray(pages)) {
          for (const page of pages) {
            if (page && typeof page === 'object' && 'list' in page) {
              visitEventList((page as Record<string, unknown>).list, visitor);
            }
          }
        }
      }
    }
  } else if (
    filename === 'System.json' &&
    data &&
    typeof data === 'object' &&
    !Array.isArray(data)
  ) {
    const sys = data as Record<string, unknown>;
    for (const key of ['gameTitle', 'currencyUnit']) {
      if (shouldTranslate(sys[key])) {
        const newVal = visitor(sys[key] as string, 'ui');
        if (newVal !== null) sys[key] = newVal;
      }
    }
    for (const arrKey of ['elements', 'skillTypes', 'equipTypes', 'weaponTypes', 'armorTypes']) {
      const arr = sys[arrKey];
      if (Array.isArray(arr)) {
        for (let idx = 0; idx < arr.length; idx++) {
          if (shouldTranslate(arr[idx])) {
            const newVal = visitor(arr[idx] as string, 'ui');
            if (newVal !== null) arr[idx] = newVal;
          }
        }
      }
    }
    const terms = sys.terms;
    if (terms && typeof terms === 'object' && !Array.isArray(terms)) {
      const termsObj = terms as Record<string, unknown>;
      for (const subKey of ['basic', 'commands', 'params']) {
        const arr = termsObj[subKey];
        if (Array.isArray(arr)) {
          for (let idx = 0; idx < arr.length; idx++) {
            if (shouldTranslate(arr[idx])) {
              const newVal = visitor(arr[idx] as string, 'ui');
              if (newVal !== null) arr[idx] = newVal;
            }
          }
        }
      }
      const messages = termsObj.messages;
      if (messages && typeof messages === 'object' && !Array.isArray(messages)) {
        const msgObj = messages as Record<string, unknown>;
        for (const msgKey of Object.keys(msgObj)) {
          const val = msgObj[msgKey];
          if (shouldTranslate(val)) {
            const newVal = visitor(val, 'ui');
            if (newVal !== null) msgObj[msgKey] = newVal;
          }
        }
      }
    }
  }
}

function readJsonFile(filePath: string): unknown {
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
}

function iterTargetFiles(dataDir: string): string[] {
  const entries = fs.readdirSync(dataDir).sort();
  const files: string[] = [];
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    if (
      DB_ARRAY_FILES.has(name) ||
      name === 'CommonEvents.json' ||
      name === 'Troops.json' ||
      name === 'System.json' ||
      (name.startsWith('Map') && name !== 'MapInfos.json')
    ) {
      files.push(path.join(dataDir, name));
    }
  }
  return files;
}

function pluginsDir(gameRoot: string): string {
  const dataDir = findDataDir(gameRoot);
  return path.join(path.dirname(dataDir), 'js', 'plugins');
}

/**
 * Read-only extraction of hardcoded Japanese UI menu strings from js/plugins.js display parameters
 * and js/plugins/*.js safe UI display calls. Never modifies original plugin files.
 */
export function extractPluginMenuStrings(gameRoot: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (val: string) => {
    if (!seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  };

  const dataDir = findDataDir(gameRoot);
  const jsDir = path.join(path.dirname(dataDir), 'js');
  const pluginsJsPath = path.join(jsDir, 'plugins.js');
  const pluginsJsBak = path.join(jsDir, 'plugins.js.bak');
  const pluginsJsSrc = fs.existsSync(pluginsJsBak) ? pluginsJsBak : pluginsJsPath;
  if (fs.existsSync(pluginsJsSrc) && fs.statSync(pluginsJsSrc).isFile()) {
    try {
      const raw = fs.readFileSync(pluginsJsSrc, 'utf8');
      for (const val of extractSafePluginsConfigStrings(raw)) {
        add(val);
      }
    } catch {
      // ignore malformed plugins.js
    }
  }

  const pdir = pluginsDir(gameRoot);
  if (fs.existsSync(pdir) && fs.statSync(pdir).isDirectory()) {
    for (const fname of fs.readdirSync(pdir).sort()) {
      if (
        !fname.endsWith('.js') ||
        fname === 'R18Translator_QoL.js' ||
        fname === 'FapTool_MenuTranslate.js'
      ) {
        continue;
      }
      const jsFile = path.join(pdir, fname);
      const bakFile = `${jsFile}.bak`;
      const body = fs.readFileSync(fs.existsSync(bakFile) ? bakFile : jsFile, 'utf8');
      for (const val of extractSafePluginJsStrings(body)) {
        add(val);
      }
    }
  }
  return out;
}

export function extractEntries(gameRoot: string, scanPluginsJs = false): TextEntry[] {
  const dataDir = findSourceDataDir(gameRoot);
  const seen = new Map<string, number>();
  const ordered: TextEntry[] = [];

  const collect: Visitor = (text, category) => {
    const existingIdx = seen.get(text);
    if (existingIdx === undefined) {
      seen.set(text, ordered.length);
      ordered.push({ text, category });
    } else if (category === 'r18' && ordered[existingIdx].category !== 'r18') {
      ordered[existingIdx].category = 'r18';
    }
    return null;
  };

  for (const jsonPath of iterTargetFiles(dataDir)) {
    const data = readJsonFile(jsonPath);
    visitJsonData(path.basename(jsonPath), data, collect);
  }

  if (scanPluginsJs) {
    for (const val of extractPluginMenuStrings(gameRoot)) {
      collect(val, 'ui');
    }
  }

  return ordered;
}

export function extractDatabaseTerms(gameRoot: string, limit = 300): string[] {
  const dataDir = findSourceDataDir(gameRoot);
  const seen = new Set<string>();
  const terms: string[] = [];

  const add = (val: unknown) => {
    if (shouldTranslate(val)) {
      const s = val.trim();
      if (s && !seen.has(s) && s.length <= 30) {
        seen.add(s);
        terms.push(s);
      }
    }
  };

  const priorityFiles = [
    'Actors.json',
    'Classes.json',
    'MapInfos.json',
    'Skills.json',
    'Items.json',
    'Weapons.json',
    'Armors.json',
    'Enemies.json',
    'States.json',
  ];

  for (const fname of priorityFiles) {
    const fpath = path.join(dataDir, fname);
    if (!fs.existsSync(fpath)) continue;
    const data = readJsonFile(fpath);
    if (Array.isArray(data)) {
      for (const entry of data) {
        if (entry && typeof entry === 'object') {
          const obj = entry as Record<string, unknown>;
          add(obj.name);
          add(obj.nickname);
          if (terms.length >= limit) return terms;
        }
      }
    }
  }
  return terms;
}

export function backupDataDir(gameRoot: string): string {
  const dataDir = findDataDir(gameRoot);
  const backupDir = path.join(path.dirname(dataDir), `${path.basename(dataDir)}_backup`);
  if (!fs.existsSync(backupDir)) {
    fs.cpSync(dataDir, backupDir, { recursive: true });
  }
  return backupDir;
}

export function restoreDataDir(gameRoot: string): boolean {
  const dataDir = findDataDir(gameRoot);
  const backupDir = path.join(path.dirname(dataDir), `${path.basename(dataDir)}_backup`);
  if (!fs.existsSync(backupDir)) return false;

  for (const name of fs.readdirSync(backupDir)) {
    if (name.endsWith('.json')) {
      fs.copyFileSync(path.join(backupDir, name), path.join(dataDir, name));
    }
  }
  const pdir = pluginsDir(gameRoot);
  if (fs.existsSync(pdir) && fs.statSync(pdir).isDirectory()) {
    for (const name of fs.readdirSync(pdir)) {
      if (name.endsWith('.js.bak')) {
        fs.copyFileSync(path.join(pdir, name), path.join(pdir, name.slice(0, -4)));
      }
    }
  }
  return true;
}

export function patchGame(
  gameRoot: string,
  translations: Record<string, string>,
  options: {
    createBackup?: boolean;
    wrapWidth?: number;
    scanPluginsJs?: boolean;
  } = {},
): { files_modified: number; strings_replaced: number } {
  const { createBackup = true, wrapWidth = 24, scanPluginsJs = false } = options;
  const dataDir = findDataDir(gameRoot);
  if (createBackup) {
    backupDataDir(gameRoot);
  }
  const sourceDir = findSourceDataDir(gameRoot);

  let filesModified = 0;
  let stringsReplaced = 0;

  for (const jsonPath of iterTargetFiles(sourceDir)) {
    const data = readJsonFile(jsonPath);
    let fileReplaced = 0;

    const replace: Visitor = (text, _category, allowWrap) => {
      let translated = translations[text];
      if (typeof translated === 'string' && translated.trim().length > 0 && translated !== text) {
        translated = repairTranslatedControlCodes(text, translated);
        if (allowWrap && wrapWidth > 0) {
          translated = wrapRpgmText(translated, wrapWidth);
        }
        fileReplaced++;
        return translated;
      }
      return null;
    };

    visitJsonData(path.basename(jsonPath), data, replace);
    if (fileReplaced > 0) {
      const outPath = path.join(dataDir, path.basename(jsonPath));
      const serialized = JSON.stringify(data);
      // Verify round-trip JSON validity before writing atomically to prevent corrupt data/*.json
      JSON.parse(serialized);
      const tmpPath = `${outPath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, serialized, 'utf8');
      fs.renameSync(tmpPath, outPath);
      filesModified++;
      stringsReplaced += fileReplaced;
    }
  }

  // NOTE: Original js/plugins/*.js files are intentionally NEVER mutated here.
  // Hardcoded menu translation is handled non-destructively at runtime by FapTool_MenuTranslate.js.
  // Also auto-heal any legacy mutated js/plugins/*.js that still has a .js.bak backup.
  const pdir = pluginsDir(gameRoot);
  if (fs.existsSync(pdir) && fs.statSync(pdir).isDirectory()) {
    for (const fname of fs.readdirSync(pdir)) {
      if (fname.endsWith('.js')) {
        healMutatedPluginFileIfNeeded(path.join(pdir, fname));
      }
    }
  }

  return {
    files_modified: filesModified,
    strings_replaced: stringsReplaced,
  };
}
