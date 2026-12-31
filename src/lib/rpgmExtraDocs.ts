/**
 * Extra Document Extractor & Patcher for Modern RPG Maker MV/MZ Games.
 *
 * Many commercial & doujin RPG Maker MV/MZ games (e.g. games using UskCsvLoader.js,
 * UskMiraTerms.js, TextScriptBase.js, CSVN_*, ScenarioLoader, or custom JSON tables)
 * store their dialogue, terms, descriptions, and UI strings outside standard Map/Actors JSON:
 *   1. External `.csv` / `.tsv` tables (`data/*.csv`, nested `data` subdirs, `csv/*.csv`, `text/*.csv`, etc.)
 *   2. External `.txt` scenario/dialogue files inside `data/`, `text/`, `scenario/`, `scenarios/`
 *   3. Custom plugin `.json` files inside `data/` and its subdirectories (non-standard JSON files)
 *
 * Safety & Non-Destructive Guarantees:
 * - Every modified extra file is backed up once under `<webRoot>/faptool_extra_backup/<relPath>`
 *   before the first write, and subsequent scans/re-patches always read from the pristine backup.
 * - `restoreExtraDocs(gameRoot)` restores every backed-up extra file verbatim.
 * - CSV column 0 (lookup IDs like `\TX[id]` / `\TERM[id]`), header rows, dangerous columns
 *   (`id`, `key`, `file`, `voice`, `bgm`, `se`, `script`, `formula`, etc.), filenames, URLs, and
 *   JS expressions are strictly skipped so lookups and game logic never break.
 */

import fs from 'node:fs';
import path from 'node:path';
import { repairTranslatedControlCodes } from './controlCodes';
import { isR18Text } from './prompts';

export const EXTRA_DOCS_BACKUP_DIR_NAME = 'faptool_extra_backup';

const HAS_JP_OR_CJK_RE = /[\u3040-\u30ff\u4e00-\u9fff]/;
const HAS_KANA_RE = /[\u3040-\u30ff]/;

const STANDARD_RPGM_JSON_FILES = new Set([
  'Actors.json',
  'Classes.json',
  'Skills.json',
  'Items.json',
  'Weapons.json',
  'Armors.json',
  'Enemies.json',
  'States.json',
  'CommonEvents.json',
  'Troops.json',
  'System.json',
  'MapInfos.json',
  'Animations.json',
  'Tilesets.json',
  'package.json',
]);

const SKIP_WALK_DIRS = new Set([
  'node_modules',
  '.git',
  '.playwright-cli',
  '.aistudio',
  'img',
  'audio',
  'movies',
  'movie',
  'fonts',
  'effects',
  'icon',
  'icons',
  'save',
  'saves',
  'savedata',
  'js',
  'css',
  'swiftshader',
  'data_backup',
  'www_backup',
  EXTRA_DOCS_BACKUP_DIR_NAME,
  'faptool_adv_backup',
  'assets',
  'covers',
  'dist',
  'locales',
  'pictures',
  'tilesets',
  'faces',
  'characters',
  'enemies',
  'sv_actors',
  'sv_enemies',
  'battlebacks1',
  'battlebacks2',
  'parallaxes',
  'titles1',
  'titles2',
  'bgm',
  'bgs',
  'me',
  'se',
  'shader',
  'shaders',
]);

const SKIP_EXTRA_JSON_BASENAME_RE =
  /^(?:package|package-lock|manifest|tsconfig|jsconfig|config|global|settings|cache|save\d*|file\d*|common|info)\.json$/i;

const SKIP_TXT_BASENAME_RE =
  /^(?:readme|read_me|license|licence|credit|credits|changelog|changes|history|manual|version|notice|copying|authors|package|how_?to_?play|操作説明|お読みください|はじめにお読みください|はじめに|規約|利用規約|更新履歴|クレジット|ライセンス)/i;

