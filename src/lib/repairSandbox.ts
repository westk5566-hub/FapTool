/**
 * Local AI Repair Agent Sandboxed Filesystem Inspector, Deterministic Syntax Validator,
 * Static Issue Pre-Scanner, and Atomic Snapshot Rollback Engine.
 *
 * Security & Reliability Invariants:
 * 1. Strict Directory Confinement: Every file read or patch path is normalized via `path.resolve`
 *    and verified with a trailing `path.sep` check inside `gameDir`, rejecting executables/binaries
 *    and internal snapshot directories.
 * 2. Read-Only Investigation Phase: All exploration tools (`get_game_overview`, `list_game_files`,
 *    `search_in_game`, `read_file_lines`, `query_translation_cache`) never mutate disk or cache.
 * 3. Pre-Apply Deterministic Gatekeepers:
 *    - `.json` patches must parse cleanly with `JSON.parse`.
 *    - `.js` plugin/script patches must parse cleanly with `new vm.Script(...)` (syntax AST check, zero execution).
 *    - Colon-script files (`.csv` / `.txt` / RPG Maker events) are checked for `:script` .. `:end` tag balance.
 *    - Cache updates repair/validate control codes before acceptance.
 * 4. Atomic Transaction Snapshots: Applying any proposal creates a self-contained snapshot under
 *    `<gameDir>/.faptool_repair_snapshots/<snapshotId>` capturing original file bytes and prior
 *    translation cache records, enabling 1-click lossless rollback without touching pristine `data_backup`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import type { TranslationCache } from './cache';
import { repairTranslatedControlCodes } from './controlCodes';
import { detectEngine } from './library';
import {
  AGENT_RUNTIME_DICT_FILENAME,
  installMenuHookPlugin,
  loadAgentRuntimeDict,
  MENU_HOOK_PLUGIN_FILE,
  resolveAgentRuntimeDictPath,
} from './menuHookPlugin';
import { validateTranslation } from './qualityGuard';
import {
  EXTRA_DOCS_BACKUP_DIR_NAME,
  hasColonScriptDirective,
  inspectRpgmGameDiagnostics,
} from './rpgmExtraDocs';
import { detectRpgmEngine, extractPluginMenuStrings, findDataDir } from './rpgmParser';

export const REPAIR_SNAPSHOT_DIR_NAME = '.faptool_repair_snapshots';

const BLOCKED_EXTENSIONS = new Set([
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bat',
  '.cmd',
  '.ps1',
  '.vbs',
  '.msi',
  '.com',
  '.scr',
  '.pak',
  '.asar',
  '.pfs',
  '.xp3',
  '.wolf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.ico',
  '.ogg',
  '.m4a',
  '.mp3',
  '.wav',
  '.mp4',
  '.webm',
  '.avi',
  '.rpgmvp',
  '.rpgmvo',
  '.rpgmvm',
  '.png_',
  '.ogg_',
  '.m4a_',
  '.ttf',
  '.otf',
  '.woff',
  '.woff2',
  '.pdf',
  '.zip',
  '.7z',
  '.rar',
]);

const EDITABLE_TEXT_EXTENSIONS = new Set([
  '.json',
  '.js',
  '.mjs',
  '.cjs',
  '.csv',
  '.tsv',
  '.txt',
  '.ks',
  '.tjs',
  '.scn',
  '.ast',
  '.iet',
  '.ipt',
  '.tbl',
  '.art',
  '.lua',
  '.rpy',
  '.ini',
  '.cfg',
  '.xml',
  '.yaml',
  '.yml',
  '.html',
  '.css',
]);

const SKIP_SCAN_DIRS = new Set([
  REPAIR_SNAPSHOT_DIR_NAME,
  'node_modules',
  '.git',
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
  'swiftshader',
  'locales',
  'data_backup',
  'www_backup',
  EXTRA_DOCS_BACKUP_DIR_NAME,
  'faptool_adv_backup',
  'wolf_backup',
]);

const BACKUP_DIRS_SET = new Set([
  'data_backup',
  'www_backup',
  EXTRA_DOCS_BACKUP_DIR_NAME,
  'faptool_adv_backup',
  'wolf_backup',
]);

const COLON_SCRIPT_START_RE = /^:script(?:\s*\[[^\]]*\])?(?:\s|$)/i;
const COLON_INLINE_END_RE = /(?:^|\s):end(?:\s|$)/i;
const COLON_END_LINE_RE = /^:end(?:\s|$)/i;
const HAS_KANA_RE = /[\u3040-\u30ff]/;

export interface DiffLine {
  type: 'context' | 'remove' | 'add';
  oldLine?: number;
  newLine?: number;
  content: string;
}

export type RepairHunkType =
  | 'file_hunk_patch'
  | 'cache_update'
  | 'runtime_dict_inject'
  | 'restore_file_from_backup';

export interface RepairCacheEntry {
  source: string;
  target: string;
}

export interface RepairHunk {
  id: string;
  type: RepairHunkType;
  description: string;
  target_file?: string;
  search_block?: string;
  replace_block?: string;
  entries?: RepairCacheEntry[];
  dict_entries?: Record<string, string>;
  repatch_after?: boolean;
}

export interface ValidatedRepairHunk extends RepairHunk {
  valid: boolean;
  validation_checks: string[];
  validation_error?: string;
  diff_lines: DiffLine[];
  affected_summary: string;
}

export interface RepairProposal {
  id: string;
  created_at: string;
  game_dir: string;
  model_used: string;
  root_cause: string;
  summary: string;
  severity: 'high' | 'medium' | 'low';
  hunks: ValidatedRepairHunk[];
}

export interface StaticPreScanFinding {
  kind:
    | 'unclosed_colon_script'
    | 'invalid_json'
    | 'invalid_plugin_js'
    | 'untranslated_runtime_sample'
    | 'broken_control_code_cache';
  severity: 'high' | 'medium';
  location: string;
  detail: string;
  backup_available?: boolean;
  suggested_source?: string;
}

export interface StaticPreScanReport {
  engine: string;
  web_root_rel: string;
  findings: StaticPreScanFinding[];
  quick_proposal: RepairProposal | null;
}

export interface SnapshotFileRecord {
  rel_path: string;
  existed: boolean;
  backup_blob_rel?: string;
}

export interface SnapshotCacheRecord {
  source: string;
  target_lang: string;
  existed: boolean;
  prev_translated?: string;
  prev_model?: string;
  prev_fail_reason?: string;
}

export interface RepairSnapshotMeta {
  id: string;
  created_at: string;
  rolled_back_at?: string;
  proposal_id: string;
  summary: string;
  root_cause: string;
  model_used: string;
  applied_hunk_ids: string[];
  files: SnapshotFileRecord[];
  cache_records: SnapshotCacheRecord[];
  repatched_game?: boolean;
}

interface DecodedTextFile {
  text: string;
  encoding: 'utf8' | 'utf16le' | 'shift_jis';
  hasBom: boolean;
  eol: '\r\n' | '\n';
}

function decodeTextBuffer(buf: Buffer): DecodedTextFile {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    const text = buf.subarray(2).toString('utf16le');
    return {
      text,
      encoding: 'utf16le',
      hasBom: true,
      eol: text.includes('\r\n') ? '\r\n' : '\n',
    };
  }
  const hasUtf8Bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const rawSlice = hasUtf8Bom ? buf.subarray(3) : buf;
  try {
    const strictUtf8 = new TextDecoder('utf-8', { fatal: true }).decode(rawSlice);
    return {
      text: strictUtf8,
      encoding: 'utf8',
      hasBom: hasUtf8Bom,
      eol: strictUtf8.includes('\r\n') ? '\r\n' : '\n',
    };
  } catch {
    try {
      const sjis = new TextDecoder('shift_jis', { fatal: false }).decode(buf);
      return {
        text: sjis,
        encoding: 'shift_jis',
        hasBom: false,
        eol: sjis.includes('\r\n') ? '\r\n' : '\n',
      };
    } catch {
      const fallback = rawSlice.toString('utf8');
      return {
        text: fallback,
        encoding: 'utf8',
        hasBom: hasUtf8Bom,
        eol: fallback.includes('\r\n') ? '\r\n' : '\n',
      };
    }
  }
}

function encodeTextBuffer(text: string, meta: Pick<DecodedTextFile, 'encoding' | 'hasBom'>): Buffer {
  if (meta.encoding === 'utf16le') {
    return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  }
  // Note: Shift-JIS files patched with Traditional Chinese characters are upgraded to UTF-8 (matching FapTool extraDocs/ADV policy)
  if (meta.hasBom) {
    return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]);
  }
  return Buffer.from(text, 'utf8');
}

function writeFileAtomic(absPath: string, data: Buffer): void {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmp = `${absPath}.ft_tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, absPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Strictly confines any relative path inside `gameDir`, rejecting path traversal,
 * null bytes, internal snapshot files, and binary/executable files.
 */
