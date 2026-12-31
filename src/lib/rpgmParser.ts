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
import {
  collectExternMessageIds,
  extractRpgmExtraDocEntries,
  HAS_INLINE_COLON_END_RE,
  hasColonScriptDirective,
  hasExtraDocsBackup,
  isColonDirectiveLine,
  isColonEndLine,
  isColonScriptStartLine,
  isDangerousKeyName,
  isLikelyJsCodeString,
  isSafeExtraTextValue,
  isSafeTextKeyName,
  patchRpgmExtraDocs,
  restoreRpgmExtraDocs,
  sanitizeColonDirectiveLines,
} from './rpgmExtraDocs';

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
    const webRoot = path.dirname(dataDir);
    const backupDir = path.join(webRoot, `${path.basename(dataDir)}_backup`);
    return fs.existsSync(path.join(backupDir, 'System.json')) || hasExtraDocsBackup(webRoot);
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
  // Never translate colon-tag scenario/event script directives (e.g. `:script`, `:end`, `:bg`, `:chara`)
  if (isColonDirectiveLine(stripped) || hasColonScriptDirective(text)) return false;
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

const HAS_KANA_INLINE_RE = /[\u3040-\u30ff]/;

function visitPluginCommandArgs(
  node: unknown,
  parentKey: string,
  visitor: Visitor,
  depth = 0,
): unknown {
  if (depth > 8 || node === null || node === undefined) return node;
  if (typeof node === 'string') {
    const trimmed = node.trim();
    if (!trimmed) return node;
    // MZ plugin command args often store JSON-encoded arrays/objects as strings
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') {
          let subChanged = false;
          const subVisitor: Visitor = (t, cat, allowWrap) => {
            const res = visitor(t, cat, allowWrap);
            if (res !== null && res !== t) {
              subChanged = true;
              return res;
            }
            return null;
          };
          visitPluginCommandArgs(parsed, parentKey, subVisitor, depth + 1);
          return subChanged ? JSON.stringify(parsed) : node;
        }
      } catch {
        // treat as plain string below
      }
    }
    if (isDangerousKeyName(parentKey)) return node;
    const allow = isSafeTextKeyName(parentKey) || (Boolean(parentKey) && HAS_KANA_INLINE_RE.test(trimmed));
    if (allow && isSafeExtraTextValue(node)) {
      const cat: EntryCategory = isR18Text(node) ? 'r18' : node.length >= 16 ? 'dialogue' : 'ui';
      const next = visitor(node, cat);
      if (next !== null) return next;
    }
    return node;
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const el = node[i];
      const next = visitPluginCommandArgs(el, parentKey, visitor, depth + 1);
      if (next !== el) node[i] = next;
    }
    return node;
  }
  if (typeof node === 'object') {
    const rec = node as Record<string, unknown>;
    if ('volume' in rec && ('pitch' in rec || 'pan' in rec)) return node;
    for (const k of Object.keys(rec)) {
      if (isDangerousKeyName(k)) continue;
      const v = rec[k];
      const next = visitPluginCommandArgs(v, k, visitor, depth + 1);
      if (next !== v) rec[k] = next;
    }
  }
  return node;
}

function isExternMessageIdReference(line: string, externIds?: Set<string>): boolean {
  if (!externIds || externIds.size === 0) return false;
  const t = line.trim();
  if (!t.startsWith('[') || !t.endsWith(']')) return false;
  const inner = t.slice(1, -1).trim();
  return inner.length > 0 && externIds.has(inner);
}

