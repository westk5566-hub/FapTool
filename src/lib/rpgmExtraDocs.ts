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
]);

const SKIP_EXTRA_JSON_BASENAME_RE =
  /^(?:package|package-lock|manifest|tsconfig|jsconfig|config|global|settings|cache|save\d*|file\d*|common|info)\.json$/i;

const SKIP_TXT_BASENAME_RE =
  /^(?:readme|read_me|license|licence|credit|credits|changelog|changes|history|manual|version|notice|copying|authors|package|how_?to_?play|操作説明|お読みください|はじめにお読みください|はじめに|規約|利用規約|更新履歴|クレジット|ライセンス)/i;

const UNSAFE_CELL_VALUE_RE =
  /(?:https?:\/\/|^[A-Za-z0-9_./\\-]+\.(?:png|jpe?g|webp|gif|bmp|ogg|m4a|wav|mp3|mp4|webm|json|csv|tsv|txt|js|css|ttf|otf|woff2?|rpgmvp|rpgmvo|png_|ogg_)$|^\s*(?:function\s*\(|const\s+|let\s+|var\s+|return\s+|if\s*\(|for\s*\(|while\s*\()|\$game[A-Z]|\$data[A-Z]|SceneManager\.|AudioManager\.|PluginManager\.|DataManager\.|ImageManager\.|=>)/i;

const SAFE_TEXT_KEY_RE =
  /(?:^|_|-)(?:text|txt|message|msg|dialogue|dialog|line|lines|body|content|desc|description|help|name|title|label|caption|ja|jp|jpn|japanese|speech|serif|talk|choice|choices|flavor|story|summary|hint|term|word|speaker|header|footer|display|menu|command|prompt|confirm|cancel|value|str|string)(?:$|_|-)|(?:表示|名前|名称|説明|テキスト|本文|台詞|セリフ|メッセージ|タイトル|見出し|ヘルプ|会話|選択肢|用語|原文|日本語|内容|概要|解説)/i;

const DANGEROUS_KEY_RE =
  /(?:^|_|-)(?:id|uid|uuid|key|code|symbol|sym|file|filename|filepath|path|dir|folder|url|uri|img|image|pic|picture|bg|background|icon|face|char|character|sprite|motion|audio|bgm|bgs|me|se|sound|voice|vo|cv|font|switch|sw|var|variable|script|eval|formula|cond|condition|expr|expression|regex|regexp|type|kind|tag|meta|note|command|cmd|event|map|common|flag|color|colour|align|width|height|size|x|y|z|ox|oy|pos|opacity|alpha|vol|volume|pitch|pan|rate|ratio|min|max|num|count|index|idx|order|sort|priority|param|params|anim|animation|effect|se_name|bgm_name)(?:$|_|-)|(?:ファイル|画像|音声|効果音|ボイス|スイッチ|変数|シンボル|タグ|スクリプト|計算式|条件|座標|幅|高さ|番号|識別子)/i;

export interface ExtraDocEntry {
  text: string;
  category: 'ui' | 'dialogue' | 'r18';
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
  if (DANGEROUS_KEY_RE.test(key)) return false;
  return SAFE_TEXT_KEY_RE.test(key);
}

export function isDangerousKeyName(key: string): boolean {
  if (!key) return false;
  return DANGEROUS_KEY_RE.test(key);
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
 * RFC-4180 compliant CSV / TSV parser supporting multi-line quoted cells and `""` escapes.
 */
export function parseDelimitedTable(text: string, delimiter: ',' | '\t'): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i];
    if (inQuotes) {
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
): string {
  const quoteCell = (val: string): string => {
    if (val.includes('"') || val.includes(delimiter) || val.includes('\n') || val.includes('\r')) {
      return `"${val.replace(/"/g, '""')}"`;
    }
    return val;
  };
  const body = rows.map((r) => r.map(quoteCell).join(delimiter)).join(eol);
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

  const walk = (dir: string, depth: number, insideDataOrTextDir: boolean) => {
    if (depth > 4) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        const low = ent.name.toLowerCase();
        if (SKIP_WALK_DIRS.has(low) || low.endsWith('_backup') || low.startsWith('.')) continue;
        const isTextSubdir =
          insideDataOrTextDir ||
          path.resolve(full) === normData ||
          /^(?:data|csv|text|texts|scenario|scenarios|script|scripts|lang|language|languages|locale|locales|term|terms|story|table|tables|db|database)$/i.test(
            low,
          );
        walk(full, depth + 1, isTextSubdir);
        continue;
      }
      if (!ent.isFile()) continue;
      const lowName = ent.name.toLowerCase();
      if (lowName.endsWith('.csv') || lowName.endsWith('.tsv')) {
        pushFile(full, 'csv');
      } else if (lowName.endsWith('.txt') && insideDataOrTextDir && !SKIP_TXT_BASENAME_RE.test(ent.name)) {
        pushFile(full, 'txt');
      } else if (lowName.endsWith('.json') && (path.resolve(dir) === normData || insideDataOrTextDir)) {
        // Scan custom JSON inside data/ (or data/**) and explicit text/scenario/lang/csv subdirs,
        // skipping standard RPG Maker core JSON files and config/save JSON files.
        if (STANDARD_RPGM_JSON_FILES.has(ent.name)) continue;
        if (/^Map\d+\.json$/i.test(ent.name)) continue;
        if (SKIP_EXTRA_JSON_BASENAME_RE.test(ent.name)) continue;
        pushFile(full, 'json');
      }
    }
  };

  walk(normWeb, 0, false);
  return results;
}

function getExtraBackupPath(webRoot: string, relPath: string): string {
  return path.join(path.resolve(webRoot), EXTRA_DOCS_BACKUP_DIR_NAME, relPath);
}

function readExtraDocSourceBuffer(webRoot: string, doc: ExtraDocFile): Buffer {
  const bakPath = getExtraBackupPath(webRoot, doc.relPath);
  if (fs.existsSync(bakPath) && fs.statSync(bakPath).isFile()) {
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
    for (let i = 0; i < node.length; i++) {
      const el = node[i];
      if (typeof el === 'string') {
        const res = visitCustomJsonNode(el, parentKey, i, node.length, visitor, depth + 1);
        if (res !== el) node[i] = res;
      } else {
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
        if (res !== v) rec[k] = res;
      } else {
        visitCustomJsonNode(v, k, -1, 0, visitor, depth + 1);
      }
    }
  }
  return node;
}

function visitCsvDocument(
  filePath: string,
  buf: Buffer,
  visitor: (text: string, category: 'ui' | 'dialogue' | 'r18') => string | null,
): { modified: boolean; serialized?: Buffer } {
  const decoded = decodeExtraDocBuffer(buf);
  const delimiter = detectDelimiter(filePath, decoded.text);
  const rows = parseDelimitedTable(decoded.text, delimiter);
  if (rows.length === 0) return { modified: false };

  const hasHeader = looksLikeCsvHeaderRow(rows[0]);
  const headerRow = hasHeader ? rows[0].map((c) => c.trim()) : [];
  const startRow = hasHeader ? 1 : 0;
  let changed = false;

  for (let r = startRow; r < rows.length; r++) {
    const row = rows[r];
    if (!row || row.length === 0) continue;
    // Skip comment lines (e.g. // comment or # comment)
    const firstTrim = (row[0] || '').trim();
    if (firstTrim.startsWith('//') || firstTrim.startsWith('#')) continue;

    for (let c = 0; c < row.length; c++) {
      const colHeader = headerRow[c] || '';
      if (colHeader && isDangerousKeyName(colHeader)) continue;
      // In multi-column CSVs, column 0 is almost always the lookup ID (`\TX[id]` / `\TERM[id]`).
      // Only translate column 0 if header explicitly marks it as a text column.
      if (c === 0 && row.length >= 2 && !(colHeader && isSafeTextKeyName(colHeader))) {
        continue;
      }
      const val = row[c];
      if (!isSafeExtraTextValue(val)) continue;
      const next = visitor(val, classifyExtraText(val));
      if (next !== null && next !== val) {
        row[c] = next;
        changed = true;
      }
    }
  }

  if (!changed) return { modified: false };
  const trailingNewline = decoded.text.endsWith('\n') || decoded.text.endsWith('\r');
  const outStr = serializeDelimitedTable(rows, delimiter, decoded.eol, trailingNewline);
  if (decoded.encoding === 'utf16le') {
    return { modified: true, serialized: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(outStr, 'utf16le')]) };
  }
  const outBuf = decoded.hasBom
    ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(outStr, 'utf8')])
    : Buffer.from(outStr, 'utf8');
  return { modified: true, serialized: outBuf };
}