export function resolveConfinedGameFile(
  gameDir: string,
  rawRelPath: string,
  opts?: { allowBackupDirs?: boolean; requireEditableExt?: boolean },
): { absPath: string; relPath: string } {
  const normRoot = path.resolve(gameDir);
  const cleaned = String(rawRelPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\0')) {
    throw new Error('無效的檔案相對路徑');
  }
  const absPath = path.resolve(normRoot, cleaned);
  if (absPath !== normRoot && !absPath.startsWith(normRoot + path.sep)) {
    throw new Error(`安全沙盒攔截：禁止存取遊戲目錄以外的路徑 (${rawRelPath})`);
  }
  if (absPath === normRoot) {
    throw new Error('目標路徑必須為具體檔案，不可為遊戲根目錄');
  }
  const relPath = path.relative(normRoot, absPath).replace(/\\/g, '/');
  const segments = relPath.split('/');
  if (segments.includes(REPAIR_SNAPSHOT_DIR_NAME)) {
    throw new Error('安全沙盒攔截：禁止直接存取內部修復快照資料夾');
  }
  if (!opts?.allowBackupDirs && segments.some((seg) => BACKUP_DIRS_SET.has(seg))) {
    throw new Error('安全沙盒攔截：禁止直接修改原始備份資料夾');
  }
  const ext = path.extname(absPath).toLowerCase();
  if (BLOCKED_EXTENSIONS.has(ext)) {
    throw new Error(`安全沙盒攔截：禁止存取執行檔或二進位媒體檔案 (${ext})`);
  }
  if (opts?.requireEditableExt && !EDITABLE_TEXT_EXTENSIONS.has(ext)) {
    throw new Error(`不支援修補此副檔名類型 (${ext || '無副檔名'})，僅允許文字／資料／腳本檔案`);
  }
  return { absPath, relPath };
}

/**
 * Locates the pristine backup counterpart of a game file if one exists in
 * `data_backup/`, `faptool_extra_backup/`, `faptool_adv_backup/`, `wolf_backup/`, or `.bak`.
 */
export function findBackupCounterpart(gameDir: string, relPath: string): string | null {
  const normRoot = path.resolve(gameDir);
  const normRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const candidates: string[] = [];

  // 1. RPG Maker MV `www/data/...` or MZ `data/...`
  if (normRel.startsWith('www/data/')) {
    const sub = normRel.slice('www/data/'.length);
    candidates.push(path.join(normRoot, 'www', 'data_backup', sub));
    candidates.push(path.join(normRoot, 'data_backup', sub));
  } else if (normRel.startsWith('data/')) {
    const sub = normRel.slice('data/'.length);
    candidates.push(path.join(normRoot, 'data_backup', sub));
  }

  // 2. Extra docs backup (`www/faptool_extra_backup/<relFromWeb>` or `faptool_extra_backup/<rel>`)
  if (normRel.startsWith('www/')) {
    const subWeb = normRel.slice('www/'.length);
    candidates.push(path.join(normRoot, 'www', EXTRA_DOCS_BACKUP_DIR_NAME, subWeb));
  }
  candidates.push(path.join(normRoot, EXTRA_DOCS_BACKUP_DIR_NAME, normRel));

  // 3. ADV & WOLF backups and plugins.js.bak
  candidates.push(path.join(normRoot, 'faptool_adv_backup', 'raw', normRel));
  candidates.push(path.join(normRoot, 'faptool_adv_backup', normRel));
  candidates.push(path.join(normRoot, 'wolf_backup', normRel));
  candidates.push(path.join(normRoot, `${normRel}.bak`));

  for (const cand of candidates) {
    const resolved = path.resolve(cand);
    if (
      resolved.startsWith(normRoot + path.sep) &&
      fs.existsSync(resolved) &&
      fs.statSync(resolved).isFile()
    ) {
      return resolved;
    }
  }
  return null;
}

/**
 * Counts unclosed `:script` .. `:end` blocks in a plain text or event command lines list.
 */
export function findUnclosedColonScriptLines(text: string): Array<{ line: number; tag: string }> {
  if (!text || !/:script/i.test(text)) return [];
  const lines = text.split(/\r?\n/);
  const unclosed: Array<{ line: number; tag: string }> = [];
  let openLine = -1;
  let openTag = '';
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (openLine === -1 && COLON_SCRIPT_START_RE.test(trimmed) && !COLON_INLINE_END_RE.test(trimmed)) {
      openLine = i + 1;
      openTag = trimmed.slice(0, 60);
    } else if (openLine !== -1 && COLON_END_LINE_RE.test(trimmed)) {
      openLine = -1;
      openTag = '';
    }
  }
  if (openLine !== -1) {
    unclosed.push({ line: openLine, tag: openTag });
  }
  return unclosed;
}