function visitEventList(commands: unknown, visitor: Visitor, externIds?: Set<string>): void {
  if (!Array.isArray(commands)) return;
  let inColonScriptBlock = false;
  for (const cmd of commands) {
    if (!cmd || typeof cmd !== 'object') continue;
    const rec = cmd as Record<string, unknown>;
    const code = rec.code;
    const params = rec.parameters;
    if (!Array.isArray(params)) continue;

    // Reset `:script`..`:end` tracking when leaving Show Text (101/401) or Scrolling Text (105/405) sequences
    if (code !== 101 && code !== 401 && code !== 105 && code !== 405) {
      inColonScriptBlock = false;
    }

    // 101: Show Text header (MZ stores speakerName in params[4])
    if (code === 101 && params.length >= 5 && shouldTranslate(params[4])) {
      const newVal = visitor(params[4], 'ui');
      if (newVal !== null) params[4] = newVal;
    } else if ((code === 401 || code === 405) && params.length >= 1 && typeof params[0] === 'string') {
      const rawLine = params[0];
      const trimmedLine = rawLine.trim();
      // Preserve `:script` / `:eval` / `:js` ... `:end` blocks verbatim across consecutive 401/405 lines
      if (inColonScriptBlock) {
        if (isColonEndLine(trimmedLine)) {
          inColonScriptBlock = false;
        }
        continue;
      }
      if (isColonScriptStartLine(trimmedLine)) {
        if (!HAS_INLINE_COLON_END_RE.test(trimmedLine)) {
          inColonScriptBlock = true;
        }
        continue;
      }
      if (
        isColonDirectiveLine(trimmedLine) ||
        hasColonScriptDirective(rawLine) ||
        isExternMessageIdReference(rawLine, externIds)
      ) {
        continue;
      }
      if (shouldTranslate(rawLine)) {
        // 401: Show Text, 405: Show Scrolling Text
        const cat: EntryCategory = isR18Text(rawLine) ? 'r18' : 'dialogue';
        const newVal = visitor(rawLine, cat, true);
        if (newVal !== null) params[0] = newVal;
      }
    } else if (code === 102 && params.length >= 1 && Array.isArray(params[0])) {
      // 102: Show Choices
      const choices = params[0] as unknown[];
      for (let idx = 0; idx < choices.length; idx++) {
        const choice = choices[idx];
        if (shouldTranslate(choice) && !isExternMessageIdReference(choice, externIds)) {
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
    } else if (
      code === 357 &&
      params.length >= 4 &&
      params[3] &&
      typeof params[3] === 'object' &&
      !/externmessage/i.test(String(params[0] || ''))
    ) {
      // 357: RPG Maker MZ Plugin Command (e.g. DTextPicture, TextPicture, custom text/choice plugins)
      visitPluginCommandArgs(params[3], '', visitor, 0);
    } else if (code === 356 && params.length >= 1 && typeof params[0] === 'string') {
      // 356: RPG Maker MV Plugin Command (only safe explicit text-drawing commands)
      const dtextMatch = /^((?:D_TEXT|DText|TextPicture|InfoPopup|AddLog|ShowInfo|PopupText)\s+)(.+?)(\s+\d+)?$/i.exec(
        params[0],
      );
      if (dtextMatch && isSafeExtraTextValue(dtextMatch[2])) {
        const newVal = visitor(dtextMatch[2], 'ui');
        if (newVal !== null) {
          params[0] = `${dtextMatch[1]}${newVal}${dtextMatch[3] || ''}`;
        }
      }
    }
  }
}

const HAS_JP_OR_CJK_NOTE_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/;

// Hard deny list for note tag tokens (camelCase/separator tokenized — avoids substring collisions like "script" in "Description" or "file" in "Profile")
const NOTE_TAG_DENY_TOKENS = new Set([
  'picture',
  'pic',
  'image',
  'img',
  'icon',
  'face',
  'charset',
  'charsheet',
  'charfile',
  'sprite',
  'battler',
  'parallax',
  'tile',
  'audio',
  'bgm',
  'bgs',
  'me',
  'se',
  'sound',
  'voice',
  'movie',
  'video',
  'anim',
  'animation',
  'motion',
  'effect',
  'eval',
  'script',
  'code',
  'formula',
  'condition',
  'require',
  'switch',
  'switches',
  'var',
  'variable',
  'variables',
  'common',
  'color',
  'colour',
  'font',
  'align',
  'pos',
  'position',
  'coord',
  'width',
  'height',
  'scale',
  'zoom',
  'opacity',
  'blend',
  'priority',
  'order',
  'index',
  'layer',
  'speed',
  'rate',
  'prob',
  'chance',
  'weight',
  'cost',
  'price',
  'damage',
  'param',
  'params',
  'buff',
  'debuff',
  'passive',
  'action',
  'setup',
  'target',
  'whole',
  'finish',
  'before',
  'after',
  'js',
  'file',
  'filename',
  'path',
  'url',
  'dir',
  'folder',
  'key',
  'symbol',
  'tag',
  'flag',
  'toggle',
  'bool',
  'num',
  'count',
  'max',
  'min',
  'limit',
  'range',
  'radius',
  'duration',
  'delay',
  'wait',
  'frame',
  'id',
  'x',
  'y',
]);

const NOTE_TAG_DENY_JP_RE =
  /(?:ピクチャ|画像|アイコン|音声|効果音|スイッチ|変数|コモンイベント|スクリプト|計算式|条件|座標|位置|幅|高さ|サイズ|倍率|拡大|不透明|優先|並び順|フォント|色|ファイル|収集対象外|種別)/;

// Explicit SceneGlossary.js (Triacontane) display tags (including SGCategory / SGSubCategory / SGName)
const SG_SAFE_TAG_RE =
  /^SG(?:Description\d*|説明\d*|ShortDescription\d*|簡易説明\d*|Category|カテゴリ|SubCategory|サブカテゴリ|Notice\d*|通知\d*|Name|名称|Title|タイトル|SubTitle|サブタイトル|Header|見出し|Text\d*|テキスト\d*|Profile\d*|プロフィール\d*|Detail\d*|詳細\d*|Info\d*|情報\d*)$/i;

// General RPG Maker MV/MZ encyclopedia / monster book / quest / profile / help / menu display tags
// Intentionally excludes bare generic Type/Category/Class/Group/Name tags to avoid breaking custom plugin logic comparisons.
const GENERAL_SAFE_NOTE_TAG_RE =
  /^(?:(?:NUUN|DP|FTKR|YEP|VisuMZ|MZ|MV|Book|Enc|Encyclopedia|Glossary|Monster|Enemy|Actor|Chara|Character|Item|Weapon|Armor|Skill|State|Class|Quest|Mission|Status|Menu|Map|Area|Event|Help|Sub|Short|Long|Extra|Card|Log|Tips|Lore|Flavor|CG|Gallery|Scene|Window)[_\s-]?)?(?:Description\d*|Desc\d*|Profile\d*|Help\s*Description\d*|Help\s*Text\d*|Help\d*|Info\s*Text\d*|Info\d*|Detail\s*Text\d*|Details?\d*|Bio\d*|Lore\d*|Flavor\s*Text\d*|Flavor\d*|Caption\d*|Summary\d*|Explain\d*|Explanation\d*|Comment\d*|Sub\s*Title\d*|Display\s*Name|Display\s*Title|Book\s*Title|Book\s*Desc\d*|Book\s*Text\d*|Book\s*Info\d*|Quest\s*Desc\d*|Quest\s*Text\d*|Quest\s*Title|Quest\s*Info\d*|Quest\s*Summary|Quest\s*Client|Quest\s*Location|Quest\s*Reward|Tips\s*Text\d*|Tips\s*Title|Notice\s*Text\d*|Notice\d*|Hint\s*Text\d*|Hint\d*|Intro\d*|Introduction\d*|Story\d*|Memo\d*|Text\d*|Message\d*|Msg\d*|Header\d*|Footer\d*|Title\d*|Label\d*|Alias|Nickname|Ruby|Rubi|Area\s*Name|Map\s*Title|Event\s*Name)$|(?:図鑑説明|図鑑詳細|図鑑テキスト|図鑑名前|図鑑名称|用語説明|効果説明|入手方法|入手場所|依頼内容|依頼主|エリア名|表示名|サブタイトル|プロフィール|フレーバー|メッセージ|テキスト|タイトル|ヘルプ|見出し|説明|解説|詳細|概要|備考|紹介|特徴|ヒント|入手|別名|通知|地名)\d*$/i;

function isSafeNoteTagName(tagName: string): boolean {
  const t = tagName.trim();
  if (!t || t.length > 64) return false;
  if (NOTE_TAG_DENY_JP_RE.test(t)) return false;
  const asciiTokens = t
    .replace(/^SG(?=[A-Z])/i, 'sg ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((tok) => tok.replace(/\d+$/, ''))
    .filter(Boolean);
  for (const tok of asciiTokens) {
    if (NOTE_TAG_DENY_TOKENS.has(tok)) return false;
  }
  if (SG_SAFE_TAG_RE.test(t)) return true;
  return GENERAL_SAFE_NOTE_TAG_RE.test(t);
}

function isSafeNoteTagValue(rawVal: string): boolean {
  const trimmed = rawVal.trim();
  if (!trimmed || trimmed.length > 8000) return false;
  if (!shouldTranslate(trimmed)) return false;
  // Require Japanese/CJK so ASCII config/flags/IDs inside generic tags (e.g. <Info:true>) are never touched
  if (!HAS_JP_OR_CJK_NOTE_RE.test(trimmed)) return false;
  const strippedCodes = trimmed.replace(/\\[A-Za-z]+(?:\[[^\]]*\])?/g, '').trim();
  if (!strippedCodes || !HAS_JP_OR_CJK_NOTE_RE.test(strippedCodes)) return false;
  if (isLikelyJsCodeString(trimmed)) return false;
  if (
    /(?:https?:\/\/|\.(?:png|jpe?g|webp|gif|ogg|m4a|wav|mp3|json|js|css|ttf|otf|woff2?|rpgmvp|rpgmvo|png_|ogg_)$)/i.test(
      strippedCodes,
    )
  ) {
    return false;
  }
  return true;
}

/**
 * Safely extracts or patches display text inside RPG Maker MV/MZ database/map `note` tags
 * (e.g. SceneGlossary `<SGDescription:...>`, `<SGDescription2:...>`, `<SGCategory:...>`,
 * YEP/VisuMZ `<Help Description>...</Help Description>`, and general encyclopedia/quest/profile tags).
 *
 * Safety guarantees:
 * - Never modifies tag names, delimiters, pictures, switches, variables, scripts, or formulas.
 * - Preserves multi-line profile layout (`allowWrap = false`).
 * - Sanitizes any accidental `>` inside translated colon-tag values to `＞` so RPG Maker's
 *   `DataManager.extractMetadata` regex (`/<([^<>:]+)(:?)([^>]*)>/g`) never breaks prematurely.
 */
export function visitNoteTags(note: string, visitor: Visitor): string {
  if (!note || typeof note !== 'string' || !note.includes('<')) return note;

  interface NoteSpan {
    start: number;
    end: number;
    kind: 'block' | 'colon';
    tagName: string;
    openToken: string;
    body: string;
    closeToken: string;
  }

  const spans: NoteSpan[] = [];

  // Pass 1: Paired block tags <TagName>...</TagName> (no colon in opening tag)
  const blockRe = /<([^<>:/\r\n]+)>([\s\S]*?)<\/\1>/gi;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(note)) !== null) {
    const tagName = m[1];
    const body = m[2];
    if (isSafeNoteTagName(tagName) && isSafeNoteTagValue(body)) {
      spans.push({
        start: m.index,
        end: m.index + m[0].length,
        kind: 'block',
        tagName,
        openToken: `<${tagName}>`,
        body,
        closeToken: `</${tagName}>`,
      });
    }
  }

  // Pass 2: Colon tags <TagName:value> (supports multi-line values just like DataManager.extractMetadata)
  const colonRe = /<([^<>:\r\n]+):([^>]*)>/g;
  while ((m = colonRe.exec(note)) !== null) {
    const start = m.index;
    const end = m.index + m[0].length;
    // Skip if overlapping any already-captured block tag
    if (spans.some((s) => start < s.end && end > s.start)) continue;
    const tagName = m[1];
    const body = m[2];
    if (isSafeNoteTagName(tagName) && isSafeNoteTagValue(body)) {
      spans.push({
        start,
        end,
        kind: 'colon',
        tagName,
        openToken: `<${tagName}:`,
        body,
        closeToken: '>',
      });
    }
  }

  if (spans.length === 0) return note;
  spans.sort((a, b) => a.start - b.start);

  let out = '';
  let lastIdx = 0;
  let changed = false;

  for (const span of spans) {
    const padMatch = /^(\s*)([\s\S]*?)(\s*)$/.exec(span.body);
    const lead = padMatch ? padMatch[1] : '';
    const core = padMatch ? padMatch[2] : span.body;
    const trail = padMatch ? padMatch[3] : '';
    if (!core) continue;

    const cat: EntryCategory = isR18Text(core)
      ? 'r18'
      : core.includes('\n') || core.length >= 16
        ? 'dialogue'
        : 'ui';
    const next = visitor(core, cat, false);
    if (next !== null && next !== core) {
      let safeNext = next;
      if (span.kind === 'colon') {
        // Prevent stray '>' in translated text from prematurely closing <TagName:...>
        safeNext = safeNext.replace(/>/g, '＞');
      } else {
        // Prevent translated text from prematurely closing </TagName>
        const escTag = span.tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        safeNext = safeNext.replace(new RegExp(`<\\/${escTag}>`, 'gi'), '');
      }
      out += note.slice(lastIdx, span.start);
      out += `${span.openToken}${lead}${safeNext}${trail}${span.closeToken}`;
      lastIdx = span.end;
      changed = true;
    }
  }

  if (!changed) return note;
  out += note.slice(lastIdx);
  return out;
}