function visitTxtDocument(
  buf: Buffer,
  visitor: (text: string, category: 'ui' | 'dialogue' | 'r18') => string | null,
): { modified: boolean; serialized?: Buffer } {
  const decoded = decodeExtraDocBuffer(buf);
  const lines = decoded.text.split(/\r?\n/);
  let changed = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Skip comments, labels, command directives, pure tag lines, and key=value config entries
    if (
      trimmed.startsWith('//') ||
      trimmed.startsWith('#') ||
      trimmed.startsWith(';') ||
      trimmed.startsWith('@') ||
      trimmed.startsWith('*') ||
      /^[<\[].*[>\]]$/.test(trimmed) ||
      /^[A-Za-z0-9_.-]+\s*[:=]\s*/.test(trimmed)
    ) {
      continue;
    }
    if (!isSafeExtraTextValue(trimmed)) continue;
    const next = visitor(trimmed, classifyExtraText(trimmed));
    if (next !== null && next !== trimmed) {
      const lead = line.slice(0, line.indexOf(trimmed));
      const trail = line.slice(line.indexOf(trimmed) + trimmed.length);
      lines[i] = lead + next + trail;
      changed = true;
    }
  }

  if (!changed) return { modified: false };
  const outStr = lines.join(decoded.eol);
  if (decoded.encoding === 'utf16le') {
    return { modified: true, serialized: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(outStr, 'utf16le')]) };
  }
  const outBuf = decoded.hasBom
    ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(outStr, 'utf8')])
    : Buffer.from(outStr, 'utf8');
  return { modified: true, serialized: outBuf };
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