function findUnclosedColonScriptsInRpgmJson(parsed: unknown, fileName: string): Array<{ location: string; tag: string }> {
  const results: Array<{ location: string; tag: string }> = [];
  const checkCmdList = (label: string, list: unknown) => {
    if (!Array.isArray(list)) return;
    let openCmdIdx = -1;
    let openTag = '';
    for (let i = 0; i < list.length; i++) {
      const cmd = list[i] as { code?: number; parameters?: unknown[] } | null;
      if (!cmd || typeof cmd !== 'object') continue;
      if (cmd.code !== 101 && cmd.code !== 401 && cmd.code !== 105 && cmd.code !== 405) {
        if (openCmdIdx !== -1) {
          results.push({ location: `${label}#cmd${openCmdIdx}`, tag: openTag });
          openCmdIdx = -1;
        }
        continue;
      }
      if (
        (cmd.code === 401 || cmd.code === 405) &&
        Array.isArray(cmd.parameters) &&
        typeof cmd.parameters[0] === 'string'
      ) {
        const s = cmd.parameters[0].trim();
        if (openCmdIdx === -1 && COLON_SCRIPT_START_RE.test(s) && !COLON_INLINE_END_RE.test(s)) {
          openCmdIdx = i;
          openTag = s.slice(0, 60);
        } else if (openCmdIdx !== -1 && COLON_END_LINE_RE.test(s)) {
          openCmdIdx = -1;
        }
      }
    }
    if (openCmdIdx !== -1) {
      results.push({ location: `${label}#cmd${openCmdIdx}`, tag: openTag });
    }
  };

  const base = path.basename(fileName);
  if (base === 'CommonEvents.json' && Array.isArray(parsed)) {
    for (let i = 0; i < parsed.length; i++) {
      const ev = parsed[i] as { list?: unknown } | null;
      if (ev?.list) checkCmdList(`${fileName}[CE#${i}]`, ev.list);
    }
  } else if (
    /^Map\d+\.json$/i.test(base) &&
    parsed &&
    typeof parsed === 'object' &&
    Array.isArray((parsed as { events?: unknown[] }).events)
  ) {
    const events = (parsed as { events: Array<{ id?: number; pages?: Array<{ list?: unknown }> } | null> }).events;
    for (const ev of events) {
      if (!ev || !Array.isArray(ev.pages)) continue;
      for (let p = 0; p < ev.pages.length; p++) {
        checkCmdList(`${fileName}[EV#${ev.id ?? '?'}p${p + 1}]`, ev.pages[p]?.list);
      }
    }
  }
  return results;
}

/**
 * Computes a compact unified diff around changed lines between `beforeText` and `afterText`.
 */
export function buildCompactUnifiedDiff(beforeText: string, afterText: string, contextRadius = 3, maxLines = 120): DiffLine[] {
  const oldLines = beforeText.replace(/\r\n/g, '\n').split('\n');
  const newLines = afterText.replace(/\r\n/g, '\n').split('\n');

  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  if (prefix === oldLines.length && prefix === newLines.length) {
    return [];
  }

  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= prefix && newEnd >= prefix && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd--;
    newEnd--;
  }

  const out: DiffLine[] = [];
  const ctxBeforeStart = Math.max(0, prefix - contextRadius);
  for (let i = ctxBeforeStart; i < prefix; i++) {
    out.push({ type: 'context', oldLine: i + 1, newLine: i + 1, content: oldLines[i] });
  }
  for (let i = prefix; i <= oldEnd; i++) {
    if (out.length >= maxLines) break;
    out.push({ type: 'remove', oldLine: i + 1, content: oldLines[i] });
  }
  for (let i = prefix; i <= newEnd; i++) {
    if (out.length >= maxLines) break;
    out.push({ type: 'add', newLine: i + 1, content: newLines[i] });
  }
  const suffixCount = Math.min(contextRadius, oldLines.length - 1 - oldEnd);
  for (let k = 1; k <= suffixCount; k++) {
    if (out.length >= maxLines) break;
    out.push({
      type: 'context',
      oldLine: oldEnd + k + 1,
      newLine: newEnd + k + 1,
      content: oldLines[oldEnd + k],
    });
  }
  return out;
}

/**
 * Applies a `search_block` -> `replace_block` replacement against `sourceText`,
 * handling exact match first and CRLF/LF normalized match second while preserving `nativeEol`.
 */
export function applyHunkReplacementInMemory(
  sourceText: string,
  searchBlock: string,
  replaceBlock: string,
  nativeEol: '\r\n' | '\n',
): { ok: boolean; patchedText?: string; error?: string } {
  if (!searchBlock) {
    return { ok: false, error: 'search_block 不可為空' };
  }
  const directIdx = sourceText.indexOf(searchBlock);
  if (directIdx >= 0) {
    const secondIdx = sourceText.indexOf(searchBlock, directIdx + Math.max(1, searchBlock.length));
    if (secondIdx >= 0) {
      return {
        ok: false,
        error: 'search_block 在目標檔案中出現超過 1 次（錨點不唯一），請包含更多上下行以精確定位',
      };
    }
    const normalizedReplace = replaceBlock.replace(/\r?\n/g, nativeEol);
    const patchedText =
      sourceText.slice(0, directIdx) + normalizedReplace + sourceText.slice(directIdx + searchBlock.length);
    return { ok: true, patchedText };
  }

  // Fallback: normalize CRLF -> LF on both sides
  const normSource = sourceText.replace(/\r\n/g, '\n');
  const normSearch = searchBlock.replace(/\r\n/g, '\n');
  const normIdx = normSource.indexOf(normSearch);
  if (normIdx < 0) {
    return {
      ok: false,
      error: '在目標檔案中找不到完全吻合的 search_block 內容，請先呼叫 read_file_lines 確認實際內容',
    };
  }
  const secondNormIdx = normSource.indexOf(normSearch, normIdx + Math.max(1, normSearch.length));
  if (secondNormIdx >= 0) {
    return {
      ok: false,
      error: 'search_block 在目標檔案中出現超過 1 次（錨點不唯一），請包含更多上下行以精確定位',
    };
  }
  const normReplace = replaceBlock.replace(/\r\n/g, '\n');
  const normPatched =
    normSource.slice(0, normIdx) + normReplace + normSource.slice(normIdx + normSearch.length);
  const patchedText = nativeEol === '\r\n' ? normPatched.replace(/\n/g, '\r\n') : normPatched;
  return { ok: true, patchedText };
}

/**
 * Validates syntax & structural integrity of a candidate patched file in memory before allowing UI approval.
 */