const UNSAFE_CELL_VALUE_RE =
  /(?:https?:\/\/|^[A-Za-z0-9_./\\-]+\.(?:png|jpe?g|webp|gif|bmp|ogg|m4a|wav|mp3|mp4|webm|json|csv|tsv|txt|js|css|ttf|otf|woff2?|rpgmvp|rpgmvo|png_|ogg_)$|^\s*(?:function\s*\(|const\s+|let\s+|var\s+|return\s+|if\s*\(|for\s*\(|while\s*\()|\$game[A-Z]|\$data[A-Z]|SceneManager\.|AudioManager\.|PluginManager\.|DataManager\.|ImageManager\.|=>)/i;

const SAFE_TEXT_KEY_RE =
  /(?:^|_|-)(?:text|texts|txt|message|messages|msg|dialogue|dialog|line|lines|body|content|desc|description|help|name|title|subtitle|label|caption|ja|jp|jpn|japanese|speech|serif|talk|choice|choices|flavor|story|summary|hint|tip|tips|term|terms|word|words|speaker|header|footer|display|menu|command|prompt|confirm|cancel|value|str|string|category|subcategory|quest|mission|chapter|section|diary|log|memo|profile|detail|details|info|notice|lore|bio|status|rank|grade|place|area|location|client|reward|effect|explanation|intro|comment|alias|nickname|ruby|tab|tabs|btn|button|page|objective|goal)(?:$|_|-)|(?:表示|名前|名称|説明|テキスト|本文|台詞|セリフ|メッセージ|タイトル|見出し|ヘルプ|会話|選択肢|用語|原文|日本語|内容|概要|解説|詳細|プロフィール|依頼|報酬|場所|地名|項目|分類|カテゴリ|状態|効果|目標|履歴|日記|備考|紹介|特徴|ヒント|通知)/i;

const DANGEROUS_KEY_RE =
  /(?:^|_|-)(?:id|uid|uuid|key|code|symbol|sym|file|filename|filepath|path|dir|folder|url|uri|img|image|pic|picture|bg|background|icon|face|char|character|sprite|motion|audio|bgm|bgs|me|se|sound|voice|vo|cv|font|switch|sw|var|variable|script|eval|formula|cond|condition|expr|expression|regex|regexp|type|kind|tag|meta|note|command|cmd|event|map|common|flag|color|colour|align|width|height|size|x|y|z|ox|oy|pos|opacity|alpha|vol|volume|pitch|pan|rate|ratio|min|max|num|count|index|idx|order|sort|priority|param|params|anim|animation|effect_id|se_name|bgm_name)(?:$|_|-)|(?:ファイル|画像|音声|効果音|ボイス|スイッチ|変数|シンボル|タグ|スクリプト|計算式|条件|座標|幅|高さ|番号|識別子)/i;

// Case-sensitive camelCase/PascalCase suffix check (e.g. MessageID, messageId, textId, voiceFile, bgmName, メッセージID)
const CAMEL_DANGEROUS_KEY_RE =
  /[a-z0-9\u3040-\u30ff\u4e00-\u9fff](?:Id|ID|Uid|UUID|Key|Code|File|Path|Url|Uri|Tag|Cmd|Flag|Var|Switch|Expr|Formula|Script|Symbol|Index|Idx|Type|Kind)$/;

// CJK-prefixed ID/key/code columns (e.g. メッセージID, メッセージid, メッセージＩＤ, テキストキー, 用語コード)
const CJK_DANGEROUS_KEY_RE =
  /[\u3040-\u30ff\u4e00-\u9fff](?:id|uid|uuid|key|code|ＩＤ|キー|コード)$/i;

export interface ExtraDocEntry {
  text: string;
  category: 'ui' | 'dialogue' | 'r18';
}

export const COLON_DIRECTIVE_LINE_RE = /^:[A-Za-z_][A-Za-z0-9_-]*(?:[\s:;=(/\[]|$)/;
export const COLON_SCRIPT_START_RE = /^:(?:script|eval|js)(?:[\s:;=(/\[]|$)/i;
export const COLON_END_TAG_RE = /^:end(?:[\s:;=(/\[]|$)/i;
export const HAS_INLINE_COLON_END_RE = /(?:^|[\s\r\n]):end(?:[\s:;=(/\[]|$)/i;
export const HAS_COLON_SCRIPT_TAG_RE = /(?:^|[\s\r\n]):(?:script|eval|js|end)(?:[\s:;=(/\[]|$)/i;

export function isColonDirectiveLine(val: string): boolean {
  return COLON_DIRECTIVE_LINE_RE.test(val.trim());
}

export function isColonScriptStartLine(val: string): boolean {
  return COLON_SCRIPT_START_RE.test(val.trim());
}

export function isColonEndLine(val: string): boolean {
  return COLON_END_TAG_RE.test(val.trim());
}

export function hasColonScriptDirective(val: string): boolean {
  return HAS_COLON_SCRIPT_TAG_RE.test(val);
}

export function hasAnyColonDirectiveLine(val: string): boolean {
  if (!val || !val.includes(':')) return false;
  return /(?:^|\r?\n)[ \t]*:[A-Za-z_][A-Za-z0-9_-]*(?:[\s:;=(/\[]|$)/.test(val);
}

export function sanitizeColonDirectiveLines(text: string): string {
  if (!text || !text.includes(':')) return text;
  return text.replace(/^([ \t]*):/gm, '$1：');
}

export function hasUnclosedColonScriptInRow(row: string[] | undefined): boolean {
  if (!row || row.length === 0) return false;
  const cells = row.length > 1 ? row.slice(1) : row;
  let inScript = false;
  for (const cell of cells) {
    if (!cell || (!inScript && !/:(?:script|eval|js)/i.test(cell))) continue;
    const lines = cell.split(/\r?\n/);
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      if (!inScript && isColonScriptStartLine(t) && !HAS_INLINE_COLON_END_RE.test(t)) {
        inScript = true;
      } else if (inScript && isColonEndLine(t)) {
        inScript = false;
      }
    }
  }
  return inScript;
}

function countUnclosedColonScriptsInRows(rows: string[][]): number {
  let count = 0;
  for (const row of rows) {
    if (hasUnclosedColonScriptInRow(row)) count++;
  }
  return count;
}

export function isLikelyJsCodeString(val: string): boolean {
  const s = val.trim();
  if (!s) return false;
  if (/^\s*(?:function\s*\(|const\s+|let\s+|var\s+|return\s+|if\s*\(|for\s*\(|while\s*\(|switch\s*\(|try\s*\{)/.test(s)) {
    return true;
  }
  if (/(?:\$game[A-Z]\w*|\$data[A-Z]\w*|SceneManager\.|PluginManager\.|AudioManager\.|ImageManager\.|DataManager\.|StorageManager\.|ConfigManager\.|Input\.|TouchInput\.|Graphics\.|Math\.\w+\()/.test(s)) {
    return true;
  }
  if (/(?:=>|===|!==|&&|\|\|)/.test(s) && !HAS_KANA_RE.test(s)) {
    return true;
  }
  return false;
}

export function isSafeExtraTextValue(val: unknown): val is string {
  if (typeof val !== 'string') return false;
  const s = val.trim();
  if (s.length < 1) return false;
  if (isColonDirectiveLine(s) || hasColonScriptDirective(val)) return false;
  if (!HAS_JP_OR_CJK_RE.test(s)) return false;
  // Pure control codes or punctuation without meaningful words
  const strippedCodes = s.replace(/\\[A-Za-z]+(?:\[[^\]]*\])?/g, '').trim();
  if (!strippedCodes || !HAS_JP_OR_CJK_RE.test(strippedCodes)) return false;
  if (UNSAFE_CELL_VALUE_RE.test(s) || isLikelyJsCodeString(s)) return false;
  // Never translate raw JSON objects/arrays
  if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === 'object') return false;
    } catch {
      // e.g. "[警告] 危險" — safe
    }
  }
  return true;
}

export function isSafeTextKeyName(key: string): boolean {
  if (!key) return false;
  if (DANGEROUS_KEY_RE.test(key) || CAMEL_DANGEROUS_KEY_RE.test(key) || CJK_DANGEROUS_KEY_RE.test(key)) {
    return false;
  }
  return SAFE_TEXT_KEY_RE.test(key);
}

export function isDangerousKeyName(key: string): boolean {
  if (!key) return false;
  return DANGEROUS_KEY_RE.test(key) || CAMEL_DANGEROUS_KEY_RE.test(key) || CJK_DANGEROUS_KEY_RE.test(key);
}

/**
 * Decodes a text file buffer supporting UTF-8 (with/without BOM), UTF-16LE BOM, and Shift-JIS (CP932).
 */
export function decodeExtraDocBuffer(buf: Buffer): {
  text: string;
  hasBom: boolean;
  encoding: 'utf8' | 'utf16le' | 'shift_jis';
  eol: '\r\n' | '\n';
} {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    const text = buf.subarray(2).toString('utf16le');
    return { text, hasBom: true, encoding: 'utf16le', eol: text.includes('\r\n') ? '\r\n' : '\n' };
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    const text = buf.subarray(3).toString('utf8');
    return { text, hasBom: true, encoding: 'utf8', eol: text.includes('\r\n') ? '\r\n' : '\n' };
  }
  const utf8 = buf.toString('utf8');
  if (!utf8.includes('\uFFFD')) {
    return { text: utf8, hasBom: false, encoding: 'utf8', eol: utf8.includes('\r\n') ? '\r\n' : '\n' };
  }
  try {
    const sjis = new TextDecoder('shift_jis').decode(buf);
    if (HAS_JP_OR_CJK_RE.test(sjis)) {
      return { text: sjis, hasBom: false, encoding: 'shift_jis', eol: sjis.includes('\r\n') ? '\r\n' : '\n' };
    }
  } catch {
    // fallback to utf8
  }
  return { text: utf8, hasBom: false, encoding: 'utf8', eol: utf8.includes('\r\n') ? '\r\n' : '\n' };
}

/**
 * Exact loop-safe simulation of `ExternMessage.js` (`into-vision/ExternMessage`)
 * `CsvImportor.parseFromCSV`, used to validate that patched CSV output never causes
 * quote desync or `ExternalMessage: Do not use '[',']' in MessageID.` crashes.
 */
export function parseExternMessageCsvRaw(rawText: string): string[][] {
  const text = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const result: string[][] = [];
  let currentLine: string[] = [];
  let begin = 0;

  const getToken = (b: number, count: number): string => {
    if (count >= 2 && text[b] === '"') {
      return text.substring(b + 1, b + count - 1);
    }
    return text.substring(b, b + count);
  };

  const nextDoubleQuat = (startIdx: number): number => {
    let idx = startIdx;
    while (idx < text.length) {
      idx = text.indexOf('"', idx);
      if (idx < 0) return text.length;
      if (text[idx - 1] === '\\') {
        idx++;
        continue;
      }
      return idx;
    }
    return text.length;
  };

  const pushToken = (endIdx: number) => {
    currentLine.push(getToken(begin, endIdx - begin));
    begin = endIdx + 1;
  };

  for (let index = 0; index < text.length; ++index) {
    const c = text[index];
    if (c === ',') {
      pushToken(index);
    } else if (c === '"') {
      index = nextDoubleQuat(index + 1);
    } else if (c === '\n') {
      pushToken(index);
      result.push(currentLine);
      currentLine = [];
    }
  }
  if (text.length !== begin || currentLine.length > 0) {
    pushToken(text.length);
    result.push(currentLine);
  }
  return result;
}

function detectBackslashQuoteEscapeInCsv(text: string, delimiter: ',' | '\t'): boolean {
  // Detect ExternMessage-style `\"` escaped quotes inside a quoted field
  // (where `\"` is NOT immediately followed by delimiter / CR / LF / EOF / `"`)
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '\\' && text[i + 1] === '"') {
        const after = text[i + 2];
        if (after !== undefined && after !== delimiter && after !== '\r' && after !== '\n' && after !== '"') {
          return true;
        }
      }
      if (ch === '"') {
        if (text[i + 1] === '"') {
          i++;
          continue;
        }
        inQuotes = false;
      }
    } else if (ch === '"' && (i === 0 || text[i - 1] === delimiter || text[i - 1] === '\n' || text[i - 1] === '\r')) {
      inQuotes = true;
    }
  }
  return false;
}

/**
 * RFC-4180 compliant CSV / TSV parser supporting multi-line quoted cells, `""` escapes,
 * and optional `ExternMessage.js`-style `\"` quote escapes inside quoted cells.
 */
export function parseDelimitedTable(
  text: string,
  delimiter: ',' | '\t',
  options?: { backslashQuoteEscape?: boolean },
): string[][] {
  const allowBackslashEscape = Boolean(options?.backslashQuoteEscape);
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i];
    if (inQuotes) {
      if (allowBackslashEscape && ch === '\\' && i + 1 < len && text[i + 1] === '"') {
        cell += '\\"';
        i += 2;
        continue;
      }
      if (ch === '"') {
        if (i + 1 < len && text[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      cell += ch;
      i++;
      continue;
    }

    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
      i++;
      continue;
    }
    if (ch === delimiter) {
      row.push(cell);
      cell = '';
      i++;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      if (ch === '\r' && i + 1 < len && text[i + 1] === '\n') i += 2;
      else i++;
      continue;
    }
    cell += ch;
    i++;
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

export function serializeDelimitedTable(
  rows: string[][],
  delimiter: ',' | '\t',
  eol: '\r\n' | '\n',
  trailingNewline: boolean,
  options?: {
    externMessageSafe?: boolean;
    protectedRowIndices?: Set<number>;
    protectedCells?: Set<string>;
    backslashQuoteEscape?: boolean;
  },
): string {
  const externSafe = Boolean(options?.externMessageSafe);
  const protectedRows = options?.protectedRowIndices;
  const protectedCells = options?.protectedCells;
  const useBsEscape = Boolean(options?.backslashQuoteEscape);

  const escapeBackslashQuotes = (val: string): string => {
    let escaped = '';
    for (let i = 0; i < val.length; i++) {
      if (val[i] === '"') {
        let bs = 0;
        for (let j = i - 1; j >= 0 && val[j] === '\\'; j--) bs++;
        escaped += bs % 2 === 1 ? '"' : '\\"';
      } else {
        escaped += val[i];
      }
    }
    if (escaped.endsWith('\\')) escaped += ' ';
    return escaped;
  };

  const quoteCell = (val: string, isProtected: boolean): string => {
    if (isProtected) {
      const mustQuote = val.includes(delimiter) || val.includes('\n') || val.includes('\r') || val.startsWith('"');
      if (!mustQuote) return val;
      if (useBsEscape) {
        return `"${escapeBackslashQuotes(val)}"`;
      }
      return `"${val.replace(/"/g, '""')}"`;
    }
    const needsQuote = val.includes('"') || val.includes(delimiter) || val.includes('\n') || val.includes('\r');
    if (needsQuote) {
      let safeVal = val;
      if (externSafe) {
        // ExternMessage.js CsvImportor.nextDoubleQuat loops `while (text[index - 1] == '\\')`:
        // 1) A quoted cell ending with `\` causes ExternMessage.js to swallow the closing `"` and
        //    corrupt subsequent rows (throwing "Do not use '[',']' in MessageID.").
        // 2) `\"` followed by `"` (from RFC-4180 doubling) also breaks quote pairing.
        safeVal = safeVal.replace(/\\"/g, '”').replace(/"/g, '”');
        if (safeVal.endsWith('\\')) {
          safeVal += ' ';
        }
        return `"${safeVal}"`;
      }
      return `"${safeVal.replace(/"/g, '""')}"`;
    }
    return val;
  };
  const body = rows
    .map((r, rIdx) => {
      const rowProt = Boolean(protectedRows?.has(rIdx));
      return r
        .map((cell, cIdx) => quoteCell(cell, rowProt || Boolean(protectedCells?.has(`${rIdx}:${cIdx}`))))
        .join(delimiter);
    })
    .join(eol);
  return trailingNewline ? body + eol : body;
}

function detectDelimiter(filePath: string, text: string): ',' | '\t' {
  if (filePath.toLowerCase().endsWith('.tsv')) return '\t';
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const tabCount = (firstLine.match(/\t/g) || []).length;
  const commaCount = (firstLine.match(/,/g) || []).length;
  return tabCount > commaCount && tabCount >= 1 ? '\t' : ',';
}

function looksLikeCsvHeaderRow(row: string[]): boolean {
  if (!row || row.length === 0) return false;
  const nonEmpty = row.map((c) => c.trim()).filter(Boolean);
  if (nonEmpty.length === 0) return false;
  let headerHits = 0;
  let sentenceHits = 0;
  for (const c of nonEmpty) {
    if (c.length > 28 || /[。！？「」『』]/.test(c)) {
      sentenceHits++;
    } else if (/^[A-Za-z_][A-Za-z0-9_ -]{0,24}$/.test(c) || isSafeTextKeyName(c) || isDangerousKeyName(c)) {
      headerHits++;
    }
  }
  if (sentenceHits > 0) return false;
  return headerHits >= Math.max(1, Math.ceil(nonEmpty.length * 0.6));
}

function classifyExtraText(text: string): 'ui' | 'dialogue' | 'r18' {
  if (isR18Text(text)) return 'r18';
  if (text.length >= 16 || /[。！？…「」『』\n]/.test(text)) return 'dialogue';
  return 'ui';
}

export interface ExtraDocFile {
  absPath: string;
  relPath: string;
  kind: 'csv' | 'txt' | 'json';
}

/**
 * Discovers extra translatable documents (`.csv`, `.tsv`, `.txt`, and custom non-standard `.json`)
 * inside an RPG Maker MV/MZ game's webRoot (`data/`, `csv/`, `text/`, `scenario/`, etc.).
 */
export function discoverRpgmExtraDocs(webRoot: string, dataDir: string): ExtraDocFile[] {
  const normWeb = path.resolve(webRoot);
  const normData = path.resolve(dataDir);
  const results: ExtraDocFile[] = [];
  const seen = new Set<string>();

  const pushFile = (absPath: string, kind: 'csv' | 'txt' | 'json') => {
    const resolved = path.resolve(absPath);
    if (seen.has(resolved)) return;
    try {
      const st = fs.statSync(resolved);
      if (!st.isFile() || st.size === 0 || st.size > 12 * 1024 * 1024) return;
    } catch {
      return;
    }
    seen.add(resolved);
    const relPath = path.relative(normWeb, resolved).replace(/\\/g, '/');
    results.push({ absPath: resolved, relPath, kind });
  };

  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const insideSubdir = depth >= 1 || path.resolve(dir) === normData;
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        const low = ent.name.toLowerCase();
        if (SKIP_WALK_DIRS.has(low) || low.endsWith('_backup') || low.startsWith('.')) continue;
        walk(full, depth + 1);
        continue;
      }
      if (!ent.isFile()) continue;
      const lowName = ent.name.toLowerCase();
      if (lowName.endsWith('.csv') || lowName.endsWith('.tsv')) {
        pushFile(full, 'csv');
      } else if (lowName.endsWith('.txt') && insideSubdir && !SKIP_TXT_BASENAME_RE.test(ent.name)) {
        pushFile(full, 'txt');
      } else if (lowName.endsWith('.json') && insideSubdir) {
        // Scan custom JSON inside data/ and any non-media game subdirectory (events/, quest/, book/, etc.),
        // skipping standard RPG Maker core JSON files and config/save JSON files.
        if (STANDARD_RPGM_JSON_FILES.has(ent.name)) continue;
        if (/^Map\d+\.json$/i.test(ent.name)) continue;
        if (SKIP_EXTRA_JSON_BASENAME_RE.test(ent.name)) continue;
        pushFile(full, 'json');
      }
    }
  };

  walk(normWeb, 0);
  return results;
}

function getExtraBackupPath(webRoot: string, relPath: string): string {
  return path.join(path.resolve(webRoot), EXTRA_DOCS_BACKUP_DIR_NAME, relPath);
}

function resolveExistingExtraBackupPath(webRoot: string, relPath: string): string | null {
  const normWeb = path.resolve(webRoot);
  const primary = getExtraBackupPath(normWeb, relPath);
  const hasPrimary = fs.existsSync(primary) && fs.statSync(primary).isFile();

  const normRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  let dataBak: string | null = null;
  if (normRel.toLowerCase().startsWith('data/')) {
    const candidate = path.join(normWeb, 'data_backup', normRel.slice('data/'.length));
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      dataBak = candidate;
    }
  }

  if (hasPrimary && dataBak && /\.(?:csv|tsv)$/i.test(normRel)) {
    try {
      const primaryDec = decodeExtraDocBuffer(fs.readFileSync(primary));
      if (/:(?:script|eval|js)/i.test(primaryDec.text)) {
        const delim = detectDelimiter(primary, primaryDec.text);
        const primaryRows = parseDelimitedTable(primaryDec.text, delim, {
          backslashQuoteEscape: detectBackslashQuoteEscapeInCsv(primaryDec.text, delim),
        });
        const primaryUnclosed = countUnclosedColonScriptsInRows(primaryRows);
        if (primaryUnclosed > 0) {
          const dataDec = decodeExtraDocBuffer(fs.readFileSync(dataBak));
          const dataRows = parseDelimitedTable(dataDec.text, delim, {
            backslashQuoteEscape: detectBackslashQuoteEscapeInCsv(dataDec.text, delim),
          });
          if (countUnclosedColonScriptsInRows(dataRows) < primaryUnclosed) {
            return dataBak;
          }
        }
      }
    } catch {
      // fall through to primary backup
    }
  }

  if (hasPrimary) return primary;
  if (dataBak) return dataBak;
  return null;
}

function readExtraDocSourceBuffer(webRoot: string, doc: ExtraDocFile): Buffer {
  const bakPath = resolveExistingExtraBackupPath(webRoot, doc.relPath);
  if (bakPath) {
    return fs.readFileSync(bakPath);
  }
  return fs.readFileSync(doc.absPath);
}

function backupExtraDocOnce(webRoot: string, doc: ExtraDocFile): void {
  const bakPath = getExtraBackupPath(webRoot, doc.relPath);
  if (fs.existsSync(bakPath)) return;
  fs.mkdirSync(path.dirname(bakPath), { recursive: true });
  fs.copyFileSync(doc.absPath, bakPath);
}

function isAssetDescriptorObj(rec: Record<string, unknown>): boolean {
  const keys = Object.keys(rec);
  const hasVolume = keys.includes('volume') && (keys.includes('pitch') || keys.includes('pan'));
  return hasVolume;
}

function visitCustomJsonNode(
  node: unknown,
  parentKey: string,
  inArrayIndex: number,
  inArrayLength: number,
  visitor: (text: string, category: 'ui' | 'dialogue' | 'r18') => string | null,
  depth = 0,
): unknown {
  if (depth > 14 || node === null || node === undefined) return node;
  if (typeof node === 'string') {
    if (isDangerousKeyName(parentKey)) return node;
    // Allow if:
    // 1. Parent key is an explicit text key (allows pure-Kanji labels like "回想", "実績")
    // 2. Value contains Japanese Hiragana/Katakana under any non-dangerous key (handles flat { "TERM_ID": "ラビリンスガイド" } JSONs)
    // 3. Element of a string array (skipping column 0 lookup IDs of [id, text] tuples unless Kana)
    const allowByKey = parentKey ? isSafeTextKeyName(parentKey) : false;
    const allowByKanaDict = Boolean(parentKey) && HAS_KANA_RE.test(node);
    const allowByArray =
      inArrayIndex >= 0 &&
      (inArrayLength === 1 || inArrayIndex >= 1 || HAS_KANA_RE.test(node));
    if ((allowByKey || allowByKanaDict || allowByArray) && isSafeExtraTextValue(node)) {
      const next = visitor(node, classifyExtraText(node));
      if (next !== null) return next;
    }
    return node;
  }
  if (Array.isArray(node)) {
    let inColonScriptBlock = false;
    for (let i = 0; i < node.length; i++) {
      const el = node[i];
      if (typeof el === 'string') {
        const elTrim = el.trim();
        if (inColonScriptBlock) {
          if (isColonEndLine(elTrim)) {
            inColonScriptBlock = false;
          }
          continue;
        }
        if (isColonScriptStartLine(elTrim)) {
          if (!HAS_INLINE_COLON_END_RE.test(elTrim)) {
            inColonScriptBlock = true;
          }
          continue;
        }
        const res = visitCustomJsonNode(el, parentKey, i, node.length, visitor, depth + 1);
        if (res !== el) {
          node[i] =
            typeof res === 'string' && !elTrim.startsWith(':')
              ? sanitizeColonDirectiveLines(res)
              : res;
        }
      } else {
        inColonScriptBlock = false;
        visitCustomJsonNode(el, parentKey, -1, 0, visitor, depth + 1);
      }
    }
    return node;
  }
  if (typeof node === 'object') {
    const rec = node as Record<string, unknown>;
    if (isAssetDescriptorObj(rec)) return node;
    for (const k of Object.keys(rec)) {
      if (isDangerousKeyName(k)) continue;
      const v = rec[k];
      if (typeof v === 'string') {
        const res = visitCustomJsonNode(v, k, -1, 0, visitor, depth + 1);
        if (res !== v) {
          rec[k] =
            typeof res === 'string' && !v.trimStart().startsWith(':')
              ? sanitizeColonDirectiveLines(res)
              : res;
        }
      } else {
        visitCustomJsonNode(v, k, -1, 0, visitor, depth + 1);
      }
    }
  }
  return node;
}

/**
 * Sanitizes translated text written into external RPG Maker `.txt` / `.csv` files (especially
 * `ExternMessage.js` `.txt` message databases where lines starting with `[` are parsed as
 * `[MessageID]` headers and throw `ExternalMessage: Do not use '[',']' in MessageID.` if any
 * inner `[` or `]` such as `\C[2]...\C[0]` appears on a line starting with `[`).
 *
 * Preserves all RPG Maker escape/control codes (`\C[2]`, `\N[1]`, `\V[10]`, `\I[5]`, `\tx[id]`, etc.)
 * while converting AI-hallucinated half-width `[...]` tags (not preceded by `\Letters` and not present
 * verbatim in the original Japanese text) into safe full-width `【...】`.
 */
export function sanitizeExtraTxtTranslatedLine(originalLine: string, translated: string, eol: '\r\n' | '\n' = '\n'): string {
  if (!translated) return translated;
  const origTrim = originalLine.trim();
  const origStartedWithDirective = /^(?:\/\/|#|;|@|\*|<|\/\*)/.test(origTrim);
  const origStartedWithColon = origTrim.startsWith(':');

  const sanitizeSingleLine = (rawSub: string): string => {
    let s = rawSub;
    // 1. Convert non-control-code half-width `[inner]` into full-width `【inner】`
    //    (skip `\Code[...]` RPG Maker escape sequences and literal `[inner]` present in originalLine)
    let out = '';
    let idx = 0;
    while (idx < s.length) {
      if (s[idx] === '[') {
        // Check if preceded by an RPG Maker escape command `\Letters` (e.g. `\C[2]`, `\N[1]`, `\tx[id]`, `\px[10]`)
        const before = s.slice(0, idx);
        const isRpgmCode = /\\[A-Za-z_][A-Za-z0-9_]*$/.test(before);
        if (!isRpgmCode) {
          const closeIdx = s.indexOf(']', idx + 1);
          if (closeIdx > idx) {
            const inner = s.slice(idx + 1, closeIdx);
            const token = s.slice(idx, closeIdx + 1);
            // Convert if nested `[` inside, OR if not verbatim in originalLine, OR if at line start
            const isAtLineStart = before.trim().length === 0;
            if (isAtLineStart || inner.includes('[') || !originalLine.includes(token)) {
              if (!inner.includes('[')) {
                out += `【${inner}】`;
                idx = closeIdx + 1;
                continue;
              }
            }
          }
          // Unclosed or nested `[` at line start (or non-code `[` at line start): force full-width `［`
          if (before.trim().length === 0) {
            out += '［';
            idx++;
            continue;
          }
        }
      }
      out += s[idx];
      idx++;
    }
    s = out;

    // 2. Final ironclad guarantee: a translated dialogue line in `.txt` MUST NEVER start with `[`
    if (/^\s*\[/.test(s)) {
      s = s.replace(/^(\s*)\[/, '$1［');
    }

    // 2b. Never let a translated dialogue line start with ASCII `:` when original did not,
    //     so colon-tag scenario plugins (`:script` / `:end` / `:bg` / `:chara`) never misparse it.
    if (!origStartedWithColon && /^\s*:/.test(s)) {
      s = s.replace(/^(\s*):/, '$1：');
    }

    // 3. Guard accidental leading comment/command symbols when original did not start with them
    if (!origStartedWithDirective && /^\s*(?:\/\/|#|;|@|\*|<|\/\*)/.test(s)) {
      s = s.replace(/^(\s*)/, '$1\u3000');
    }

    return s;
  };

  if (translated.includes('\n') || translated.includes('\r')) {
    return translated.split(/\r?\n/).map(sanitizeSingleLine).join(eol);
  }
  return sanitizeSingleLine(translated);
}

function encodeExtraDocText(
  outStr: string,
  encoding: 'utf8' | 'utf16le' | 'shift_jis',
  hasBom: boolean,
): Buffer {
  if (encoding === 'utf16le') {
    return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(outStr, 'utf16le')]);
  }
  return hasBom
    ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(outStr, 'utf8')])
    : Buffer.from(outStr, 'utf8');
}

/**
 * Sanitizes a translated CSV/TSV cell before serialization so `ExternMessage.js`
 * (`CsvImportor.parseFromCSV`) and other RPG Maker CSV loaders never suffer quote desync,
 * unexpected line splits, or trailing-backslash quote swallowing.
 */
export function sanitizeExtraCsvTranslatedCell(
  originalCell: string,
  translatedCell: string,
  eol: '\r\n' | '\n' = '\n',
): string {
  if (!translatedCell) return translatedCell;
  let out = translatedCell;

  // 1. If the original cell had no physical newline, collapse any AI-inserted physical newline
  //    so naive line-splitting CSV loaders never split the row and treat line 2 as a MessageID.
  if (!originalCell.includes('\n') && !originalCell.includes('\r')) {
    if (out.includes('\n') || out.includes('\r')) {
      const replacement = originalCell.includes('\\n') ? '\\n' : ' ';
      out = out.replace(/\r?\n/g, replacement);
    }
  } else {
    out = out.replace(/\r?\n/g, eol);
  }

  // 2. If the original cell had no ASCII double quote `"`, convert AI-inserted ASCII `"`
  //    to safe full-width quotes so `ExternMessage.js` never encounters `""` or `\"` desync.
  if (!originalCell.includes('"') && out.includes('"')) {
    out = out.replace(/"([^"\r\n]+)"/g, '「$1」').replace(/"/g, '”');
  }

  // 3. Never allow a translated cell to end with a stray bare backslash `\` when original didn't,
  //    because ExternMessage.js's `nextDoubleQuat` checks `text[index - 1] == '\\'` and swallows the closing `"`.
  if (!originalCell.endsWith('\\') && out.endsWith('\\')) {
    out = out.replace(/\\+$/, '');
  }

  // 4. Never allow a translated cell line to start with ASCII `:` when original did not,
  //    so colon-tag scenario loaders (`:script` / `:end`) never misparse dialogue as script directives.
  if (!originalCell.trimStart().startsWith(':')) {
    out = sanitizeColonDirectiveLines(out);
  }

  return out;
}

function hasExternMessageInvalidIds(rows: string[][]): boolean {
  for (const row of rows) {
    const id = row[0] ?? '';
    if (!id) continue;
    if (id.includes('[')) return true;
  }
  return false;
}

function visitCsvDocument(
  filePath: string,
  buf: Buffer,
  visitor: (text: string, category: 'ui' | 'dialogue' | 'r18') => string | null,
): { modified: boolean; serialized?: Buffer } {
  const decoded = decodeExtraDocBuffer(buf);
  const delimiter = detectDelimiter(filePath, decoded.text);
  const usesBackslashEscape = detectBackslashQuoteEscapeInCsv(decoded.text, delimiter);
  const rows = parseDelimitedTable(decoded.text, delimiter, { backslashQuoteEscape: usesBackslashEscape });
  if (rows.length === 0) return { modified: false };

  const isExternFile = /extern/i.test(path.basename(filePath));
  let maxCols = 0;
  for (const r of rows) {
    if (r.length > maxCols) maxCols = r.length;
  }

  const hasHeader = looksLikeCsvHeaderRow(rows[0]);
  const headerRow = hasHeader ? rows[0].map((c) => c.trim()) : [];
  const startRow = hasHeader ? 1 : 0;
  const origRowsSnapshot = rows.map((r) => r.slice());
  let changed = false;
  let inRowColonScriptBlock = false;
  const protectedRowIndices = new Set<number>();
  const protectedCells = new Set<string>();

  const visitMultiLineColonCell = (
    rawCell: string,
    initialInScript = false,
  ): { nextCell: string; cellChanged: boolean; endsInScript: boolean } => {
    const cellEol = rawCell.includes('\r\n') ? '\r\n' : '\n';
    const subLines = rawCell.split(/\r?\n/);
    let inSubScript = initialInScript;
    let subChanged = false;
    for (let li = 0; li < subLines.length; li++) {
      const subLine = subLines[li];
      const subTrim = subLine.trim();
      if (!subTrim) continue;
      if (inSubScript) {
        if (isColonEndLine(subTrim)) inSubScript = false;
        continue;
      }
      if (isColonScriptStartLine(subTrim)) {
        if (!HAS_INLINE_COLON_END_RE.test(subTrim)) {
          inSubScript = true;
        }
        continue;
      }
      if (isColonDirectiveLine(subTrim) || subTrim.startsWith(':') || hasColonScriptDirective(subLine)) {
        continue;
      }
      if (!isSafeExtraTextValue(subTrim)) continue;
      const nextSub = visitor(subTrim, classifyExtraText(subTrim));
      if (nextSub !== null && nextSub !== subTrim) {
        const safeSub = sanitizeExtraCsvTranslatedCell(subTrim, nextSub, decoded.eol);
        if (safeSub !== subTrim) {
          const lead = subLine.slice(0, subLine.indexOf(subTrim));
          const trail = subLine.slice(subLine.indexOf(subTrim) + subTrim.length);
          subLines[li] = lead + safeSub + trail;
          subChanged = true;
        }
      }
    }
    return {
      nextCell: subChanged ? subLines.join(cellEol) : rawCell,
      cellChanged: subChanged,
      endsInScript: inSubScript,
    };
  };

  for (let r = startRow; r < rows.length; r++) {
    const row = rows[r];
    if (!row || row.length === 0) continue;
    // Skip comment lines, colon-tag script blocks (`:script` / `:script[immediate]` .. `:end`),
    // continuation rows (empty col 0 with col 1 directive), and ExternMessage `[MessageID]` headers
    const firstTrim = (row[0] || '').trim();
    const rowProbeTrim = firstTrim || (row[1] || '').trim();
    if (inRowColonScriptBlock) {
      protectedRowIndices.add(r);
      if (isColonEndLine(firstTrim) || (!firstTrim && isColonEndLine(rowProbeTrim))) {
        inRowColonScriptBlock = false;
      }
      continue;
    }
    if (isColonScriptStartLine(firstTrim) || (!firstTrim && isColonScriptStartLine(rowProbeTrim))) {
      protectedRowIndices.add(r);
      const scriptLine = firstTrim || rowProbeTrim;
      if (!HAS_INLINE_COLON_END_RE.test(scriptLine)) {
        inRowColonScriptBlock = true;
      }
      continue;
    }
    if (firstTrim.startsWith('//') || firstTrim.startsWith('#') || firstTrim.startsWith(':')) {
      if (firstTrim.startsWith(':')) protectedRowIndices.add(r);
      continue;
    }
    // Single-column `[MessageID]` or `<tag>` section headers are structural markers — skip row.
    // Multi-column rows (`row.length >= 2`) skip only column 0 below so dialogue columns 1..N still translate.
    if (row.length <= 1 && (firstTrim.startsWith('[') || firstTrim.startsWith('<'))) {
      continue;
    }

    let inColColonScript = false;
    for (let c = 0; c < row.length; c++) {
      const colHeader = headerRow[c] || '';
      if (colHeader && isDangerousKeyName(colHeader)) continue;
      // In ExternMessage CSVs and multi-column CSVs (maxCols >= 2), column 0 is almost always
      // the lookup ID (`MessageID` / `\TX[id]` / `\TERM[id]`). Never translate column 0 even on
      // 1-column rows unless header explicitly marks it as a safe non-ID text column AND it's not an ExternMessage CSV.
      if (c === 0) {
        if (isExternFile) continue;
        if (maxCols >= 2 && !(colHeader && isSafeTextKeyName(colHeader))) continue;
      }
      const val = row[c];
      const valTrim = val.trim();
      const isMultiLine = val.includes('\n') || val.includes('\r');

      // Multi-line ExternMessage CSV cell containing `:script`/`:script[immediate]`/`:end`/`:face[...]`/`:page`
      // OR continuing an open `:script` from a previous column:
      // translate ONLY non-directive dialogue lines outside `:script ... :end` and propagate `inColColonScript`!
      if (isMultiLine && (inColColonScript || hasColonScriptDirective(val) || hasAnyColonDirectiveLine(val))) {
        protectedCells.add(`${r}:${c}`);
        const subRes = visitMultiLineColonCell(val, inColColonScript);
        inColColonScript = subRes.endsInScript;
        if (subRes.cellChanged) {
          row[c] = subRes.nextCell;
          changed = true;
        }
        continue;
      }

      if (inColColonScript) {
        protectedCells.add(`${r}:${c}`);
        if (isColonEndLine(valTrim)) {
          inColColonScript = false;
        }
        continue;
      }
      if (isColonScriptStartLine(valTrim)) {
        protectedCells.add(`${r}:${c}`);
        if (!HAS_INLINE_COLON_END_RE.test(valTrim)) {
          inColColonScript = true;
        }
        continue;
      }
      if (c === 0 && (valTrim.startsWith('[') || val.includes('['))) continue;

      if (isColonDirectiveLine(valTrim) || hasColonScriptDirective(val)) {
        protectedCells.add(`${r}:${c}`);
        continue;
      }
      if (!isSafeExtraTextValue(val)) continue;
      const next = visitor(val, classifyExtraText(val));
      if (next !== null && next !== val) {
        let safeCell = sanitizeExtraCsvTranslatedCell(val, next, decoded.eol);
        if (c === 0) {
          safeCell = sanitizeExtraTxtTranslatedLine(val, safeCell, decoded.eol);
        }
        if (safeCell !== val) {
          row[c] = safeCell;
          changed = true;
        }
      }
    }
  }

  if (!changed) return { modified: false };

  // Safety invariant: patching must NEVER introduce an unclosed `:script` block in any row.
  for (let r = startRow; r < rows.length; r++) {
    if (hasUnclosedColonScriptInRow(rows[r]) && !hasUnclosedColonScriptInRow(origRowsSnapshot[r])) {
      rows[r] = origRowsSnapshot[r].slice();
      protectedRowIndices.add(r);
    }
  }
  const trailingNewline = decoded.text.endsWith('\n') || decoded.text.endsWith('\r');
  const externSafeMode = delimiter === ',' && (isExternFile || maxCols >= 2);
  let outStr = serializeDelimitedTable(rows, delimiter, decoded.eol, trailingNewline, {
    externMessageSafe: externSafeMode,
    protectedRowIndices,
    protectedCells,
    backslashQuoteEscape: usesBackslashEscape,
  });

  // Final ironclad verification for comma-delimited CSVs (e.g. ExternMessage.csv):
  // If original CSV parsed cleanly under ExternMessage.js (`CsvImportor.parseFromCSV`) without `[` in column 0,
  // verify serialized output ALSO parses cleanly with identical column-0 IDs.
  if (delimiter === ',') {
    const origExternRows = parseExternMessageCsvRaw(decoded.text);
    if (!hasExternMessageInvalidIds(origExternRows)) {
      const nextExternRows = parseExternMessageCsvRaw(outStr);
      if (hasExternMessageInvalidIds(nextExternRows) || nextExternRows.length !== origExternRows.length) {
        // Restore any row whose serialized form breaks ExternMessage parsing
        const safeRows = rows.map((row, idx) => {
          if (protectedRowIndices.has(idx)) return origRowsSnapshot[idx] || row;
          const rowHasProtCell = row.some((_v, cIdx) => protectedCells.has(`${idx}:${cIdx}`));
          if (rowHasProtCell) return origRowsSnapshot[idx] || row;
          const singleOut = serializeDelimitedTable([row], delimiter, decoded.eol, false, {
            externMessageSafe: true,
          });
          const testParsed = parseExternMessageCsvRaw(singleOut);
          if (testParsed.length !== 1 || hasExternMessageInvalidIds(testParsed)) {
            return origRowsSnapshot[idx] || row;
          }
          return row;
        });
        outStr = serializeDelimitedTable(safeRows, delimiter, decoded.eol, trailingNewline, {
          externMessageSafe: true,
          protectedRowIndices,
          protectedCells,
          backslashQuoteEscape: usesBackslashEscape,
        });
      }
    }
  }

  return { modified: true, serialized: encodeExtraDocText(outStr, decoded.encoding, decoded.hasBom) };
}

function visitTxtDocument(
  buf: Buffer,
  visitor: (text: string, category: 'ui' | 'dialogue' | 'r18') => string | null,
): { modified: boolean; serialized?: Buffer } {
  const decoded = decodeExtraDocBuffer(buf);
  const lines = decoded.text.split(/\r?\n/);
  let changed = false;
  let inBlockComment = false;
  let inColonScriptBlock = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Preserve `:script` / `:eval` / `:js` ... `:end` blocks verbatim (RPGM scenario/event script plugins)
    if (inColonScriptBlock) {
      if (isColonEndLine(trimmed)) {
        inColonScriptBlock = false;
      }
      continue;
    }
    if (isColonScriptStartLine(trimmed)) {
      if (!HAS_INLINE_COLON_END_RE.test(trimmed)) {
        inColonScriptBlock = true;
      }
      continue;
    }

    if (inBlockComment) {
      if (trimmed.includes('*/')) {
        inBlockComment = false;
      }
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) {
        inBlockComment = true;
      }
      continue;
    }

    // Skip comments, labels, command directives (`:`, `@`, `*`, `#`, `;`), ExternMessage `[MessageID]` headers,
    // and `<tag>` headers. For `key: value` / `key=value` lines, translate ONLY when `key` is a safe display text key.
    if (
      trimmed.startsWith('//') ||
      trimmed.startsWith('#') ||
      trimmed.startsWith(';') ||
      trimmed.startsWith('@') ||
      trimmed.startsWith('*') ||
      trimmed.startsWith('[') ||
      trimmed.startsWith('<') ||
      trimmed.startsWith(':')
    ) {
      continue;
    }
    const kvMatch = /^([A-Za-z0-9_.-]+)(\s*[:=]\s*)(.+)$/.exec(trimmed);
    if (kvMatch) {
      const kvKey = kvMatch[1];
      const kvSep = kvMatch[2];
      const kvVal = kvMatch[3].trim();
      if (isSafeTextKeyName(kvKey) && isSafeExtraTextValue(kvVal)) {
        const nextKv = visitor(kvVal, classifyExtraText(kvVal));
        if (nextKv !== null && nextKv !== kvVal) {
          const safeKv = sanitizeExtraTxtTranslatedLine(kvVal, nextKv, decoded.eol);
          if (safeKv !== kvVal) {
            const lead = line.slice(0, line.indexOf(trimmed));
            const trail = line.slice(line.indexOf(trimmed) + trimmed.length);
            lines[i] = `${lead}${kvKey}${kvSep}${safeKv}${trail}`;
            changed = true;
          }
        }
      }
      continue;
    }
    if (!isSafeExtraTextValue(trimmed)) continue;
    const next = visitor(trimmed, classifyExtraText(trimmed));
    if (next !== null && next !== trimmed) {
      const safeNext = sanitizeExtraTxtTranslatedLine(trimmed, next, decoded.eol);
      if (safeNext !== trimmed) {
        const lead = line.slice(0, line.indexOf(trimmed));
        const trail = line.slice(line.indexOf(trimmed) + trimmed.length);
        lines[i] = lead + safeNext + trail;
        changed = true;
      }
    }
  }

  if (!changed) return { modified: false };
  const outStr = lines.join(decoded.eol);
  return { modified: true, serialized: encodeExtraDocText(outStr, decoded.encoding, decoded.hasBom) };
}

/**
 * Self-heals an already-patched `.txt` external message file (e.g. `ExternMessage.js`) by comparing
 * against its pristine backup in `<webRoot>/faptool_extra_backup/<relPath>`:
 * - Restores any original `[MessageID]` / `<tag>` header lines verbatim if they were ever mutated.
 * - Converts any rogue leading `[` / non-control-code `[...]` on translated dialogue lines into safe `【...】` / `［`.
 * Returns true if the file on disk was repaired.
 */
export function healMutatedExtraTxtIfNeeded(webRoot: string, absTxtPath: string): boolean {
  try {
    const normWeb = path.resolve(webRoot);
    const resolved = path.resolve(absTxtPath);
    if (!resolved.startsWith(normWeb + path.sep)) return false;
    const relPath = path.relative(normWeb, resolved).replace(/\\/g, '/');
    const bakPath = resolveExistingExtraBackupPath(normWeb, relPath);
    if (!bakPath) return false;

    const origDecoded = decodeExtraDocBuffer(fs.readFileSync(bakPath));
    const curDecoded = decodeExtraDocBuffer(fs.readFileSync(resolved));
    const origLines = origDecoded.text.split(/\r?\n/);
    const curLines = curDecoded.text.split(/\r?\n/);
    let healed = false;

    if (origLines.length === curLines.length) {
      let inOrigColonScript = false;
      for (let i = 0; i < curLines.length; i++) {
        const oTrim = origLines[i].trim();
        const cTrim = curLines[i].trim();
        if (inOrigColonScript) {
          if (isColonEndLine(oTrim)) {
            inOrigColonScript = false;
          }
          if (curLines[i] !== origLines[i]) {
            curLines[i] = origLines[i];
            healed = true;
          }
          continue;
        }
        if (isColonScriptStartLine(oTrim)) {
          if (!HAS_INLINE_COLON_END_RE.test(oTrim)) {
            inOrigColonScript = true;
          }
          if (curLines[i] !== origLines[i]) {
            curLines[i] = origLines[i];
            healed = true;
          }
          continue;
        }
        if (
          oTrim.startsWith('[') ||
          oTrim.startsWith('<') ||
          oTrim.startsWith(':') ||
          hasColonScriptDirective(origLines[i])
        ) {
          if (curLines[i] !== origLines[i]) {
            curLines[i] = origLines[i];
            healed = true;
          }
          continue;
        }
        if (curLines[i] !== origLines[i] && (cTrim.includes('[') || cTrim.startsWith(':'))) {
          const fixed = sanitizeExtraTxtTranslatedLine(origLines[i], curLines[i], curDecoded.eol);
          if (fixed !== curLines[i]) {
            curLines[i] = fixed;
            healed = true;
          }
        }
      }
    } else {
      const origScriptCount = origLines.filter((l) => isColonScriptStartLine(l.trim())).length;
      const origEndCount = origLines.filter((l) => isColonEndLine(l.trim())).length;
      const curScriptCount = curLines.filter((l) => isColonScriptStartLine(l.trim())).length;
      const curEndCount = curLines.filter((l) => isColonEndLine(l.trim())).length;
      if (
        (origScriptCount > 0 && curScriptCount < origScriptCount) ||
        (origEndCount > 0 && curEndCount < origEndCount)
      ) {
        // Unbalanced `:script` / `:end` count with shifted line count: restore pristine backup to prevent crash
        const outBuf = encodeExtraDocText(origDecoded.text, origDecoded.encoding, origDecoded.hasBom);
        const tmpPath = `${resolved}.heal.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmpPath, outBuf);
        fs.renameSync(tmpPath, resolved);
        return true;
      }

      const origHeaders = new Set(
        origLines
          .map((l) => l.trim())
          .filter((t) => t.startsWith('[') || t.startsWith('<') || t.startsWith(':')),
      );
      for (let i = 0; i < curLines.length; i++) {
        const cTrim = curLines[i].trim();
        if ((cTrim.startsWith('[') || cTrim.startsWith(':')) && !origHeaders.has(cTrim)) {
          const fixed = sanitizeExtraTxtTranslatedLine('', curLines[i], curDecoded.eol);
          if (fixed !== curLines[i]) {
            curLines[i] = fixed;
            healed = true;
          }
        }
      }
    }

    if (!healed) return false;
    const outBuf = encodeExtraDocText(curLines.join(curDecoded.eol), curDecoded.encoding, curDecoded.hasBom);
    const tmpPath = `${resolved}.heal.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, outBuf);
    fs.renameSync(tmpPath, resolved);
    return true;
  } catch {
    return false;
  }
}

/**
 * Self-heals an already-patched `.csv` / `.tsv` external message file (especially `ExternMessage.csv`)
 * against its pristine backup in `<webRoot>/faptool_extra_backup/<relPath>`:
 * - Restores column 0 (`MessageID`) verbatim if an older FapTool version ever mutated it.
 * - Sanitizes any translated cell whose ASCII quotes (`"` / `\"`), trailing backslash (`\`), or
 *   injected newlines cause `ExternMessage.js` (`CsvImportor.parseFromCSV`) quote desync or
 *   `ExternalMessage: Do not use '[',']' in MessageID.` crashes.
 * Returns true if the file on disk was repaired.
 */
export function healMutatedExtraCsvIfNeeded(webRoot: string, absCsvPath: string): boolean {
  try {
    const normWeb = path.resolve(webRoot);
    const resolved = path.resolve(absCsvPath);
    if (!resolved.startsWith(normWeb + path.sep)) return false;
    const relPath = path.relative(normWeb, resolved).replace(/\\/g, '/');
    const bakPath = resolveExistingExtraBackupPath(normWeb, relPath);
    if (!bakPath) return false;

    const origDecoded = decodeExtraDocBuffer(fs.readFileSync(bakPath));
    const curDecoded = decodeExtraDocBuffer(fs.readFileSync(resolved));
    const delimiter = detectDelimiter(resolved, origDecoded.text);
    const origUsesBs = detectBackslashQuoteEscapeInCsv(origDecoded.text, delimiter);
    const curUsesBs = detectBackslashQuoteEscapeInCsv(curDecoded.text, delimiter);
    const origRows = parseDelimitedTable(origDecoded.text, delimiter, { backslashQuoteEscape: origUsesBs });
    const curRows = parseDelimitedTable(curDecoded.text, delimiter, { backslashQuoteEscape: curUsesBs });
    if (origRows.length === 0) return false;

    const isExternFile = /extern/i.test(path.basename(resolved));
    let maxCols = 0;
    for (const r of origRows) {
      if (r.length > maxCols) maxCols = r.length;
    }
    const hasHeader = looksLikeCsvHeaderRow(origRows[0]);
    const headerRow = hasHeader ? origRows[0].map((c) => c.trim()) : [];
    const protectCol0 = isExternFile || (maxCols >= 2 && !(headerRow[0] && isSafeTextKeyName(headerRow[0])));

    let healed = false;
    let outRows = curRows;
    const protectedRowIndices = new Set<number>();
    const protectedCells = new Set<string>();

    const healMultiLineColonCell = (
      origCell: string,
      curCell: string,
      initialInScript = false,
    ): { nextCell: string; endsInScript: boolean } => {
      const oLines = origCell.split(/\r?\n/);
      let endsInScript = initialInScript;
      for (let li = 0; li < oLines.length; li++) {
        const oTrim = oLines[li].trim();
        if (!oTrim) continue;
        if (endsInScript) {
          if (isColonEndLine(oTrim)) endsInScript = false;
        } else if (isColonScriptStartLine(oTrim) && !HAS_INLINE_COLON_END_RE.test(oTrim)) {
          endsInScript = true;
        }
      }
      if (curCell === origCell) {
        return { nextCell: curCell, endsInScript };
      }
      const cLines = curCell.split(/\r?\n/);
      const cellEol = origCell.includes('\r\n') ? '\r\n' : '\n';
      if (oLines.length !== cLines.length) {
        // Line count drifted inside a cell containing `:script`/`:end`: restore pristine backup cell verbatim
        return { nextCell: origCell, endsInScript };
      }
      let inOrigSubScript = initialInScript;
      let cellChanged = false;
      for (let li = 0; li < oLines.length; li++) {
        const oTrim = oLines[li].trim();
        const isProtectedSub =
          inOrigSubScript ||
          isColonScriptStartLine(oTrim) ||
          isColonDirectiveLine(oTrim) ||
          oTrim.startsWith(':') ||
          hasColonScriptDirective(oLines[li]);
        if (inOrigSubScript) {
          if (isColonEndLine(oTrim)) inOrigSubScript = false;
        } else if (isColonScriptStartLine(oTrim) && !HAS_INLINE_COLON_END_RE.test(oTrim)) {
          inOrigSubScript = true;
        }
        if (isProtectedSub) {
          if (cLines[li] !== oLines[li]) {
            cLines[li] = oLines[li];
            cellChanged = true;
          }
        } else if (cLines[li] !== oLines[li] && !oTrim.startsWith(':')) {
          const fixedSub = sanitizeColonDirectiveLines(cLines[li]);
          if (fixedSub !== cLines[li]) {
            cLines[li] = fixedSub;
            cellChanged = true;
          }
        }
      }
      return { nextCell: cellChanged ? cLines.join(cellEol) : curCell, endsInScript };
    };

    if (origRows.length === curRows.length) {
      let inOrigColonScript = false;
      for (let r = 0; r < curRows.length; r++) {
        const oRow = origRows[r];
        const cRow = curRows[r];
        if (!oRow || !cRow) continue;
        if (hasHeader && r === 0) {
          if (cRow.length !== oRow.length || oRow.some((v, idx) => cRow[idx] !== v)) {
            curRows[r] = oRow.slice();
            healed = true;
          }
          continue;
        }
        const oFirstTrim = (oRow[0] || '').trim();
        const oProbeTrim = oFirstTrim || (oRow[1] || '').trim();
        const rowIsColonScript =
          inOrigColonScript ||
          isColonScriptStartLine(oFirstTrim) ||
          (!oFirstTrim && isColonScriptStartLine(oProbeTrim)) ||
          oFirstTrim.startsWith(':');
        if (inOrigColonScript) {
          if (isColonEndLine(oFirstTrim) || (!oFirstTrim && isColonEndLine(oProbeTrim))) {
            inOrigColonScript = false;
          }
        } else if (
          (isColonScriptStartLine(oFirstTrim) && !HAS_INLINE_COLON_END_RE.test(oFirstTrim)) ||
          (!oFirstTrim && isColonScriptStartLine(oProbeTrim) && !HAS_INLINE_COLON_END_RE.test(oProbeTrim))
        ) {
          inOrigColonScript = true;
        }
        if (rowIsColonScript) {
          protectedRowIndices.add(r);
          if (cRow.length !== oRow.length || oRow.some((v, idx) => cRow[idx] !== v)) {
            curRows[r] = oRow.slice();
            healed = true;
          }
          continue;
        }
        // Column count drift in a row (e.g. broken quote/comma dropped or shifted `:end` column):
        // restore the pristine backup row verbatim so column alignment and `:script`/`:end` stay intact.
        if (cRow.length !== oRow.length) {
          curRows[r] = oRow.slice();
          if (oRow.some((cell) => hasColonScriptDirective(cell) || hasAnyColonDirectiveLine(cell))) {
            protectedRowIndices.add(r);
          }
          healed = true;
          continue;
        }
        if (protectCol0 && oRow.length > 0 && cRow.length > 0 && cRow[0] !== oRow[0]) {
          cRow[0] = oRow[0];
          healed = true;
        }
        let inOrigColScript = false;
        for (let c = 0; c < oRow.length; c++) {
          const colHeader = headerRow[c] || '';
          const oCell = oRow[c];
          const oCellTrim = oCell.trim();
          const oIsMultiLine = oCell.includes('\n') || oCell.includes('\r');

          if (oIsMultiLine && (inOrigColScript || hasColonScriptDirective(oCell) || hasAnyColonDirectiveLine(oCell))) {
            protectedCells.add(`${r}:${c}`);
            const subHeal = healMultiLineColonCell(oCell, cRow[c], inOrigColScript);
            inOrigColScript = subHeal.endsInScript;
            if (subHeal.nextCell !== cRow[c]) {
              cRow[c] = subHeal.nextCell;
              healed = true;
            }
            continue;
          }

          const isColScriptProtected =
            inOrigColScript ||
            isColonScriptStartLine(oCellTrim);
          if (inOrigColScript) {
            if (isColonEndLine(oCellTrim)) inOrigColScript = false;
          } else if (
            isColonScriptStartLine(oCellTrim) &&
            !HAS_INLINE_COLON_END_RE.test(oCellTrim)
          ) {
            inOrigColScript = true;
          }

          if (
            (colHeader && isDangerousKeyName(colHeader)) ||
            isColScriptProtected ||
            (!oIsMultiLine && (isColonDirectiveLine(oCellTrim) || hasColonScriptDirective(oCell)))
          ) {
            protectedCells.add(`${r}:${c}`);
            if (cRow[c] !== oCell) {
              cRow[c] = oCell;
              healed = true;
            }
            continue;
          }

          if (cRow[c] !== oCell) {
            const fixed = sanitizeExtraCsvTranslatedCell(oCell, cRow[c], curDecoded.eol);
            if (fixed !== cRow[c]) {
              cRow[c] = fixed;
              healed = true;
            }
          }
        }
      }
    } else if (delimiter === ',') {
      // Row count mismatch (e.g. broken quote/newline desync from an older patch):
      // Re-align translated rows by col 0 ID onto pristine backup rows, keeping valid translations
      // while strictly preserving all `:script` / `:end` rows & cells verbatim.
      const curById = new Map<string, string[]>();
      for (const cr of curRows) {
        const id = (cr[0] || '').trim();
        if (id && !id.includes('[') && !curById.has(id)) {
          curById.set(id, cr);
        }
      }
      let inOrigColonScript = false;
      outRows = origRows.map((oRow, idx) => {
        if (hasHeader && idx === 0) return oRow.slice();
        const oFirstTrim = (oRow[0] || '').trim();
        const oProbeTrim = oFirstTrim || (oRow[1] || '').trim();
        const rowIsColonScript =
          inOrigColonScript ||
          isColonScriptStartLine(oFirstTrim) ||
          (!oFirstTrim && isColonScriptStartLine(oProbeTrim)) ||
          oFirstTrim.startsWith(':');
        if (inOrigColonScript) {
          if (isColonEndLine(oFirstTrim) || (!oFirstTrim && isColonEndLine(oProbeTrim))) inOrigColonScript = false;
        } else if (
          (isColonScriptStartLine(oFirstTrim) && !HAS_INLINE_COLON_END_RE.test(oFirstTrim)) ||
          (!oFirstTrim && isColonScriptStartLine(oProbeTrim) && !HAS_INLINE_COLON_END_RE.test(oProbeTrim))
        ) {
          inOrigColonScript = true;
        }
        if (rowIsColonScript) {
          protectedRowIndices.add(idx);
          return oRow.slice();
        }
        const id = oFirstTrim;
        const matched = id ? curById.get(id) : undefined;
        if (!matched || matched.length !== oRow.length) {
          oRow.forEach((cell, cIdx) => {
            if (hasColonScriptDirective(cell) || hasAnyColonDirectiveLine(cell)) {
              protectedCells.add(`${idx}:${cIdx}`);
            }
          });
          return oRow.slice();
        }
        const merged = oRow.slice();
        let inOrigColScript = false;
        for (let c = protectCol0 ? 1 : 0; c < oRow.length; c++) {
          const colHeader = headerRow[c] || '';
          const oCell = oRow[c];
          const oCellTrim = oCell.trim();
          const oIsMultiLine = oCell.includes('\n') || oCell.includes('\r');

          if (oIsMultiLine && (inOrigColScript || hasColonScriptDirective(oCell) || hasAnyColonDirectiveLine(oCell))) {
            protectedCells.add(`${idx}:${c}`);
            const subHeal = healMultiLineColonCell(oCell, matched[c] ?? oCell, inOrigColScript);
            inOrigColScript = subHeal.endsInScript;
            merged[c] = subHeal.nextCell;
            continue;
          }

          const isColProt = inOrigColScript || isColonScriptStartLine(oCellTrim);
          if (inOrigColScript) {
            if (isColonEndLine(oCellTrim)) inOrigColScript = false;
          } else if (
            isColonScriptStartLine(oCellTrim) &&
            !HAS_INLINE_COLON_END_RE.test(oCellTrim)
          ) {
            inOrigColScript = true;
          }
          if (
            (colHeader && isDangerousKeyName(colHeader)) ||
            isColProt ||
            (!oIsMultiLine && (isColonDirectiveLine(oCellTrim) || hasColonScriptDirective(oCell)))
          ) {
            protectedCells.add(`${idx}:${c}`);
            continue;
          }
          if (matched[c] && matched[c] !== oCell) {
            merged[c] = sanitizeExtraCsvTranslatedCell(oCell, matched[c], curDecoded.eol);
          }
        }
        return merged;
      });
      healed = true;
    }

    // Final `:script`/`:end` row-level invariant check: if any live row has an unclosed `:script`
    // while the pristine backup row does NOT, restore that row verbatim from backup!
    for (let r = 0; r < outRows.length && r < origRows.length; r++) {
      if (hasUnclosedColonScriptInRow(outRows[r]) && !hasUnclosedColonScriptInRow(origRows[r])) {
        outRows[r] = origRows[r].slice();
        protectedRowIndices.add(r);
        healed = true;
      }
    }

    // Also check if live raw text breaks ExternMessage.js's `CsvImportor.parseFromCSV` even when RFC-4180 parsed fine!
    if (delimiter === ',') {
      const origExternRows = parseExternMessageCsvRaw(origDecoded.text);
      const curExternRows = parseExternMessageCsvRaw(curDecoded.text);
      if (
        !hasExternMessageInvalidIds(origExternRows) &&
        (hasExternMessageInvalidIds(curExternRows) || curExternRows.length !== origExternRows.length)
      ) {
        healed = true;
      }
    }

    if (!healed) return false;
    const trailingNewline = curDecoded.text.endsWith('\n') || curDecoded.text.endsWith('\r');
    const outStr = serializeDelimitedTable(outRows, delimiter, curDecoded.eol, trailingNewline, {
      externMessageSafe: delimiter === ',' && (isExternFile || maxCols >= 2),
      protectedRowIndices,
      protectedCells,
      backslashQuoteEscape: origUsesBs,
    });
    const outBuf = encodeExtraDocText(outStr, curDecoded.encoding, curDecoded.hasBom);
    const tmpPath = `${resolved}.heal.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, outBuf);
    fs.renameSync(tmpPath, resolved);
    return true;
  } catch {
    return false;
  }
}

/**
 * Self-heals an already-patched custom `.json` file by restoring any dangerous identifier fields
 * (such as camelCase `MessageID` / `messageId`) verbatim from its pristine backup.
 */
export function healMutatedExtraJsonIfNeeded(webRoot: string, absJsonPath: string): boolean {
  try {
    const normWeb = path.resolve(webRoot);
    const resolved = path.resolve(absJsonPath);
    if (!resolved.startsWith(normWeb + path.sep)) return false;
    const relPath = path.relative(normWeb, resolved).replace(/\\/g, '/');
    const bakPath = resolveExistingExtraBackupPath(normWeb, relPath);
    if (!bakPath) return false;

    const orig = JSON.parse(decodeExtraDocBuffer(fs.readFileSync(bakPath)).text);
    const cur = JSON.parse(decodeExtraDocBuffer(fs.readFileSync(resolved)).text);
    let healed = false;

    const syncDangerous = (oNode: unknown, cNode: unknown, depth = 0) => {
      if (depth > 14 || !oNode || !cNode || typeof oNode !== 'object' || typeof cNode !== 'object') return;
      if (Array.isArray(oNode) && Array.isArray(cNode)) {
        const len = Math.min(oNode.length, cNode.length);
        let inOrigColonScript = false;
        for (let i = 0; i < len; i++) {
          const oEl = oNode[i];
          const cEl = cNode[i];
          if (typeof oEl === 'string') {
            const oTrim = oEl.trim();
            const isProtected =
              inOrigColonScript ||
              isColonScriptStartLine(oTrim) ||
              isColonDirectiveLine(oTrim) ||
              hasColonScriptDirective(oEl);
            if (inOrigColonScript) {
              if (isColonEndLine(oTrim)) inOrigColonScript = false;
            } else if (isColonScriptStartLine(oTrim) && !HAS_INLINE_COLON_END_RE.test(oTrim)) {
              inOrigColonScript = true;
            }
            if (isProtected) {
              if (cEl !== oEl) {
                cNode[i] = oEl;
                healed = true;
              }
            } else if (typeof cEl === 'string' && cEl !== oEl && !oTrim.startsWith(':')) {
              const fixed = sanitizeColonDirectiveLines(cEl);
              if (fixed !== cEl) {
                cNode[i] = fixed;
                healed = true;
              }
            }
          } else {
            inOrigColonScript = false;
            syncDangerous(oEl, cEl, depth + 1);
          }
        }
        return;
      }
      if (!Array.isArray(oNode) && !Array.isArray(cNode)) {
        const oRec = oNode as Record<string, unknown>;
        const cRec = cNode as Record<string, unknown>;
        for (const k of Object.keys(oRec)) {
          const oVal = oRec[k];
          if (
            isDangerousKeyName(k) ||
            (typeof oVal === 'string' && (isColonDirectiveLine(oVal) || hasColonScriptDirective(oVal)))
          ) {
            if (typeof oVal === 'string' && cRec[k] !== oVal) {
              cRec[k] = oVal;
              healed = true;
            }
          } else if (k in cRec) {
            if (typeof oVal === 'string' && typeof cRec[k] === 'string' && cRec[k] !== oVal && !oVal.trimStart().startsWith(':')) {
              const fixed = sanitizeColonDirectiveLines(cRec[k] as string);
              if (fixed !== cRec[k]) {
                cRec[k] = fixed;
                healed = true;
              }
            } else {
              syncDangerous(oVal, cRec[k], depth + 1);
            }
          }
        }
      }
    };

    syncDangerous(orig, cur, 0);
    if (!healed) return false;
    const tmpPath = `${resolved}.heal.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(cur, null, 2), 'utf8');
    fs.renameSync(tmpPath, resolved);
    return true;
  } catch {
    return false;
  }
}

/**
 * Lists relative paths (under `webRoot`, e.g. `data/ExternMessage.csv`) of patched extra `.csv`/`.tsv`/`.txt`
 * files that FapTool has written as UTF-8 (backed up in `faptool_extra_backup/`).
 * Used at runtime so plugins like `ExternMessage.js` (which defaults to `CsvFileEncode = 'shift_jis'`)
 * decode FapTool's UTF-8 translated CSVs cleanly as UTF-8 instead of Shift-JIS mojibake.
 */
export function listPatchedUtf8ExtraDocs(webRoot: string): string[] {
  try {
    const normWeb = path.resolve(webRoot);
    const bakRoot = path.join(normWeb, EXTRA_DOCS_BACKUP_DIR_NAME);
    if (!fs.existsSync(bakRoot) || !fs.statSync(bakRoot).isDirectory()) return [];
    const results: string[] = [];
    const walk = (dir: string) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(full);
        } else if (ent.isFile() && /\.(?:csv|tsv|txt)$/i.test(ent.name)) {
          const rel = path.relative(bakRoot, full).replace(/\\/g, '/');
          const live = path.resolve(normWeb, rel);
          if (live.startsWith(normWeb + path.sep) && fs.existsSync(live)) {
            const buf = fs.readFileSync(live);
            const dec = decodeExtraDocBuffer(buf);
            if (dec.encoding === 'utf8') {
              results.push(rel);
            }
          }
        }
      }
    };
    walk(bakRoot);
    results.sort();
    return results;
  } catch {
    return [];
  }
}

/**
 * Generates a self-contained, non-destructive runtime guard for `ExternMessage.js`
 * (`into-vision/ExternMessage`) embedded in both `FapTool_MenuTranslate.js` (standalone + web)
 * and `__r18_save_sync.js` (web play):
 *  1. Auto-switches `$externMessage.CsvFileEncode` (and matching XHR `overrideMimeType`) from
 *     `shift_jis` to `utf-8` when FapTool patched that CSV to UTF-8.
 *  2. Hardens `CsvImportor.parseFromCSV` so UTF-8 BOM, RFC-4180 `""` quotes, `\"` escapes,
 *     trailing `\` before closing `"`, and unclosed quotes never hang or desync rows.
 *  3. Wraps `$externMessage.setup` so an `ExternalMessage: Do not use '[',']' in MessageID.`
 *     or `Do not use numeric-only MessageID.` FailSafe error self-recovers cleanly by rebuilding
 *     `this._map` with all valid MessageID rows instead of crashing the game.
 */
export function renderExternMessageRuntimeGuardSnippet(utf8ExtraPaths: string[] = []): string {
  const safePathsJson = JSON.stringify(
    Array.from(new Set(utf8ExtraPaths.map((p) => String(p || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()).filter(Boolean))),
  ).replace(/<\//g, '<\\/');
  return `
    (function() {
      var GUARD_VER = 3019;
      if (typeof window.__ftExternMessageGuardVer === "number" && window.__ftExternMessageGuardVer >= GUARD_VER) {
        if (typeof window.__ftInstallExternMessageGuards === "function") window.__ftInstallExternMessageGuards();
        return;
      }
      window.__ftExternMessageGuardVer = GUARD_VER;
      var PATCHED_UTF8_FILES = ${safePathsJson};

      function isPatchedUtf8Path(rawUrl) {
        if (!rawUrl) return false;
        var norm = String(rawUrl).split("?")[0].split("#")[0].replace(/\\\\/g, "/").replace(/^\\.?\\/+/, "").toLowerCase();
        if (!norm) return false;
        for (var i = 0; i < PATCHED_UTF8_FILES.length; i++) {
          var p = PATCHED_UTF8_FILES[i];
          if (norm === p || norm.endsWith("/" + p) || p.endsWith("/" + norm)) return true;
        }
        return false;
      }

      function parseExternCsvPass(text, strictBsEscape) {
        var rows = [];
        var row = [];
        var cell = "";
        var inQuotes = false;
        var len = text.length;
        for (var i = 0; i < len; i++) {
          var ch = text[i];
          if (inQuotes) {
            if (ch === "\\\\" && text[i + 1] === "\\"") {
              var bsCount = 1;
              for (var b = i - 1; b >= 0 && text[b] === "\\\\"; b--) bsCount++;
              if (bsCount % 2 === 1) {
                if (strictBsEscape) {
                  cell += "\\"";
                  i++;
                  continue;
                }
                var afterBs = text[i + 2];
                var isMultiLineBsQuote = false;
                if (afterBs === "\\n") {
                  var nextNl = text.indexOf("\\n", i + 3);
                  var nextLineEnd = nextNl === -1 ? len : nextNl;
                  var nextLine = text.slice(i + 3, nextLineEnd);
                  if (nextLine.indexOf("\\"") !== -1 && (nextLine.indexOf(",") === -1 || nextLine.indexOf("\\"") < nextLine.indexOf(","))) {
                    isMultiLineBsQuote = true;
                  }
                }
                if ((afterBs !== undefined && afterBs !== "," && afterBs !== "\\n" && afterBs !== "\\"") || isMultiLineBsQuote) {
                  cell += "\\"";
                  i++;
                  continue;
                }
              }
            }
            if (ch === "\\"") {
              if (text[i + 1] === "\\"") {
                cell += "\\"";
                i++;
                continue;
              }
              inQuotes = false;
              continue;
            }
            cell += ch;
          } else {
            if (ch === "\\"" && cell.length === 0) {
              inQuotes = true;
            } else if (ch === ",") {
              row.push(cell);
              cell = "";
            } else if (ch === "\\n") {
              row.push(cell);
              rows.push(row);
              row = [];
              cell = "";
            } else {
              cell += ch;
            }
          }
        }
        if (cell.length > 0 || row.length > 0) {
          row.push(cell);
          rows.push(row);
        }
        return { rows: rows, unclosed: inQuotes };
      }

      function hasBrokenExternRows(rows) {
        for (var i = 0; i < rows.length; i++) {
          var id = rows[i] && rows[i][0] != null ? String(rows[i][0]) : "";
          if (!id) continue;
          if (id.indexOf("[") !== -1 || id.indexOf("]") !== -1 || id.indexOf("\\n") !== -1) return true;
        }
        return false;
      }

      function hasInternalBackslashQuote(text) {
        var inQ = false;
        for (var i = 0; i < text.length; i++) {
          var ch = text[i];
          if (inQ) {
            if (ch === "\\\\" && text[i + 1] === "\\"") {
              var after = text[i + 2];
              if (after !== undefined && after !== "," && after !== "\\n" && after !== "\\"") {
                return true;
              }
              i++;
              continue;
            }
            if (ch === "\\"") {
              if (text[i + 1] === "\\"") { i++; continue; }
              inQ = false;
            }
          } else if (ch === "\\"" && (i === 0 || text[i - 1] === "," || text[i - 1] === "\\n")) {
            inQ = true;
          }
        }
        return false;
      }

      function parseSafeExternCsv(rawText) {
        if (typeof rawText !== "string") return [];
        var text = rawText.charCodeAt(0) === 0xFEFF ? rawText.slice(1) : rawText;
        text = text.replace(/\\r\\n/g, "\\n").replace(/\\r/g, "\\n");
        var preferStrict = hasInternalBackslashQuote(text);
        var primaryRes = parseExternCsvPass(text, preferStrict);
        if (!primaryRes.unclosed && !hasBrokenExternRows(primaryRes.rows)) {
          return primaryRes.rows;
        }
        var altRes = parseExternCsvPass(text, !preferStrict);
        if (!altRes.unclosed && !hasBrokenExternRows(altRes.rows)) {
          return altRes.rows;
        }
        return primaryRes.unclosed ? altRes.rows : primaryRes.rows;
      }

      var EM_SCRIPT_START_RE = /^:script(?:[\\s\\[;=(/]|$)/i;
      var EM_END_RE = /^:end(?:[\\s\\[;=(/]|$)/i;
      var EM_BROKEN_END_RE = /^[:：]\\s*(?:end|結束|结束|終了)(?:\\s|$)/i;
      var EM_INLINE_END_RE = /(?:^|\\s):end(?:[\\s\\[;=(/]|$)/i;
      var EM_NEXT_DIRECTIVE_RE = /^:(?:script|eval|js|face|name|speaker|window|page|p|pos|position|bg|background|bgm|bgs|me|se|voice|pic|picture|erase|wait|fade|shake|flash|choice|when|select|label|jump|goto|common|ce|if|else|endif|switch|var|item|gold|actor|party|battle|shop|movie|video|text|msg|message)(?:[\\s\\[;=(/]|$)/i;
      var lastSanitizedMapRef = null;
      var lastSanitizedKeyCount = -1;

      function stampSanitizedArray(arr) {
        try {
          Object.defineProperty(arr, "__ftSanitizedVer", {
            value: GUARD_VER,
            writable: true,
            configurable: true,
            enumerable: false
          });
          Object.defineProperty(arr, "__ftSanitizedLen", {
            value: arr.length,
            writable: true,
            configurable: true,
            enumerable: false
          });
        } catch (_) {}
      }

      function sanitizeExternMessageLines(lines, state) {
        var out = [];
        var changed = false;
        for (var j = 0; j < lines.length; j++) {
          var line = lines[j];
          var st = line.trim();
          if (!state.inScript && EM_SCRIPT_START_RE.test(st)) {
            if (line !== st) changed = true;
            out.push(st);
            if (!EM_INLINE_END_RE.test(st)) {
              state.inScript = true;
            }
          } else if (state.inScript && EM_END_RE.test(st)) {
            if (line !== ":end") changed = true;
            out.push(":end");
            state.inScript = false;
          } else if (state.inScript && EM_BROKEN_END_RE.test(st)) {
            changed = true;
            out.push(":end");
            state.inScript = false;
          } else if (state.inScript && EM_NEXT_DIRECTIVE_RE.test(st)) {
            // An unclosed :script ran directly into another colon directive (e.g. :face, :page, :script):
            // close the open script right before the next directive so ExternMessage.convertScript never alerts or evals dialogue!
            changed = true;
            out.push(":end");
            state.inScript = false;
            if (EM_SCRIPT_START_RE.test(st)) {
              out.push(st);
              if (!EM_INLINE_END_RE.test(st)) {
                state.inScript = true;
              }
            } else {
              out.push(line);
            }
          } else {
            out.push(line);
          }
        }
        return { lines: out, changed: changed };
      }

      function sanitizeExternMessageEntry(val) {
        if (typeof val === "string") {
          if (val.indexOf(":script") === -1 && val.indexOf(":SCRIPT") === -1 && val.indexOf("\\r") === -1) {
            return val;
          }
          var s0 = val.replace(/\\r\\n/g, "\\n").replace(/\\r/g, "\\n");
          var st0 = { inScript: false };
          var r0 = sanitizeExternMessageLines(s0.split("\\n"), st0);
          var changed0 = s0 !== val || r0.changed;
          if (st0.inScript) {
            r0.lines.push(":end");
            changed0 = true;
          }
          return changed0 ? r0.lines.join("\\n") : val;
        }
        if (!Array.isArray(val)) return val;
        if (val.__ftSanitizedVer === GUARD_VER && val.__ftSanitizedLen === val.length) {
          return val;
        }
        var state = { inScript: false };
        for (var i = 0; i < val.length; i++) {
          if (typeof val[i] !== "string") continue;
          var raw = val[i];
          if (!state.inScript && raw.indexOf(":script") === -1 && raw.indexOf(":SCRIPT") === -1 && raw.indexOf("\\r") === -1) {
            continue;
          }
          var s = raw.replace(/\\r\\n/g, "\\n").replace(/\\r/g, "\\n");
          var res = sanitizeExternMessageLines(s.split("\\n"), state);
          var closedLocally = false;
          if (state.inScript && s.indexOf("\\n") !== -1) {
            var hasLaterEnd = false;
            for (var k = i + 1; k < val.length; k++) {
              if (typeof val[k] === "string" && /(?:^|[\\r\\n])[ \\t]*[:：]\\s*(?:end|結束|结束|終了)(?:[\\s\\[;=(/]|$)/i.test(val[k])) {
                hasLaterEnd = true;
                break;
              }
            }
            if (!hasLaterEnd) {
              res.lines.push(":end");
              state.inScript = false;
              closedLocally = true;
            }
          }
          if (s !== raw || res.changed || closedLocally) {
            val[i] = res.lines.join("\\n");
          }
        }
        if (state.inScript) {
          val.push(":end");
        }
        stampSanitizedArray(val);
        return val;
      }

      function sanitizeExternMessageMap(mapObj) {
        if (!mapObj || typeof mapObj !== "object") return;
        var keys = Object.keys(mapObj);
        for (var k = 0; k < keys.length; k++) {
          var key = keys[k];
          var cur = mapObj[key];
          var next = sanitizeExternMessageEntry(cur);
          if (next !== cur) {
            mapObj[key] = next;
          }
        }
        lastSanitizedMapRef = mapObj;
        lastSanitizedKeyCount = keys.length;
      }

      function ensureExternMessageMapSanitized(emObj) {
        try {
          var em = emObj || (typeof $externMessage !== "undefined" ? $externMessage : window.$externMessage);
          if (!em || !em._map || typeof em._map !== "object") return;
          var keys = Object.keys(em._map);
          if (em._map === lastSanitizedMapRef && keys.length === lastSanitizedKeyCount) return;
          sanitizeExternMessageMap(em._map);
        } catch (_) {}
      }

      // Upgrade shift_jis XHR overrideMimeType -> utf-8 for FapTool-patched UTF-8 CSV/TSV/TXT files
      if (typeof XMLHttpRequest !== "undefined" && XMLHttpRequest.prototype && !XMLHttpRequest.prototype.__faptoolUtf8MimeGuarded) {
        XMLHttpRequest.prototype.__faptoolUtf8MimeGuarded = true;
        var _ftOrigOpen = XMLHttpRequest.prototype.open;
        var _ftOrigOverride = XMLHttpRequest.prototype.overrideMimeType;
        XMLHttpRequest.prototype.open = function(method, url) {
          try { this.__ftReqUrl = String(url || ""); } catch (_) {}
          return _ftOrigOpen.apply(this, arguments);
        };
        if (typeof _ftOrigOverride === "function") {
          XMLHttpRequest.prototype.overrideMimeType = function(mime) {
            try {
              var m = String(mime || "");
              if (/charset\\s*=\\s*(?:shift[_-]?jis|sjis|cp932|windows-31j)/i.test(m) && isPatchedUtf8Path(this.__ftReqUrl)) {
                mime = m.replace(/charset\\s*=\\s*(?:shift[_-]?jis|sjis|cp932|windows-31j)/i, "charset=utf-8");
              }
            } catch (_) {}
            return _ftOrigOverride.call(this, mime);
          };
        }
      }

      // Hook Game_Interpreter.prototype.executeCommand (NEVER command101!) because ExternMessage.js:346
      // strictly asserts Game_Interpreter.prototype.command101 === _myCommand101 inside DataManager.createGameObjects.
      function installExecuteCommandExternGuard() {
        try {
          var GI = (typeof Game_Interpreter !== "undefined" ? Game_Interpreter : window.Game_Interpreter);
          if (GI && GI.prototype && typeof GI.prototype.executeCommand === "function" && !GI.prototype.executeCommand.__faptoolEmGuarded) {
            var _origExecCmd = GI.prototype.executeCommand;
            var guardedExecCmd = function() {
              try {
                var cmd = typeof this.currentCommand === "function" ? this.currentCommand() : null;
                if (cmd && cmd.code === 101) {
                  ensureExternMessageMapSanitized();
                }
              } catch (_) {}
              return _origExecCmd.apply(this, arguments);
            };
            guardedExecCmd.__faptoolEmGuarded = true;
            GI.prototype.executeCommand = guardedExecCmd;
          }
        } catch (_) {}
      }

      function installExternMessageGuards() {
        try {
          installExecuteCommandExternGuard();

          var ci = (typeof CsvImportor !== "undefined" ? CsvImportor : window.CsvImportor);
          if (ci && typeof ci.parseFromCSV === "function" && !ci.parseFromCSV.__faptoolGuarded) {
            var safeParse = function(text) {
              return parseSafeExternCsv(text);
            };
            safeParse.__faptoolGuarded = true;
            ci.parseFromCSV = safeParse;
          }

          var em = (typeof $externMessage !== "undefined" ? $externMessage : window.$externMessage);
          if (!em) return false;

          if (typeof em.CsvFileEncode === "string" && /^(?:shift[_-]?jis|sjis|cp932|windows-31j)$/i.test(em.CsvFileEncode.trim())) {
            var csvRel = String(em.CsvFilePath || "ExternMessage.csv");
            if (isPatchedUtf8Path("data/" + csvRel) || isPatchedUtf8Path(csvRel)) {
              em.CsvFileEncode = "utf-8";
            }
          }

          if (em._map) {
            ensureExternMessageMapSanitized(em);
          }

          // Wrap getValue / get so late entries loaded by UskCsvLoader.js are always sanitized before ExternMessage reads them
          var getMethods = ["getValue", "get", "getMessage"];
          for (var gm = 0; gm < getMethods.length; gm++) {
            (function(methodName) {
              if (typeof em[methodName] === "function" && !em[methodName].__faptoolGuarded) {
                var _origGet = em[methodName];
                var guardedGet = function(id) {
                  ensureExternMessageMapSanitized(this);
                  if (this._map && id != null && Object.prototype.hasOwnProperty.call(this._map, id)) {
                    var curVal = this._map[id];
                    var nextVal = sanitizeExternMessageEntry(curVal);
                    if (nextVal !== curVal) this._map[id] = nextVal;
                  }
                  return _origGet.apply(this, arguments);
                };
                guardedGet.__faptoolGuarded = true;
                em[methodName] = guardedGet;
              }
            })(getMethods[gm]);
          }

          // Wrap add / set / append in case custom CSV loaders (e.g. UskCsvLoader) push rows via methods
          var mutMethods = ["add", "set", "append", "addMessage", "loadCsv"];
          for (var mm = 0; mm < mutMethods.length; mm++) {
            (function(methodName) {
              if (typeof em[methodName] === "function" && !em[methodName].__faptoolGuarded) {
                var _origMut = em[methodName];
                var guardedMut = function() {
                  var res = _origMut.apply(this, arguments);
                  lastSanitizedKeyCount = -1;
                  ensureExternMessageMapSanitized(this);
                  return res;
                };
                guardedMut.__faptoolGuarded = true;
                em[methodName] = guardedMut;
              }
            })(mutMethods[mm]);
          }

          if (typeof em.setup === "function" && !em.setup.__faptoolGuarded) {
            var _origSetup = em.setup;
            var guardedSetup = function() {
              try {
                if (typeof $externMessageCSV === "string" && $externMessageCSV.charCodeAt(0) === 0xFEFF) {
                  $externMessageCSV = $externMessageCSV.slice(1);
                } else if (typeof window.$externMessageCSV === "string" && window.$externMessageCSV.charCodeAt(0) === 0xFEFF) {
                  window.$externMessageCSV = window.$externMessageCSV.slice(1);
                }
              } catch (_) {}
              try {
                var res = _origSetup.apply(this, arguments);
                lastSanitizedKeyCount = -1;
                sanitizeExternMessageMap(this._map);
                return res;
              } catch (err) {
                var msg = err && err.message ? String(err.message) : String(err || "");
                if (/ExternalMessage:/i.test(msg) || /MessageID/i.test(msg)) {
                  var rawCsv = "";
                  try {
                    rawCsv = typeof $externMessageCSV === "string"
                      ? $externMessageCSV
                      : (typeof window.$externMessageCSV === "string" ? window.$externMessageCSV : "");
                  } catch (_) {
                    rawCsv = typeof window.$externMessageCSV === "string" ? window.$externMessageCSV : "";
                  }
                  var parsed = parseSafeExternCsv(rawCsv);
                  var recovered = [];
                  var skipped = 0;
                  for (var i = 0; i < parsed.length; i++) {
                    var line = parsed[i];
                    if (!line || line.length === 0) continue;
                    var id = String(line[0] == null ? "" : line[0]).replace(/^\\uFEFF/, "");
                    if (!id) continue;
                    if (id.indexOf("[") !== -1 || id.indexOf("]") !== -1 || !isNaN(Number(id))) {
                      skipped++;
                      continue;
                    }
                    recovered[id] = line.slice(1);
                  }
                  lastSanitizedKeyCount = -1;
                  sanitizeExternMessageMap(recovered);
                  this._map = recovered;
                  try {
                    if (typeof console !== "undefined" && console.warn) {
                      console.warn("[FapTool] Recovered ExternMessage setup after FailSafe error (skipped " + skipped + " invalid row(s)):", msg);
                    }
                  } catch (_) {}
                  return;
                }
                throw err;
              }
            };
            guardedSetup.__faptoolGuarded = true;
            em.setup = guardedSetup;
          }
          return true;
        } catch (_) {
          return false;
        }
      }

      window.__ftInstallExternMessageGuards = installExternMessageGuards;
      installExternMessageGuards();
    })();
  `;
}

/**
 * Extracts translatable entries from all extra `.csv` / `.tsv` / `.txt` / custom `.json` files
 * inside an RPG Maker MV/MZ game directory.
 */
export function extractRpgmExtraDocEntries(webRoot: string, dataDir: string): ExtraDocEntry[] {
  const docs = discoverRpgmExtraDocs(webRoot, dataDir);
  if (docs.length === 0) return [];

  const seen = new Map<string, number>();
  const out: ExtraDocEntry[] = [];
  const collect = (text: string, category: 'ui' | 'dialogue' | 'r18'): null => {
    const idx = seen.get(text);
    if (idx === undefined) {
      seen.set(text, out.length);
      out.push({ text, category });
    } else if (category === 'r18' && out[idx].category !== 'r18') {
      out[idx].category = 'r18';
    }
    return null;
  };

  for (const doc of docs) {
    try {
      const buf = readExtraDocSourceBuffer(webRoot, doc);
      if (doc.kind === 'csv') {
        visitCsvDocument(doc.absPath, buf, collect);
      } else if (doc.kind === 'txt') {
        visitTxtDocument(buf, collect);
      } else if (doc.kind === 'json') {
        const decoded = decodeExtraDocBuffer(buf);
        const parsed = JSON.parse(decoded.text);
        visitCustomJsonNode(parsed, '', -1, 0, collect);
      }
    } catch {
      // Non-fatal: skip unreadable or non-UTF8/malformed extra files
    }
  }

  return out;
}

/**
 * Patches all extra `.csv` / `.tsv` / `.txt` / custom `.json` files with translated strings,
 * backing up original files once into `<webRoot>/faptool_extra_backup/`.
 */
export function patchRpgmExtraDocs(
  webRoot: string,
  dataDir: string,
  translations: Record<string, string>,
  createBackup = true,
): { files_modified: number; strings_replaced: number } {
  const docs = discoverRpgmExtraDocs(webRoot, dataDir);
  if (docs.length === 0) return { files_modified: 0, strings_replaced: 0 };

  let filesModified = 0;
  let stringsReplaced = 0;

  for (const doc of docs) {
    try {
      const srcBuf = readExtraDocSourceBuffer(webRoot, doc);
      let fileReplaced = 0;
      const replace = (text: string): string | null => {
        const tr = translations[text];
        if (typeof tr === 'string' && tr.trim().length > 0 && tr !== text) {
          fileReplaced++;
          return repairTranslatedControlCodes(text, tr);
        }
        return null;
      };

      let outBuf: Buffer | null = null;
      if (doc.kind === 'csv') {
        const res = visitCsvDocument(doc.absPath, srcBuf, replace);
        if (res.modified && res.serialized) outBuf = res.serialized;
      } else if (doc.kind === 'txt') {
        const res = visitTxtDocument(srcBuf, replace);
        if (res.modified && res.serialized) outBuf = res.serialized;
      } else if (doc.kind === 'json') {
        const decoded = decodeExtraDocBuffer(srcBuf);
        const parsed = JSON.parse(decoded.text);
        visitCustomJsonNode(parsed, '', -1, 0, replace);
        if (fileReplaced > 0) {
          const serialized = JSON.stringify(parsed, null, 2);
          JSON.parse(serialized);
          outBuf = Buffer.from(serialized, 'utf8');
        }
      }

      if (outBuf && fileReplaced > 0) {
        if (createBackup) backupExtraDocOnce(webRoot, doc);
        const tmpPath = `${doc.absPath}.tmp.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmpPath, outBuf);
        fs.renameSync(tmpPath, doc.absPath);
        filesModified++;
        stringsReplaced += fileReplaced;
      }
    } catch {
      // Non-fatal: skip broken extra file
    }
  }

  return { files_modified: filesModified, strings_replaced: stringsReplaced };
}

/**
 * Restores all backed-up extra `.csv` / `.tsv` / `.txt` / custom `.json` files back to `<webRoot>`.
 */
export function restoreRpgmExtraDocs(webRoot: string): number {
  const normWeb = path.resolve(webRoot);
  const bakRoot = path.join(normWeb, EXTRA_DOCS_BACKUP_DIR_NAME);
  if (!fs.existsSync(bakRoot) || !fs.statSync(bakRoot).isDirectory()) return 0;

  let restored = 0;
  const walkRestore = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walkRestore(full);
      } else if (ent.isFile()) {
        const rel = path.relative(bakRoot, full);
        const dst = path.resolve(normWeb, rel);
        if (dst.startsWith(normWeb + path.sep)) {
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          try {
            if (fs.existsSync(dst)) fs.chmodSync(dst, 0o666);
          } catch {
            // ignore
          }
          fs.copyFileSync(full, dst);
          restored++;
        }
      }
    }
  };
  walkRestore(bakRoot);
  return restored;
}

export function hasExtraDocsBackup(webRoot: string): boolean {
  try {
    const bakRoot = path.join(path.resolve(webRoot), EXTRA_DOCS_BACKUP_DIR_NAME);
    return fs.existsSync(bakRoot) && fs.statSync(bakRoot).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Collects all column-0 / `[MessageID]` identifiers from any `ExternMessage*` CSV/TXT files
 * inside an RPG Maker game so event text (`code 401/405`) referencing a Japanese `[MessageID]`
 * is never accidentally translated and broken.
 */
export function collectExternMessageIds(webRoot: string, dataDir: string): Set<string> {
  const ids = new Set<string>();
  try {
    const docs = discoverRpgmExtraDocs(webRoot, dataDir);
    for (const doc of docs) {
      if (!/extern/i.test(path.basename(doc.absPath))) continue;
      const buf = readExtraDocSourceBuffer(webRoot, doc);
      const decoded = decodeExtraDocBuffer(buf);
      if (doc.kind === 'csv') {
        const delim = detectDelimiter(doc.absPath, decoded.text);
        const usesBs = detectBackslashQuoteEscapeInCsv(decoded.text, delim);
        const rows = parseDelimitedTable(decoded.text, delim, { backslashQuoteEscape: usesBs });
        for (const r of rows) {
          const id = (r[0] || '').trim();
          if (id && !id.startsWith('//') && !id.startsWith('#') && !id.startsWith(':')) {
            const bare = id.startsWith('[') && id.endsWith(']') ? id.slice(1, -1).trim() : id;
            if (bare) ids.add(bare);
          }
        }
      } else if (doc.kind === 'txt') {
        for (const rawLine of decoded.text.split(/\r?\n/)) {
          const m = /^\[([^\]\r\n]{1,120})\]$/.exec(rawLine.trim());
          if (m && m[1].trim()) ids.add(m[1].trim());
        }
      }
    }
  } catch {
    // Non-fatal
  }
  return ids;
}

export interface RpgmGameDiagnosticsReport {
  active_plugins: string[];
  extra_docs_discovered: string[];
  other_non_media_files: string[];
  unclosed_colon_scripts: string[];
  menu_hook_info: string;
  backups: { data_backup: boolean; extra_docs_backup: boolean };
  summary: string;
}

const DIAG_MEDIA_EXT_RE =
  /\.(?:png|jpe?g|webp|gif|bmp|ico|svg|ogg|m4a|wav|mp3|mp4|webm|ogv|ttf|otf|woff2?|rpgmvp|rpgmvo|rpgmvm|png_|ogg_|m4a_|efkefc|efk|dll|exe|pak|bin|dat_cache)$/i;

/**
 * Produces a concise, read-only disk diagnostic report for an RPG Maker MV/MZ game:
 * active plugins, discovered extra text files vs other non-media files, backup status,
 * `FapTool_MenuTranslate.js` status, and any unclosed `:script` without `:end`.
 */
export function inspectRpgmGameDiagnostics(webRoot: string, dataDir: string, appVersion = ''): RpgmGameDiagnosticsReport {
  const normWeb = path.resolve(webRoot);
  const normData = path.resolve(dataDir);
  const activePlugins: string[] = [];
  const otherNonMedia: string[] = [];
  const unclosedScripts: string[] = [];

  // 1. Active plugins in js/plugins.js
  try {
    const pluginsJsPath = path.join(normWeb, 'js', 'plugins.js');
    if (fs.existsSync(pluginsJsPath)) {
      const raw = fs.readFileSync(pluginsJsPath, 'utf8');
      const m = /=\s*(\[[\s\S]*\])\s*;?\s*$/.exec(raw.trim());
      if (m) {
        const arr = JSON.parse(m[1]) as Array<{ name?: string; status?: boolean }>;
        if (Array.isArray(arr)) {
          for (const p of arr) {
            if (p && p.status && p.name) activePlugins.push(String(p.name));
          }
        }
      }
    }
  } catch {
    // ignore
  }

  // 2. FapTool_MenuTranslate.js version & DICT entry count
  let menuHookInfo = '未安裝';
  try {
    const mhPath = path.join(normWeb, 'js', 'plugins', 'FapTool_MenuTranslate.js');
    if (fs.existsSync(mhPath)) {
      const raw = fs.readFileSync(mhPath, 'utf8');
      const verMatch = /Auto-generated by FapTool\s*\(([^)]+)\)/.exec(raw);
      const dictMatch = /var\s+DICT\s*=\s*(\{[\s\S]*?\});\s*\r?\n\s*var\s+HAS_JP\s*=/.exec(raw);
      let count = 0;
      if (dictMatch) {
        try {
          count = Object.keys(JSON.parse(dictMatch[1]) as Record<string, unknown>).length;
        } catch {
          count = -1;
        }
      }
      menuHookInfo = `${verMatch ? verMatch[1] : 'legacy'}, DICT=${count}`;
    }
  } catch {
    menuHookInfo = '讀取失敗';
  }

  // 3. Discovered extra docs & non-media file inventory
  const extraDocs = discoverRpgmExtraDocs(normWeb, normData);
  const discoveredSet = new Set(extraDocs.map((d) => d.relPath.toLowerCase()));

  const walkInventory = (dir: string, depth: number) => {
    if (depth > 4 || otherNonMedia.length >= 80) return;
    let ents: fs.Dirent[] = [];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    ents.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of ents) {
      if (otherNonMedia.length >= 80) break;
      const full = path.join(dir, ent.name);
      const rel = path.relative(normWeb, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        const low = ent.name.toLowerCase();
        if (SKIP_WALK_DIRS.has(low) || low.endsWith('_backup') || low.startsWith('.')) continue;
        walkInventory(full, depth + 1);
      } else if (ent.isFile()) {
        if (DIAG_MEDIA_EXT_RE.test(ent.name)) continue;
        if (STANDARD_RPGM_JSON_FILES.has(ent.name) || /^Map\d+\.json$/i.test(ent.name)) continue;
        if (discoveredSet.has(rel.toLowerCase())) continue;
        try {
          const kb = Math.max(1, Math.round(fs.statSync(full).size / 1024));
          otherNonMedia.push(`${rel} (${kb}KB)`);
        } catch {
          otherNonMedia.push(rel);
        }
      }
    }
  };
  walkInventory(normWeb, 0);

  // 4. Scan extra docs and Map/CommonEvents JSON for unclosed `:script` blocks
  const checkTextBlock = (label: string, text: string) => {
    if (unclosedScripts.length >= 12 || !/:script/i.test(text)) return;
    const lines = text.split(/\r?\n/);
    let openAt = -1;
    let openTag = '';
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].trim();
      if (openAt === -1 && isColonScriptStartLine(t) && !HAS_INLINE_COLON_END_RE.test(t)) {
        openAt = i + 1;
        openTag = t.slice(0, 48);
      } else if (openAt !== -1 && isColonEndLine(t)) {
        openAt = -1;
      }
    }
    if (openAt !== -1) {
      unclosedScripts.push(`${label} (line ${openAt}: ${openTag})`);
    }
  };

  for (const doc of extraDocs) {
    if (unclosedScripts.length >= 12) break;
    try {
      const decoded = decodeExtraDocBuffer(fs.readFileSync(doc.absPath));
      if (doc.kind === 'csv') {
        const delim = detectDelimiter(doc.absPath, decoded.text);
        const usesBs = detectBackslashQuoteEscapeInCsv(decoded.text, delim);
        const rows = parseDelimitedTable(decoded.text, delim, { backslashQuoteEscape: usesBs });
        for (let r = 0; r < rows.length && unclosedScripts.length < 12; r++) {
          const joined = rows[r].slice(1).join('\n');
          if (joined.includes(':script')) {
            checkTextBlock(`${doc.relPath}#row${r + 1}[${(rows[r][0] || '').slice(0, 32)}]`, joined);
          }
        }
      } else if (doc.kind === 'txt') {
        checkTextBlock(doc.relPath, decoded.text);
      }
    } catch {
      // ignore
    }
  }

  try {
    const dataFiles = fs.readdirSync(normData).filter((f) => f === 'CommonEvents.json' || /^Map\d+\.json$/i.test(f));
    const checkEventList = (label: string, list: unknown) => {
      if (!Array.isArray(list) || unclosedScripts.length >= 12) return;
      let openIdx = -1;
      let openSample = '';
      for (let i = 0; i < list.length; i++) {
        const cmd = list[i] as { code?: number; parameters?: unknown[] } | null;
        if (!cmd || typeof cmd !== 'object') continue;
        if (cmd.code !== 101 && cmd.code !== 401 && cmd.code !== 105 && cmd.code !== 405) {
          if (openIdx !== -1) {
            unclosedScripts.push(`${label}#cmd${openIdx} (${openSample})`);
            openIdx = -1;
          }
          continue;
        }
        if ((cmd.code === 401 || cmd.code === 405) && Array.isArray(cmd.parameters) && typeof cmd.parameters[0] === 'string') {
          const s = cmd.parameters[0].trim();
          if (openIdx === -1 && isColonScriptStartLine(s) && !HAS_INLINE_COLON_END_RE.test(s)) {
            openIdx = i;
            openSample = s.slice(0, 48);
          } else if (openIdx !== -1 && isColonEndLine(s)) {
            openIdx = -1;
          }
        }
      }
      if (openIdx !== -1 && unclosedScripts.length < 12) {
        unclosedScripts.push(`${label}#cmd${openIdx} (${openSample})`);
      }
    };
    for (const f of dataFiles) {
      if (unclosedScripts.length >= 12) break;
      try {
        const raw = fs.readFileSync(path.join(normData, f), 'utf8').replace(/^\uFEFF/, '');
        if (!raw.includes(':script')) continue;
        const parsed = JSON.parse(raw) as unknown;
        if (f === 'CommonEvents.json' && Array.isArray(parsed)) {
          for (let i = 0; i < parsed.length; i++) {
            const ev = parsed[i] as { list?: unknown } | null;
            if (ev?.list) checkEventList(`${f}[CE#${i}]`, ev.list);
          }
        } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { events?: unknown[] }).events)) {
          const events = (parsed as { events: Array<{ id?: number; pages?: Array<{ list?: unknown }> } | null> }).events;
          for (const ev of events) {
            if (!ev || !Array.isArray(ev.pages)) continue;
            for (let p = 0; p < ev.pages.length; p++) {
              checkEventList(`${f}[EV#${ev.id ?? '?'}p${p + 1}]`, ev.pages[p]?.list);
            }
          }
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }

  const backups = {
    data_backup: fs.existsSync(path.join(normWeb, 'data_backup', 'System.json')),
    extra_docs_backup: hasExtraDocsBackup(normWeb),
  };

  const summaryLines = [
    `FapTool: ${appVersion || 'unknown'} | MenuHook: ${menuHookInfo} | Backups: data_backup=${backups.data_backup}, extra_backup=${backups.extra_docs_backup}`,
    `ActivePlugins(${activePlugins.length}): ${activePlugins.join(', ') || '(none)'}`,
    `DiscoveredExtraDocs(${extraDocs.length}): ${extraDocs.map((d) => d.relPath).slice(0, 40).join(', ') || '(none)'}`,
    `OtherNonMediaFiles(${otherNonMedia.length}): ${otherNonMedia.slice(0, 40).join(', ') || '(none)'}`,
    `UnclosedColonScriptsOnDisk(${unclosedScripts.length}): ${unclosedScripts.join(' | ') || '(none detected)'}`,
  ];

  return {
    active_plugins: activePlugins,
    extra_docs_discovered: extraDocs.map((d) => d.relPath),
    other_non_media_files: otherNonMedia,
    unclosed_colon_scripts: unclosedScripts,
    menu_hook_info: menuHookInfo,
    backups,
    summary: summaryLines.join('\n'),
  };
}