function visitJsonData(filename: string, data: unknown, visitor: Visitor, externIds?: Set<string>): void {
  if (DB_ARRAY_FILES.has(filename) && Array.isArray(data)) {
    for (const entry of data) {
      if (!entry || typeof entry !== 'object') continue;
      const obj = entry as Record<string, unknown>;
      for (const field of DB_TEXT_FIELDS) {
        const val = obj[field];
        if (shouldTranslate(val) && !isExternMessageIdReference(val, externIds)) {
          const cat: EntryCategory = isR18Text(val) ? 'r18' : 'ui';
          const newVal = visitor(val, cat);
          if (newVal !== null) obj[field] = newVal;
        }
      }
      if (typeof obj.note === 'string' && obj.note.includes('<')) {
        const nextNote = visitNoteTags(obj.note, visitor);
        if (nextNote !== obj.note) obj.note = nextNote;
      }
    }
  } else if (filename === 'CommonEvents.json' && Array.isArray(data)) {
    for (const event of data) {
      if (event && typeof event === 'object' && 'list' in event) {
        visitEventList((event as Record<string, unknown>).list, visitor, externIds);
      }
    }
  } else if (filename === 'Troops.json' && Array.isArray(data)) {
    for (const troop of data) {
      if (!troop || typeof troop !== 'object') continue;
      const pages = (troop as Record<string, unknown>).pages;
      if (Array.isArray(pages)) {
        for (const page of pages) {
          if (page && typeof page === 'object' && 'list' in page) {
            visitEventList((page as Record<string, unknown>).list, visitor, externIds);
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
    if (typeof mapObj.note === 'string' && mapObj.note.includes('<')) {
      const nextNote = visitNoteTags(mapObj.note, visitor);
      if (nextNote !== mapObj.note) mapObj.note = nextNote;
    }
    const events = mapObj.events;
    if (Array.isArray(events)) {
      for (const event of events) {
        if (!event || typeof event !== 'object') continue;
        const evObj = event as Record<string, unknown>;
        if (typeof evObj.note === 'string' && evObj.note.includes('<')) {
          const nextEvNote = visitNoteTags(evObj.note, visitor);
          if (nextEvNote !== evObj.note) evObj.note = nextEvNote;
        }
        const pages = evObj.pages;
        if (Array.isArray(pages)) {
          for (const page of pages) {
            if (page && typeof page === 'object' && 'list' in page) {
              visitEventList((page as Record<string, unknown>).list, visitor, externIds);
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
  const liveDataDir = findDataDir(gameRoot);
  const webRoot = path.dirname(liveDataDir);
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

  const externIds = collectExternMessageIds(webRoot, liveDataDir);
  for (const jsonPath of iterTargetFiles(dataDir)) {
    try {
      const data = readJsonFile(jsonPath);
      visitJsonData(path.basename(jsonPath), data, collect, externIds);
    } catch {
      // Resilient: skip a single corrupted/obfuscated JSON rather than aborting entire game scan
    }
  }

  // Extract external text documents (.csv / .tsv / .txt / custom data/*.json) used by
  // UskCsvLoader, CSVN_*, ScenarioLoader, and custom anti-translation RPGM games.
  for (const extra of extractRpgmExtraDocEntries(webRoot, liveDataDir)) {
    collect(extra.text, extra.category);
  }

  if (scanPluginsJs) {
    for (const val of extractPluginMenuStrings(gameRoot)) {
      const cat: EntryCategory = isR18Text(val) ? 'r18' : val.length >= 16 || val.includes('\n') ? 'dialogue' : 'ui';
      collect(val, cat);
    }
  } else {
    // Even if scanPluginsJs is toggled off, still extract TextScriptBase / plugin-configured dialogue
    // from js/plugins.js (read-only; translated at runtime via FapTool_MenuTranslate.js)
    const jsDir = path.join(webRoot, 'js');
    const pluginsJsBak = path.join(jsDir, 'plugins.js.bak');
    const pluginsJsPath = path.join(jsDir, 'plugins.js');
    const pluginsJsSrc = fs.existsSync(pluginsJsBak) ? pluginsJsBak : pluginsJsPath;
    if (fs.existsSync(pluginsJsSrc) && fs.statSync(pluginsJsSrc).isFile()) {
      try {
        for (const val of extractSafePluginsConfigStrings(fs.readFileSync(pluginsJsSrc, 'utf8'))) {
          const cat: EntryCategory = isR18Text(val) ? 'r18' : val.length >= 16 || val.includes('\n') ? 'dialogue' : 'ui';
          collect(val, cat);
        }
      } catch {
        // ignore malformed plugins.js
      }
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
  const webRoot = path.dirname(dataDir);
  const backupDir = path.join(webRoot, `${path.basename(dataDir)}_backup`);
  let restoredAny = false;

  if (fs.existsSync(backupDir)) {
    for (const name of fs.readdirSync(backupDir)) {
      if (name.endsWith('.json')) {
        fs.copyFileSync(path.join(backupDir, name), path.join(dataDir, name));
        restoredAny = true;
      }
    }
  }

  const restoredExtra = restoreRpgmExtraDocs(webRoot);
  if (restoredExtra > 0) restoredAny = true;

  const pdir = pluginsDir(gameRoot);
  if (fs.existsSync(pdir) && fs.statSync(pdir).isDirectory()) {
    for (const name of fs.readdirSync(pdir)) {
      if (name.endsWith('.js.bak')) {
        fs.copyFileSync(path.join(pdir, name), path.join(pdir, name.slice(0, -4)));
        restoredAny = true;
      }
    }
  }
  return restoredAny;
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

  const webRoot = path.dirname(dataDir);
  const externIds = collectExternMessageIds(webRoot, dataDir);

  for (const jsonPath of iterTargetFiles(sourceDir)) {
    try {
      const data = readJsonFile(jsonPath);
      let fileReplaced = 0;

      const replace: Visitor = (text, _category, allowWrap) => {
        let translated = translations[text];
        if (typeof translated === 'string' && translated.trim().length > 0 && translated !== text) {
          translated = repairTranslatedControlCodes(text, translated);
          if (allowWrap && wrapWidth > 0) {
            translated = wrapRpgmText(translated, wrapWidth);
          }
          if (allowWrap && !text.trimStart().startsWith(':')) {
            translated = sanitizeColonDirectiveLines(translated);
          }
          fileReplaced++;
          return translated;
        }
        return null;
      };

      visitJsonData(path.basename(jsonPath), data, replace, externIds);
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
    } catch {
      // Skip malformed/unreadable JSON safely
    }
  }

  // Patch external text documents (.csv / .tsv / .txt / custom JSON) with safe backups
  const extraStats = patchRpgmExtraDocs(webRoot, dataDir, translations, createBackup);
  filesModified += extraStats.files_modified;
  stringsReplaced += extraStats.strings_replaced;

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

/**
 * Self-heals an already-patched standard RPG Maker MV/MZ `data/*.json` file (such as `Map*.json`,
 * `CommonEvents.json`, `Troops.json`, or DB files) against its pristine `<webRoot>/data_backup/` copy:
 * - Restores any `401`/`405` event line (or `102`/`357`/DB string) whose original was a `:tag`
 *   directive or inside a `:script`..`:end` block verbatim (fixes `スクリプトが :endタグ で閉じられていません。`).
 * - Converts any rogue leading ASCII `:` injected on a non-directive translated line to full-width `：`.
 * Returns true if the file on disk was repaired.
 */
export function healMutatedRpgmJsonIfNeeded(webRoot: string, absJsonPath: string): boolean {
  try {
    const normWeb = path.resolve(webRoot);
    const resolved = path.resolve(absJsonPath);
    if (!resolved.startsWith(normWeb + path.sep)) return false;

    const dataDir = path.dirname(resolved);
    const baseName = path.basename(resolved);
    const isStandardTarget =
      DB_ARRAY_FILES.has(baseName) ||
      baseName === 'CommonEvents.json' ||
      baseName === 'Troops.json' ||
      (baseName.startsWith('Map') && baseName !== 'MapInfos.json' && baseName.endsWith('.json'));
    if (!isStandardTarget) return false;

    const bakPath = path.join(path.dirname(dataDir), `${path.basename(dataDir)}_backup`, baseName);
    if (!fs.existsSync(bakPath) || !fs.statSync(bakPath).isFile()) return false;

    const orig = readJsonFile(bakPath);
    const cur = readJsonFile(resolved);
    const externIds = collectExternMessageIds(normWeb, dataDir);
    let healed = false;

    const healArgTree = (oNode: unknown, cNode: unknown, depth = 0): void => {
      if (depth > 8 || !oNode || !cNode || typeof oNode !== 'object' || typeof cNode !== 'object') return;
      if (Array.isArray(oNode) && Array.isArray(cNode)) {
        const len = Math.min(oNode.length, cNode.length);
        for (let i = 0; i < len; i++) {
          if (typeof oNode[i] === 'string') {
            if ((isColonDirectiveLine(oNode[i]) || hasColonScriptDirective(oNode[i])) && cNode[i] !== oNode[i]) {
              cNode[i] = oNode[i];
              healed = true;
            }
          } else {
            healArgTree(oNode[i], cNode[i], depth + 1);
          }
        }
        return;
      }
      if (!Array.isArray(oNode) && !Array.isArray(cNode)) {
        const oRec = oNode as Record<string, unknown>;
        const cRec = cNode as Record<string, unknown>;
        for (const k of Object.keys(oRec)) {
          if (!(k in cRec)) continue;
          const oVal = oRec[k];
          if (typeof oVal === 'string') {
            if ((isColonDirectiveLine(oVal) || hasColonScriptDirective(oVal)) && cRec[k] !== oVal) {
              cRec[k] = oVal;
              healed = true;
            }
          } else {
            healArgTree(oVal, cRec[k], depth + 1);
          }
        }
      }
    };

    const healEventList = (oList: unknown, cList: unknown): void => {
      if (!Array.isArray(oList) || !Array.isArray(cList)) return;
      const len = Math.min(oList.length, cList.length);
      let inOrigColonScript = false;
      for (let i = 0; i < len; i++) {
        const oCmd = oList[i] as Record<string, unknown> | null;
        const cCmd = cList[i] as Record<string, unknown> | null;
        if (!oCmd || !cCmd || typeof oCmd !== 'object' || typeof cCmd !== 'object') continue;
        const code = oCmd.code;
        if (code !== 101 && code !== 401 && code !== 105 && code !== 405) {
          inOrigColonScript = false;
        }
        if (cCmd.code !== code) continue;
        const oParams = oCmd.parameters;
        const cParams = cCmd.parameters;
        if (!Array.isArray(oParams) || !Array.isArray(cParams)) continue;

        if ((code === 401 || code === 405) && typeof oParams[0] === 'string') {
          const oText = oParams[0];
          const oTrim = oText.trim();
          const cText = cParams[0];
          if (inOrigColonScript) {
            if (isColonEndLine(oTrim)) inOrigColonScript = false;
            if (cText !== oText) {
              cParams[0] = oText;
              healed = true;
            }
            continue;
          }
          if (isColonScriptStartLine(oTrim)) {
            if (!HAS_INLINE_COLON_END_RE.test(oTrim)) {
              inOrigColonScript = true;
            }
            if (cText !== oText) {
              cParams[0] = oText;
              healed = true;
            }
            continue;
          }
          if (
            isColonDirectiveLine(oTrim) ||
            hasColonScriptDirective(oText) ||
            isExternMessageIdReference(oText, externIds)
          ) {
            if (cText !== oText) {
              cParams[0] = oText;
              healed = true;
            }
            continue;
          }
          if (typeof cText === 'string' && cText !== oText && !oTrim.startsWith(':')) {
            const fixed = sanitizeColonDirectiveLines(cText);
            if (fixed !== cText) {
              cParams[0] = fixed;
              healed = true;
            }
          }
        } else if (code === 102 && Array.isArray(oParams[0]) && Array.isArray(cParams[0])) {
          const oChoices = oParams[0] as unknown[];
          const cChoices = cParams[0] as unknown[];
          for (let j = 0; j < Math.min(oChoices.length, cChoices.length); j++) {
            const oc = oChoices[j];
            if (typeof oc === 'string' && (isColonDirectiveLine(oc) || hasColonScriptDirective(oc)) && cChoices[j] !== oc) {
              cChoices[j] = oc;
              healed = true;
            }
          }
        } else if (code === 357 && oParams.length >= 4 && cParams.length >= 4) {
          if (/externmessage/i.test(String(oParams[0] || ''))) {
            if (JSON.stringify(cParams[3]) !== JSON.stringify(oParams[3])) {
              cParams[3] = JSON.parse(JSON.stringify(oParams[3]));
              healed = true;
            }
          } else {
            healArgTree(oParams[3], cParams[3], 0);
          }
        }
      }
    };

    if (baseName === 'CommonEvents.json' && Array.isArray(orig) && Array.isArray(cur)) {
      for (let i = 0; i < Math.min(orig.length, cur.length); i++) {
        if (orig[i] && cur[i]) {
          healEventList((orig[i] as Record<string, unknown>).list, (cur[i] as Record<string, unknown>).list);
        }
      }
    } else if (baseName === 'Troops.json' && Array.isArray(orig) && Array.isArray(cur)) {
      for (let i = 0; i < Math.min(orig.length, cur.length); i++) {
        const oPages = (orig[i] as Record<string, unknown> | null)?.pages;
        const cPages = (cur[i] as Record<string, unknown> | null)?.pages;
        if (Array.isArray(oPages) && Array.isArray(cPages)) {
          for (let p = 0; p < Math.min(oPages.length, cPages.length); p++) {
            healEventList((oPages[p] as Record<string, unknown> | null)?.list, (cPages[p] as Record<string, unknown> | null)?.list);
          }
        }
      }
    } else if (baseName.startsWith('Map') && orig && cur && typeof orig === 'object' && typeof cur === 'object') {
      const oMap = orig as Record<string, unknown>;
      const cMap = cur as Record<string, unknown>;
      if (typeof oMap.note === 'string' && hasColonScriptDirective(oMap.note) && cMap.note !== oMap.note) {
        cMap.note = oMap.note;
        healed = true;
      }
      const oEvents = oMap.events;
      const cEvents = cMap.events;
      if (Array.isArray(oEvents) && Array.isArray(cEvents)) {
        for (let i = 0; i < Math.min(oEvents.length, cEvents.length); i++) {
          const oe = oEvents[i] as Record<string, unknown> | null;
          const ce = cEvents[i] as Record<string, unknown> | null;
          if (!oe || !ce) continue;
          if (typeof oe.note === 'string' && hasColonScriptDirective(oe.note) && ce.note !== oe.note) {
            ce.note = oe.note;
            healed = true;
          }
          const oPages = oe.pages;
          const cPages = ce.pages;
          if (Array.isArray(oPages) && Array.isArray(cPages)) {
            for (let p = 0; p < Math.min(oPages.length, cPages.length); p++) {
              healEventList((oPages[p] as Record<string, unknown> | null)?.list, (cPages[p] as Record<string, unknown> | null)?.list);
            }
          }
        }
      }
    } else if (DB_ARRAY_FILES.has(baseName) && Array.isArray(orig) && Array.isArray(cur)) {
      for (let i = 0; i < Math.min(orig.length, cur.length); i++) {
        const oObj = orig[i] as Record<string, unknown> | null;
        const cObj = cur[i] as Record<string, unknown> | null;
        if (!oObj || !cObj) continue;
        if (typeof oObj.note === 'string' && hasColonScriptDirective(oObj.note) && cObj.note !== oObj.note) {
          cObj.note = oObj.note;
          healed = true;
        }
        for (const field of DB_TEXT_FIELDS) {
          const oVal = oObj[field];
          if (typeof oVal === 'string' && (isColonDirectiveLine(oVal) || hasColonScriptDirective(oVal)) && cObj[field] !== oVal) {
            cObj[field] = oVal;
            healed = true;
          }
        }
      }
    }

    if (!healed) return false;
    const serialized = JSON.stringify(cur);
    JSON.parse(serialized);
    const tmpPath = `${resolved}.heal.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, serialized, 'utf8');
    fs.renameSync(tmpPath, resolved);
    return true;
  } catch {
    return false;
  }
}