export function verifyPatchedFileSyntax(
  relPath: string,
  originalText: string,
  patchedText: string,
): { ok: boolean; checks: string[]; error?: string } {
  const ext = path.extname(relPath).toLowerCase();
  const checks: string[] = [];

  if (ext === '.json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(patchedText.replace(/^\uFEFF/, ''));
      checks.push('JSON 結構解析通過');
    } catch (err) {
      return {
        ok: false,
        checks,
        error: `JSON 語法驗證失敗：${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const origUnclosed = (() => {
      try {
        const origParsed = JSON.parse(originalText.replace(/^\uFEFF/, ''));
        return findUnclosedColonScriptsInRpgmJson(origParsed, relPath);
      } catch {
        return [];
      }
    })();
    const nextUnclosed = findUnclosedColonScriptsInRpgmJson(parsed, relPath);
    if (nextUnclosed.length > origUnclosed.length) {
      return {
        ok: false,
        checks,
        error: `修補後產生未閉合的 :script 標籤 (${nextUnclosed[0].location}: ${nextUnclosed[0].tag})`,
      };
    }
    if (/:script/i.test(patchedText) || origUnclosed.length > 0) {
      checks.push(':script / :end 標籤閉合通過');
    }
    return { ok: true, checks };
  }

  if (ext === '.js' || ext === '.cjs') {
    try {
      // Syntax-only compilation check via Node V8 parser — does NOT execute the script!
      new vm.Script(patchedText.replace(/^\uFEFF/, ''), { filename: relPath });
      checks.push('JavaScript 語法樹解析通過');
    } catch (err) {
      return {
        ok: false,
        checks,
        error: `JavaScript 外掛語法驗證失敗：${err instanceof Error ? err.message : String(err)}`,
      };
    }
    return { ok: true, checks };
  }

  if (ext === '.txt' || ext === '.csv' || ext === '.tsv' || ext === '.ks' || ext === '.scn') {
    const origUnclosed = findUnclosedColonScriptLines(originalText);
    const nextUnclosed = findUnclosedColonScriptLines(patchedText);
    if (nextUnclosed.length > origUnclosed.length) {
      return {
        ok: false,
        checks,
        error: `修補後第 ${nextUnclosed[0].line} 行存在未閉合的 :script 區塊 (${nextUnclosed[0].tag})`,
      };
    }
    if (/:script/i.test(patchedText) || origUnclosed.length > 0) {
      checks.push(':script / :end 標籤成對驗證通過');
    } else {
      checks.push('劇本行結構驗證通過');
    }
    return { ok: true, checks };
  }

  checks.push('文字編碼與路徑邊界驗證通過');
  return { ok: true, checks };
}

// ============================================================================
// Read-Only Investigation Tools (Callable by Agent & Pre-Scanner)
// ============================================================================

export function listEditableGameFiles(gameDir: string, maxFiles = 250): Array<{
  rel_path: string;
  size_bytes: number;
  has_backup: boolean;
}> {
  const normRoot = path.resolve(gameDir);
  const results: Array<{ rel_path: string; size_bytes: number; has_backup: boolean }> = [];

  const walk = (dir: string, depth: number) => {
    if (depth > 5 || results.length >= maxFiles) return;
    let ents: fs.Dirent[] = [];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    ents.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of ents) {
      if (results.length >= maxFiles) break;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_SCAN_DIRS.has(ent.name) || SKIP_SCAN_DIRS.has(ent.name.toLowerCase()) || ent.name.startsWith('.')) {
          continue;
        }
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (!EDITABLE_TEXT_EXTENSIONS.has(ext)) continue;
        if (ent.name === 'translation_cache.json' || ent.name === 'rpgm_game_profile.json') continue;
        const rel = path.relative(normRoot, full).replace(/\\/g, '/');
        let sizeBytes = 0;
        try {
          sizeBytes = fs.statSync(full).size;
        } catch {
          sizeBytes = 0;
        }
        results.push({
          rel_path: rel,
          size_bytes: sizeBytes,
          has_backup: findBackupCounterpart(normRoot, rel) !== null,
        });
      }
    }
  };

  walk(normRoot, 0);
  return results;
}

export function searchInGameFiles(
  gameDir: string,
  query: string,
  opts?: { subPathFilter?: string; isRegex?: boolean; maxMatches?: number },
): Array<{ rel_path: string; line: number; snippet: string }> {
  const q = String(query || '').trim();
  if (!q) return [];
  const maxMatches = Math.min(80, Math.max(1, Number(opts?.maxMatches || 30)));
  const subFilter = String(opts?.subPathFilter || '')
    .trim()
    .replace(/\\/g, '/')
    .toLowerCase();

  let regex: RegExp | null = null;
  if (opts?.isRegex && q.length <= 140) {
    try {
      regex = new RegExp(q, 'i');
    } catch {
      regex = null;
    }
  }
  const qLower = q.toLowerCase();
  const files = listEditableGameFiles(gameDir, 300);
  const matches: Array<{ rel_path: string; line: number; snippet: string }> = [];

  for (const f of files) {
    if (matches.length >= maxMatches) break;
    if (subFilter && !f.rel_path.toLowerCase().includes(subFilter)) continue;
    if (f.size_bytes > 4 * 1024 * 1024) continue; // skip huge >4MB single files during broad search
    try {
      const { absPath } = resolveConfinedGameFile(gameDir, f.rel_path, { requireEditableExt: true });
      const decoded = decodeTextBuffer(fs.readFileSync(absPath));
      const lines = decoded.text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (matches.length >= maxMatches) break;
        const lineStr = lines[i];
        const hit = regex ? regex.test(lineStr) : lineStr.toLowerCase().includes(qLower);
        if (hit) {
          matches.push({
            rel_path: f.rel_path,
            line: i + 1,
            snippet: lineStr.trim().slice(0, 220),
          });
        }
      }
    } catch {
      // ignore unreadable files
    }
  }

  return matches;
}

export function readConfinedFileLines(
  gameDir: string,
  relPath: string,
  startLine = 1,
  endLine = 100,
  compareWithBackup = false,
): {
  rel_path: string;
  total_lines: number;
  start_line: number;
  end_line: number;
  encoding: string;
  content: string;
  backup_exists: boolean;
  backup_excerpt?: string;
} {
  const { absPath, relPath: cleanRel } = resolveConfinedGameFile(gameDir, relPath, { requireEditableExt: true });
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
    throw new Error(`找不到檔案：${cleanRel}`);
  }
  const decoded = decodeTextBuffer(fs.readFileSync(absPath));
  const lines = decoded.text.split(/\r?\n/);
  const s = Math.max(1, Math.min(lines.length || 1, Math.floor(startLine || 1)));
  const e = Math.max(s, Math.min(lines.length || 1, Math.min(s + 159, Math.floor(endLine || s + 79))));
  const numbered = lines
    .slice(s - 1, e)
    .map((ln, idx) => `${s + idx}: ${ln.slice(0, 600)}`)
    .join('\n');

  const backupAbs = findBackupCounterpart(gameDir, cleanRel);
  let backupExcerpt: string | undefined;
  if (compareWithBackup && backupAbs) {
    try {
      const bakDecoded = decodeTextBuffer(fs.readFileSync(backupAbs));
      const bakLines = bakDecoded.text.split(/\r?\n/);
      const bs = Math.max(1, Math.min(bakLines.length || 1, s));
      const be = Math.max(bs, Math.min(bakLines.length || 1, e));
      backupExcerpt = bakLines
        .slice(bs - 1, be)
        .map((ln, idx) => `${bs + idx}: ${ln.slice(0, 600)}`)
        .join('\n');
    } catch {
      backupExcerpt = undefined;
    }
  }

  return {
    rel_path: cleanRel,
    total_lines: lines.length,
    start_line: s,
    end_line: e,
    encoding: decoded.encoding,
    content: numbered,
    backup_exists: Boolean(backupAbs),
    ...(backupExcerpt !== undefined ? { backup_excerpt: backupExcerpt } : {}),
  };
}

// ============================================================================
// Deterministic Static Pre-Scanner (0 API tokens, instant root-cause hints)
// ============================================================================

export function runStaticIssuePreScan(opts: {
  gameDir: string;
  cache: TranslationCache;
  targetLang: string;
  untranslatedSamples?: string[];
  appVersion?: string;
}): StaticPreScanReport {
  const normRoot = path.resolve(opts.gameDir);
  const engine = detectEngine(normRoot);
  const findings: StaticPreScanFinding[] = [];
  const autoHunks: RepairHunk[] = [];

  let webRoot = normRoot;
  try {
    if (detectRpgmEngine(normRoot) !== 'Unknown') {
      webRoot = path.dirname(findDataDir(normRoot));
    }
  } catch {
    webRoot = normRoot;
  }
  const webRootRel = path.relative(normRoot, webRoot).replace(/\\/g, '/') || '.';

  // 1. Check RPG Maker diagnostics (unclosed `:script` blocks on disk)
  if (detectRpgmEngine(normRoot) !== 'Unknown') {
    try {
      const diag = inspectRpgmGameDiagnostics(webRoot, opts.appVersion || '3.0.19');
      for (const item of diag.unclosed_colon_scripts) {
        const filePart = item.split(/(?:#|\s+\(line)/)[0].trim();
        const relFromRoot =
          webRootRel === '.' ? filePart : `${webRootRel}/${filePart}`.replace(/\/+/g, '/');
        const hasBak = findBackupCounterpart(normRoot, relFromRoot) !== null;
        findings.push({
          kind: 'unclosed_colon_script',
          severity: 'high',
          location: relFromRoot,
          detail: `偵測到未閉合的 :script 標籤區塊：${item}`,
          backup_available: hasBak,
        });
        if (
          hasBak &&
          autoHunks.length < 6 &&
          !autoHunks.some((h) => h.target_file === relFromRoot)
        ) {
          autoHunks.push({
            id: `auto_restore_${autoHunks.length + 1}`,
            type: 'restore_file_from_backup',
            target_file: relFromRoot,
            description: `從原始備份修復未閉合 :end 標籤（${relFromRoot}）`,
          });
        }
      }
    } catch {
      // ignore
    }
  }

  // 2. Scan JSON & Plugin JS files for syntax corruption (e.g. broken JSON or plugin syntax error)
  const files = listEditableGameFiles(normRoot, 260);
  for (const f of files) {
    if (findings.length >= 25) break;
    const ext = path.extname(f.rel_path).toLowerCase();
    if (ext !== '.json' && ext !== '.js' && ext !== '.txt' && ext !== '.csv') continue;
    if (f.size_bytes > 5 * 1024 * 1024) continue;
    try {
      const { absPath } = resolveConfinedGameFile(normRoot, f.rel_path, { requireEditableExt: true });
      const decoded = decodeTextBuffer(fs.readFileSync(absPath));
      if (ext === '.json') {
        try {
          JSON.parse(decoded.text.replace(/^\uFEFF/, ''));
        } catch (err) {
          findings.push({
            kind: 'invalid_json',
            severity: 'high',
            location: f.rel_path,
            detail: `JSON 結構損毀：${err instanceof Error ? err.message : String(err)}`,
            backup_available: f.has_backup,
          });
          if (f.has_backup && autoHunks.length < 6) {
            autoHunks.push({
              id: `auto_restore_${autoHunks.length + 1}`,
              type: 'restore_file_from_backup',
              target_file: f.rel_path,
              description: `從原始備份還原結構損毀的 ${f.rel_path}`,
            });
          }
        }
      } else if (ext === '.js' && f.rel_path.toLowerCase().includes('js/plugins/')) {
        try {
          new vm.Script(decoded.text.replace(/^\uFEFF/, ''), { filename: f.rel_path });
        } catch (err) {
          findings.push({
            kind: 'invalid_plugin_js',
            severity: 'high',
            location: f.rel_path,
            detail: `外掛 JavaScript 語法錯誤：${err instanceof Error ? err.message : String(err)}`,
            backup_available: f.has_backup,
          });
        }
      } else if ((ext === '.txt' || ext === '.csv') && /:script/i.test(decoded.text)) {
        const unclosed = findUnclosedColonScriptLines(decoded.text);
        for (const u of unclosed) {
          const alreadyListed = findings.some(
            (x) => x.kind === 'unclosed_colon_script' && x.location === f.rel_path,
          );
          if (!alreadyListed) {
            findings.push({
              kind: 'unclosed_colon_script',
              severity: 'high',
              location: f.rel_path,
              detail: `第 ${u.line} 行開啟了 ${u.tag} 但缺少對應的 :end 閉合標籤`,
              backup_available: f.has_backup,
            });
          }
        }
      }
    } catch {
      // ignore
    }
  }

  // 3. Check translation cache for entries where source had `:end` or `:script` that got altered,
  //    or control codes that drifted
  const allMap = opts.cache.getAllMap(opts.targetLang);
  for (const [src, dst] of Object.entries(allMap)) {
    if (findings.length >= 30) break;
    const srcHasColon = hasColonScriptDirective(src) || /(?:^|\n)\s*:end(?:\s|$)/i.test(src);
    const dstHasColon = hasColonScriptDirective(dst) || /(?:^|\n)\s*:end(?:\s|$)/i.test(dst);
    if (srcHasColon !== dstHasColon) {
      findings.push({
        kind: 'broken_control_code_cache',
        severity: 'high',
        location: 'translation_cache.json',
        detail: `快取譯文的 :script / :end 腳本標籤與原文不一致：「${src.slice(0, 50)}」→「${dst.slice(0, 50)}」`,
        suggested_source: src,
      });
      continue;
    }
    const repaired = repairTranslatedControlCodes(src, dst);
    if (repaired !== dst) {
      const checkBefore = validateTranslation(src, dst, opts.targetLang);
      if (!checkBefore.ok && autoHunks.length < 6) {
        findings.push({
          kind: 'broken_control_code_cache',
          severity: 'medium',
          location: 'translation_cache.json',
          detail: `快取譯文控制碼可自動修復：「${src.slice(0, 45)}」`,
          suggested_source: src,
        });
      }
    }
  }

  // 4. Inspect untranslated runtime samples captured from Play Shell (`[drawText] 状態` etc.)
  const agentDict = loadAgentRuntimeDict(normRoot);
  if (Array.isArray(opts.untranslatedSamples)) {
    for (const rawSample of opts.untranslatedSamples.slice(0, 25)) {
      const cleaned = String(rawSample || '')
        .replace(/^\[[^\]]+\]\s*/, '')
        .trim();
      if (!cleaned || !HAS_KANA_RE.test(cleaned)) continue;
      if (!allMap[cleaned] && !agentDict[cleaned]) {
        findings.push({
          kind: 'untranslated_runtime_sample',
          severity: 'medium',
          location: '執行期畫面攔截',
          detail: `畫面出現未納入快取／選單字典的日文字串：「${cleaned.slice(0, 70)}」`,
          suggested_source: cleaned,
        });
      }
    }
  }

  let quickProposal: RepairProposal | null = null;
  if (autoHunks.length > 0) {
    quickProposal = validateRepairProposal({
      gameDir: normRoot,
      cache: opts.cache,
      targetLang: opts.targetLang,
      modelUsed: 'static_prescan',
      rootCause: '本機靜態預檢發現結構損毀且存在可用的原始備份檔，可直接一鍵安全還原受損檔案。',
      summary: `靜態快速修復（共 ${autoHunks.length} 項損毀檔案備份還原）`,
      severity: 'high',
      rawHunks: autoHunks,
    });
  }

  return {
    engine,
    web_root_rel: webRootRel,
    findings,
    quick_proposal: quickProposal,
  };
}

// ============================================================================
// Deterministic Proposal Validator & Unified Diff Generator
// ============================================================================

export function validateRepairProposal(opts: {
  gameDir: string;
  cache: TranslationCache;
  targetLang: string;
  modelUsed: string;
  rootCause: string;
  summary: string;
  severity?: 'high' | 'medium' | 'low';
  rawHunks: RepairHunk[];
}): RepairProposal {
  const normRoot = path.resolve(opts.gameDir);
  const validatedHunks: ValidatedRepairHunk[] = [];

  for (let idx = 0; idx < opts.rawHunks.length; idx++) {
    const h = opts.rawHunks[idx];
    const hunkId = String(h.id || `hunk_${idx + 1}`).trim() || `hunk_${idx + 1}`;
    const desc = String(h.description || '').trim() || `修復項目 #${idx + 1}`;

    if (h.type === 'file_hunk_patch') {
      try {
        const { absPath, relPath } = resolveConfinedGameFile(normRoot, String(h.target_file || ''), {
          requireEditableExt: true,
        });
        if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
          validatedHunks.push({
            ...h,
            id: hunkId,
            description: desc,
            target_file: relPath,
            valid: false,
            validation_checks: [],
            validation_error: `找不到目標檔案：${relPath}`,
            diff_lines: [],
            affected_summary: relPath,
          });
          continue;
        }
        const decoded = decodeTextBuffer(fs.readFileSync(absPath));
        const searchBlock = String(h.search_block ?? '');
        const replaceBlock = String(h.replace_block ?? '');
        const applied = applyHunkReplacementInMemory(decoded.text, searchBlock, replaceBlock, decoded.eol);
        if (!applied.ok || applied.patchedText === undefined) {
          validatedHunks.push({
            ...h,
            id: hunkId,
            description: desc,
            target_file: relPath,
            valid: false,
            validation_checks: [],
            validation_error: applied.error || '無法定位修改區塊',
            diff_lines: [],
            affected_summary: relPath,
          });
          continue;
        }
        if (applied.patchedText === decoded.text) {
          validatedHunks.push({
            ...h,
            id: hunkId,
            description: desc,
            target_file: relPath,
            valid: false,
            validation_checks: [],
            validation_error: '修改前後內容完全相同，無須套用',
            diff_lines: [],
            affected_summary: relPath,
          });
          continue;
        }
        const syntax = verifyPatchedFileSyntax(relPath, decoded.text, applied.patchedText);
        const diffLines = buildCompactUnifiedDiff(decoded.text, applied.patchedText);
        validatedHunks.push({
          ...h,
          id: hunkId,
          description: desc,
          target_file: relPath,
          valid: syntax.ok,
          validation_checks: syntax.checks,
          ...(syntax.error ? { validation_error: syntax.error } : {}),
          diff_lines: diffLines,
          affected_summary: `${relPath}（變更 ${diffLines.filter((l) => l.type !== 'context').length} 行）`,
        });
      } catch (err) {
        validatedHunks.push({
          ...h,
          id: hunkId,
          description: desc,
          valid: false,
          validation_checks: [],
          validation_error: err instanceof Error ? err.message : String(err),
          diff_lines: [],
          affected_summary: String(h.target_file || '未知檔案'),
        });
      }
      continue;
    }

    if (h.type === 'restore_file_from_backup') {
      try {
        const { absPath, relPath } = resolveConfinedGameFile(normRoot, String(h.target_file || ''), {
          requireEditableExt: true,
        });
        const bakAbs = findBackupCounterpart(normRoot, relPath);
        if (!bakAbs) {
          validatedHunks.push({
            ...h,
            id: hunkId,
            description: desc,
            target_file: relPath,
            valid: false,
            validation_checks: [],
            validation_error: `找不到 ${relPath} 的原始備份檔`,
            diff_lines: [],
            affected_summary: relPath,
          });
          continue;
        }
        const curText = fs.existsSync(absPath) ? decodeTextBuffer(fs.readFileSync(absPath)).text : '';
        const bakText = decodeTextBuffer(fs.readFileSync(bakAbs)).text;
        const syntax = verifyPatchedFileSyntax(relPath, curText, bakText);
        const diffLines = buildCompactUnifiedDiff(curText, bakText);
        validatedHunks.push({
          ...h,
          id: hunkId,
          description: desc,
          target_file: relPath,
          valid: syntax.ok,
          validation_checks: ['原始備份檔存在', ...syntax.checks],
          ...(syntax.error ? { validation_error: syntax.error } : {}),
          diff_lines: diffLines,
          affected_summary: `還原 ${relPath}`,
        });
      } catch (err) {
        validatedHunks.push({
          ...h,
          id: hunkId,
          description: desc,
          valid: false,
          validation_checks: [],
          validation_error: err instanceof Error ? err.message : String(err),
          diff_lines: [],
          affected_summary: String(h.target_file || '未知檔案'),
        });
      }
      continue;
    }

    if (h.type === 'cache_update') {
      const rawEntries = Array.isArray(h.entries) ? h.entries : [];
      const cleanEntries: RepairCacheEntry[] = [];
      const diffLines: DiffLine[] = [];
      let entryErr = '';

      for (let i = 0; i < rawEntries.length; i++) {
        const src = String(rawEntries[i]?.source ?? '');
        const rawTarget = String(rawEntries[i]?.target ?? '');
        if (!src.trim() || !rawTarget.trim()) {
          entryErr = 'cache_update 包含空白的原文或譯文';
          break;
        }
        let repairedTarget = repairTranslatedControlCodes(src, rawTarget);
        const leadFmt = /^((?:\\[A-Za-z]+\[\d+\]|\\[{}.!><^|])+)/.exec(src);
        if (leadFmt && !repairedTarget.startsWith(leadFmt[1])) {
          repairedTarget = `${leadFmt[1]}${repairedTarget}`;
        }
        const trailFmt = /((?:\\[Cc]\[0\]|\\[})])+)$/.exec(src);
        if (trailFmt && !repairedTarget.endsWith(trailFmt[1])) {
          repairedTarget = `${repairedTarget}${trailFmt[1]}`;
        }
        const requiredTokens = src.match(/\\[VvNnPp]\[\d+\]|\\[Gg](?![A-Za-z])|%\d+|\{[0-9]+\}|%[sd]/g) || [];
        const missingToken = requiredTokens.find((tok) => !repairedTarget.includes(tok));
        if (missingToken) {
          entryErr = `譯文遺失動態變數或佔位控制碼（${missingToken}）：「${src.slice(0, 40)}」`;
          break;
        }
        const srcHasEnd = /(?:^|\n)\s*:end(?:\s|$)/i.test(src);
        const dstHasEnd = /(?:^|\n)\s*:end(?:\s|$)/i.test(repairedTarget);
        if (srcHasEnd !== dstHasEnd) {
          entryErr = `譯文的 :end 閉合標籤與原文不一致：「${src.slice(0, 40)}」`;
          break;
        }
        const prevRec = opts.cache.getRecord(src, opts.targetLang);
        const prevText = prevRec && prevRec.model !== '__FAILED__' ? prevRec.translatedText : '（未譯／無紀錄）';
        cleanEntries.push({ source: src, target: repairedTarget });
        diffLines.push({ type: 'context', oldLine: i + 1, newLine: i + 1, content: `原文: ${src}` });
        diffLines.push({ type: 'remove', oldLine: i + 1, content: `舊譯: ${prevText}` });
        diffLines.push({ type: 'add', newLine: i + 1, content: `新譯: ${repairedTarget}` });
      }

      if (!entryErr && cleanEntries.length === 0) {
        entryErr = 'cache_update 未提供任何詞條';
      }

      validatedHunks.push({
        ...h,
        id: hunkId,
        description: desc,
        entries: cleanEntries,
        valid: !entryErr,
        validation_checks: entryErr ? [] : ['控制碼自動對齊通過', `:end 標籤一致性通過（共 ${cleanEntries.length} 句）`],
        ...(entryErr ? { validation_error: entryErr } : {}),
        diff_lines: diffLines.slice(0, 120),
        affected_summary: `翻譯快取（${cleanEntries.length} 句）${h.repatch_after ? ' ＋ 自動重新寫回' : ''}`,
      });
      continue;
    }

    if (h.type === 'runtime_dict_inject') {
      const rawDict: Record<string, string> = {};
      if (h.dict_entries && typeof h.dict_entries === 'object') {
        for (const [k, v] of Object.entries(h.dict_entries)) {
          if (typeof k === 'string' && typeof v === 'string' && k.trim() && v.trim()) {
            rawDict[k.trim()] = v.trim();
          }
        }
      }
      if (Array.isArray(h.entries)) {
        for (const item of h.entries) {
          if (item?.source?.trim() && item?.target?.trim()) {
            rawDict[item.source.trim()] = item.target.trim();
          }
        }
      }
      const existingDict = loadAgentRuntimeDict(normRoot);
      const diffLines: DiffLine[] = [];
      let lineNo = 1;
      let dictErr = '';

      for (const [src, dst] of Object.entries(rawDict)) {
        if (hasColonScriptDirective(src) || /^:[A-Za-z_]/.test(src)) {
          dictErr = `禁止將腳本指令標籤「${src.slice(0, 32)}」注入選單執行期字典`;
          break;
        }
        const prev = existingDict[src];
        if (prev) {
          diffLines.push({ type: 'remove', oldLine: lineNo, content: `${src} => ${prev}` });
        }
        diffLines.push({ type: 'add', newLine: lineNo, content: `${src} => ${dst}` });
        lineNo++;
      }

      const count = Object.keys(rawDict).length;
      if (!dictErr && count === 0) {
        dictErr = 'runtime_dict_inject 未提供任何有效的日文對照詞條';
      }

      validatedHunks.push({
        ...h,
        id: hunkId,
        description: desc,
        dict_entries: rawDict,
        valid: !dictErr,
        validation_checks: dictErr ? [] : [`執行期攔截字典安全檢查通過（${count} 筆詞條，不改動原外掛檔）`],
        ...(dictErr ? { validation_error: dictErr } : {}),
        diff_lines: diffLines.slice(0, 120),
        affected_summary: `選單與外掛執行期字典（新增／更新 ${count} 筆）`,
      });
      continue;
    }

    validatedHunks.push({
      ...h,
      id: hunkId,
      description: desc,
      valid: false,
      validation_checks: [],
      validation_error: `未知的修補動作類型：${String((h as { type?: unknown }).type)}`,
      diff_lines: [],
      affected_summary: '未知類型',
    });
  }

  return {
    id: `prop_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    created_at: new Date().toISOString(),
    game_dir: normRoot,
    model_used: opts.modelUsed,
    root_cause: String(opts.rootCause || '').trim() || '已完成診斷分析',
    summary: String(opts.summary || '').trim() || 'AI 修復提案',
    severity: opts.severity || 'medium',
    hunks: validatedHunks,
  };
}

// ============================================================================
// Atomic Transaction Snapshots & 1-Click Lossless Rollback
// ============================================================================

function getSnapshotRootDir(gameDir: string): string {
  return path.join(path.resolve(gameDir), REPAIR_SNAPSHOT_DIR_NAME);
}

function getSnapshotIndexPath(gameDir: string): string {
  return path.join(getSnapshotRootDir(gameDir), 'index.json');
}

export function listRepairSnapshots(gameDir: string): RepairSnapshotMeta[] {
  const idxPath = getSnapshotIndexPath(gameDir);
  try {
    if (!fs.existsSync(idxPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
    return Array.isArray(parsed) ? (parsed as RepairSnapshotMeta[]) : [];
  } catch {
    return [];
  }
}

function saveRepairSnapshotsIndex(gameDir: string, list: RepairSnapshotMeta[]): void {
  const idxPath = getSnapshotIndexPath(gameDir);
  const trimmed = list.slice(0, 40);
  writeFileAtomic(idxPath, Buffer.from(JSON.stringify(trimmed, null, 2), 'utf8'));
}

/**
 * Applies selected hunks of a validated `RepairProposal` inside a single atomic snapshot transaction.
 */
export function applyRepairProposal(opts: {
  gameDir: string;
  proposal: RepairProposal;
  selectedHunkIds?: string[];
  cache: TranslationCache;
  targetLang: string;
  repatchGameCallback?: () => void;
}): {
  snapshot: RepairSnapshotMeta;
  applied_count: number;
} {
  const normRoot = path.resolve(opts.gameDir);
  const selectedSet =
    Array.isArray(opts.selectedHunkIds) && opts.selectedHunkIds.length > 0
      ? new Set(opts.selectedHunkIds)
      : null;

  const hunksToApply = opts.proposal.hunks.filter((h) => !selectedSet || selectedSet.has(h.id));
  if (hunksToApply.length === 0) {
    throw new Error('請至少勾選一項要套用的修復內容');
  }

  // Re-validate against current on-disk state right before writing
  const freshChecked = validateRepairProposal({
    gameDir: normRoot,
    cache: opts.cache,
    targetLang: opts.targetLang,
    modelUsed: opts.proposal.model_used,
    rootCause: opts.proposal.root_cause,
    summary: opts.proposal.summary,
    severity: opts.proposal.severity,
    rawHunks: hunksToApply,
  });

  const invalid = freshChecked.hunks.find((h) => !h.valid);
  if (invalid) {
    throw new Error(`套用前語法安全預檢未通過 (${invalid.affected_summary})：${invalid.validation_error}`);
  }

  const snapshotId = `snap_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const snapDir = path.join(getSnapshotRootDir(normRoot), snapshotId);
  const blobsDir = path.join(snapDir, 'files');
  fs.mkdirSync(blobsDir, { recursive: true });

  const fileRecordsMap = new Map<string, SnapshotFileRecord>();
  const cacheRecordsMap = new Map<string, SnapshotCacheRecord>();

  const captureFileBeforeWrite = (absTarget: string) => {
    const resolved = path.resolve(absTarget);
    if (!resolved.startsWith(normRoot + path.sep)) {
      throw new Error('安全沙盒攔截：快照備份目標超出遊戲目錄');
    }
    const rel = path.relative(normRoot, resolved).replace(/\\/g, '/');
    if (fileRecordsMap.has(rel)) return;
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      const blobRel = `${fileRecordsMap.size}_${path.basename(rel)}`;
      fs.copyFileSync(resolved, path.join(blobsDir, blobRel));
      fileRecordsMap.set(rel, {
        rel_path: rel,
        existed: true,
        backup_blob_rel: blobRel,
      });
    } else {
      fileRecordsMap.set(rel, {
        rel_path: rel,
        existed: false,
      });
    }
  };

  const captureCacheBeforeWrite = (source: string) => {
    if (cacheRecordsMap.has(source)) return;
    const prev = opts.cache.getRecord(source, opts.targetLang);
    if (prev) {
      cacheRecordsMap.set(source, {
        source,
        target_lang: opts.targetLang,
        existed: true,
        prev_translated: prev.translatedText,
        prev_model: prev.model,
        prev_fail_reason: prev.failReason,
      });
    } else {
      cacheRecordsMap.set(source, {
        source,
        target_lang: opts.targetLang,
        existed: false,
      });
    }
  };

  let needsFullRepatch = false;
  let needsMenuHookRefresh = false;

  for (const h of freshChecked.hunks) {
    if (h.type === 'file_hunk_patch') {
      const { absPath } = resolveConfinedGameFile(normRoot, String(h.target_file || ''), {
        requireEditableExt: true,
      });
      captureFileBeforeWrite(absPath);
      const decoded = decodeTextBuffer(fs.readFileSync(absPath));
      const applied = applyHunkReplacementInMemory(
        decoded.text,
        String(h.search_block ?? ''),
        String(h.replace_block ?? ''),
        decoded.eol,
      );
      if (!applied.ok || applied.patchedText === undefined) {
        throw new Error(applied.error || '套用區塊失敗');
      }
      writeFileAtomic(absPath, encodeTextBuffer(applied.patchedText, decoded));
      continue;
    }

    if (h.type === 'restore_file_from_backup') {
      const { absPath, relPath } = resolveConfinedGameFile(normRoot, String(h.target_file || ''), {
        requireEditableExt: true,
      });
      const bakAbs = findBackupCounterpart(normRoot, relPath);
      if (!bakAbs) throw new Error(`找不到 ${relPath} 的備份檔`);
      captureFileBeforeWrite(absPath);
      writeFileAtomic(absPath, fs.readFileSync(bakAbs));
      continue;
    }

    if (h.type === 'cache_update') {
      for (const entry of h.entries || []) {
        captureCacheBeforeWrite(entry.source);
        opts.cache.set(entry.source, opts.targetLang, entry.target, 'manual_edit');
      }
      if (h.repatch_after) {
        needsFullRepatch = true;
      } else {
        needsMenuHookRefresh = true;
      }
      continue;
    }

    if (h.type === 'runtime_dict_inject') {
      const dictPath = resolveAgentRuntimeDictPath(normRoot);
      captureFileBeforeWrite(dictPath);
      const merged = {
        ...loadAgentRuntimeDict(normRoot),
        ...(h.dict_entries || {}),
      };
      writeFileAtomic(dictPath, Buffer.from(JSON.stringify(merged, null, 2), 'utf8'));
      for (const [src, dst] of Object.entries(h.dict_entries || {})) {
        captureCacheBeforeWrite(src);
        opts.cache.set(src, opts.targetLang, dst, 'manual_edit');
      }
      needsMenuHookRefresh = true;
      continue;
    }
  }

  opts.cache.flush();

  // Refresh RPG Maker MenuHook plugin dictionary on disk if needed (capturing before write for clean rollback!)
  if (needsMenuHookRefresh && !needsFullRepatch && detectRpgmEngine(normRoot) !== 'Unknown') {
    try {
      const dataDir = findDataDir(normRoot);
      const webRoot = path.dirname(dataDir);
      const pluginFile = path.join(webRoot, 'js', 'plugins', MENU_HOOK_PLUGIN_FILE);
      const pluginsJs = path.join(webRoot, 'js', 'plugins.js');
      captureFileBeforeWrite(pluginFile);
      if (fs.existsSync(pluginsJs)) {
        captureFileBeforeWrite(pluginsJs);
      }
      const pluginSources = extractPluginMenuStrings(normRoot);
      installMenuHookPlugin(normRoot, opts.cache.getAllMap(opts.targetLang), pluginSources);
    } catch {
      // ignore if game has no js/plugins structure
    }
  }

  if (needsFullRepatch && opts.repatchGameCallback) {
    // Capture editable files before callback if any are about to be re-patched?
    // Note: For cache_update + repatch_after, rolling back cache + re-running repatch restores previous translations cleanly.
    opts.repatchGameCallback();
  }

  const snapshotMeta: RepairSnapshotMeta = {
    id: snapshotId,
    created_at: new Date().toISOString(),
    proposal_id: opts.proposal.id,
    summary: opts.proposal.summary,
    root_cause: opts.proposal.root_cause,
    model_used: opts.proposal.model_used,
    applied_hunk_ids: freshChecked.hunks.map((h) => h.id),
    files: Array.from(fileRecordsMap.values()),
    cache_records: Array.from(cacheRecordsMap.values()),
    repatched_game: needsFullRepatch,
  };

  const existingSnapshots = listRepairSnapshots(normRoot);
  saveRepairSnapshotsIndex(normRoot, [snapshotMeta, ...existingSnapshots]);

  return {
    snapshot: snapshotMeta,
    applied_count: freshChecked.hunks.length,
  };
}

/**
 * Rolls back an applied `RepairSnapshotMeta` atomically, restoring exact file bytes and cache entries.
 */
export function rollbackRepairSnapshot(opts: {
  gameDir: string;
  snapshotId: string;
  cache: TranslationCache;
  repatchGameCallback?: () => void;
}): RepairSnapshotMeta {
  const normRoot = path.resolve(opts.gameDir);
  const snapshots = listRepairSnapshots(normRoot);
  const idx = snapshots.findIndex((s) => s.id === opts.snapshotId);
  if (idx < 0) {
    throw new Error(`找不到指定的修復快照 (${opts.snapshotId})`);
  }
  const target = snapshots[idx];
  if (target.rolled_back_at) {
    throw new Error('此修復快照先前已執行過回滾');
  }

  const blobsDir = path.join(getSnapshotRootDir(normRoot), target.id, 'files');

  // 1. Restore all modified files in reverse order
  for (const fileRec of [...target.files].reverse()) {
    const absTarget = path.resolve(normRoot, fileRec.rel_path);
    if (!absTarget.startsWith(normRoot + path.sep)) continue;
    if (fileRec.existed) {
      if (!fileRec.backup_blob_rel) continue;
      const blobAbs = path.join(blobsDir, fileRec.backup_blob_rel);
      if (fs.existsSync(blobAbs)) {
        writeFileAtomic(absTarget, fs.readFileSync(blobAbs));
      }
    } else if (fs.existsSync(absTarget) && fs.statSync(absTarget).isFile()) {
      const base = path.basename(absTarget);
      if (base === AGENT_RUNTIME_DICT_FILENAME || base === MENU_HOOK_PLUGIN_FILE) {
        fs.unlinkSync(absTarget);
      }
    }
  }

  // 2. Restore translation cache records
  for (const cRec of target.cache_records) {
    if (cRec.existed && cRec.prev_translated !== undefined) {
      opts.cache.set(
        cRec.source,
        cRec.target_lang,
        cRec.prev_translated,
        cRec.prev_model || 'manual_edit',
        cRec.prev_fail_reason,
      );
    } else {
      opts.cache.deleteMany([cRec.source], cRec.target_lang);
    }
  }
  opts.cache.flush();

  if (target.repatched_game && opts.repatchGameCallback) {
    opts.repatchGameCallback();
  }

  const updated: RepairSnapshotMeta = {
    ...target,
    rolled_back_at: new Date().toISOString(),
  };
  snapshots[idx] = updated;
  saveRepairSnapshotsIndex(normRoot, snapshots);
  return updated;
}
