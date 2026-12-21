/**
 * WOLF RPG Editor (ウディタ / WolfRPG v2.x & v3.x) detector, binary extractor,
 * term collector, binary patcher, and backup/restore manager.
 *
 * Supported files inside an unpacked WOLF RPG game (`Data/`):
 * - `Data/MapData/Map*.mps`         (Event commands: 101 Show Message, 102 Choices, 122 Literal SetString, 150 Text Picture)
 * - `Data/BasicData/CommonEvent.dat` (Common event commands: 101, 102, 122, 150)
 * - `Data/BasicData/DataBase.dat`    (User DB string fields; skips file-path columns & asset paths)
 * - `Data/BasicData/CDataBase.dat`   (Changeable DB string fields)
 * - `Data/BasicData/SysDataBase.dat` (System DB UI/menu string fields)
 * - `Data/BasicData/Game.dat`        (Game title extraction & optional patching)
 *
 * Also detects packed `Data.wolf` archives and guides the user cleanly when unpacking is needed.
 *
 * Encoding strategy:
 * - WOLF RPG v3 (UTF-8 native): reads & writes UTF-8 directly (100% Traditional Chinese + Japanese compatible).
 * - WOLF RPG v2 (ANSI CP932/CP950): reads Shift-JIS/UTF-8 automatically; writes Big5 (CP950) by default for
 *   Traditional Chinese so Taiwanese/HK Windows runs translated games directly without mojibake, or UTF-8/Shift-JIS
 *   when explicitly requested. Built-in zero-dependency Big5/Shift-JIS encoders derived from Node's ICU `TextDecoder`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { writeWindowsLocaleSupportFiles } from './localeFixer';
import { isR18Text } from './prompts';
import type { EntryCategory, TextEntry } from './rpgmParser';

export const WOLF_BACKUP_DIR_NAME = 'faptool_wolf_backup';
const WOLF_MANIFEST_NAME = 'manifest.json';

const HAS_TRANSLATABLE_CHAR =
  /[A-Za-z\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;
const HAS_JAPANESE_CHAR = /[\u3040-\u30ff\u4e00-\u9fff]/;

const WOLF_ASSET_PATH_RE =
  /(?:\.(?:png|jpe?g|webp|gif|bmp|tga|svg|ogg|mp3|wav|mid|midi|m4a|opus|flac|aac|mp4|webm|wmv|avi|ttf|otf|ttc|woff2?|ico|dll|exe|dat|mps|wolf|project|tile|txt|ini|cfg|csv|json|xml|sav)$|^(?:CharaChip|MapChip|Picture|BGM|BGS|SE|ME|BasicData|MapData|SystemFile|Audio|Graphic|Data)[\\/])/i;

const SKIP_SCAN_DIRS = new Set([
  'node_modules',
  '.git',
  '.playwright-cli',
  '.aistudio',
  'data_backup',
  'www_backup',
  'faptool_adv_backup',
  WOLF_BACKUP_DIR_NAME,
  'assets',
  'covers',
  'dist',
  '__pycache__',
  'save',
  'saves',
  'savedata',
]);

// Magic signatures in WOLF RPG binary files
const WOLF_DB_MAGIC = Buffer.from([0x00, 0x57, 0x00, 0x00, 0x4f, 0x4c, 0x00, 0x46, 0x4d, 0x00]); // \0W\0\0OL\0FM\0
const WOLF_COMMON_MAGIC = Buffer.from([0x00, 0x57, 0x00, 0x00, 0x4f, 0x4c, 0x00, 0x46, 0x43, 0x00]); // \0W\0\0OL\0FC\0
const WOLF_MAP_MAGIC = Buffer.from('WOLFM', 'ascii');
const WOLF_GAME_MAGIC = Buffer.from([0x00, 0x57, 0x00, 0x00, 0x4f, 0x4c, 0x00, 0x46, 0x47, 0x00]); // \0W\0\0OL\0FG\0

export type WolfEncodingMode = 'auto' | 'utf8' | 'big5' | 'shift_jis';

export interface WolfBackupManifest {
  version: number;
  createdFiles: string[];
  patchedFiles: string[];
  archivedWolfFiles?: string[];
}

export interface WolfInspection {
  engine: 'WolfRPG';
  rootDir: string;
  dataDir: string;
  wolfArchives: string[];
  mapFiles: string[];
  commonEventFile: string | null;
  dbFiles: string[];
  gameDatFile: string | null;
  unpackedDataRequired: boolean;
  detectedEncoding: 'utf8' | 'shift_jis';
  wolfVersionHint: 'v3-utf8' | 'v2-ansi';
}

export interface DiscoveredWolfGame {
  name: string;
  path: string;
  engine: 'WolfRPG';
  is_demo: boolean;
}

export interface WolfPatchStats {
  engine: 'WolfRPG';
  files_modified: number;
  strings_replaced: number;
  encoding_used: 'utf8' | 'big5' | 'shift_jis';
  locale_launcher?: string;
  le_config?: string;
}

// ---------------------------------------------------------------------------
// Zero-dependency ICU-backed Legacy CJK Encoders (Big5 CP950 & Shift-JIS CP932)
// ---------------------------------------------------------------------------

let BIG5_ENCODE_MAP: Map<string, Buffer> | null = null;
let SJIS_ENCODE_MAP: Map<string, Buffer> | null = null;

const BIG5_FALLBACK_CHAR_MAP: Record<string, string> = {
  '♥': '★',
  '♡': '☆',
  '♪': '♪',
  '・': '‧',
  '〜': '～',
  '−': '－',
  '―': '—',
  '‥': '…',
  '“': '「',
  '”': '」',
  '‘': '『',
  '’': '』',
  '妳': '你',
};

function getBig5EncodeMap(): Map<string, Buffer> {
  if (BIG5_ENCODE_MAP) return BIG5_ENCODE_MAP;
  const map = new Map<string, Buffer>();
  const dec = new TextDecoder('big5', { fatal: false });
  const pair = Buffer.allocUnsafe(2);
  // Standard Big5 (CP950): lead 0xA1..0xF9 first (standard glyphs take priority), then 0x81..0xA0 / 0xFA..0xFE
  const leadRanges: Array<[number, number]> = [
    [0xa1, 0xf9],
    [0x81, 0xa0],
    [0xfa, 0xfe],
  ];
  for (const [lo, hi] of leadRanges) {
    for (let b1 = lo; b1 <= hi; b1++) {
      pair[0] = b1;
      for (let b2 = 0x40; b2 <= 0xfe; b2++) {
        if (b2 > 0x7e && b2 < 0xa1) continue;
        pair[1] = b2;
        const ch = dec.decode(pair);
        if (ch.length === 1 && ch !== '\ufffd' && !map.has(ch)) {
          map.set(ch, Buffer.from([b1, b2]));
        }
      }
    }
  }
  BIG5_ENCODE_MAP = map;
  return map;
}

function getSjisEncodeMap(): Map<string, Buffer> {
  if (SJIS_ENCODE_MAP) return SJIS_ENCODE_MAP;
  const map = new Map<string, Buffer>();
  const dec = new TextDecoder('shift_jis', { fatal: false });
  // Halfwidth katakana 0xA1..0xDF
  const single = Buffer.allocUnsafe(1);
  for (let b = 0xa1; b <= 0xdf; b++) {
    single[0] = b;
    const ch = dec.decode(single);
    if (ch.length === 1 && ch !== '\ufffd' && !map.has(ch)) {
      map.set(ch, Buffer.from([b]));
    }
  }
  const pair = Buffer.allocUnsafe(2);
  const leadRanges: Array<[number, number]> = [
    [0x81, 0x9f],
    [0xe0, 0xfc],
  ];
  for (const [lo, hi] of leadRanges) {
    for (let b1 = lo; b1 <= hi; b1++) {
      pair[0] = b1;
      for (let b2 = 0x40; b2 <= 0xfc; b2++) {
        if (b2 === 0x7f) continue;
        pair[1] = b2;
        const ch = dec.decode(pair);
        if (ch.length === 1 && ch !== '\ufffd' && !map.has(ch)) {
          map.set(ch, Buffer.from([b1, b2]));
        }
      }
    }
  }
  SJIS_ENCODE_MAP = map;
  return map;
}

export function encodeWolfStringBytes(
  text: string,
  encoding: 'utf8' | 'big5' | 'shift_jis',
): Buffer {
  const normalized = text.replace(/\r?\n/g, '\r\n');
  if (encoding === 'utf8') {
    return Buffer.from(normalized, 'utf8');
  }
  const table = encoding === 'big5' ? getBig5EncodeMap() : getSjisEncodeMap();
  const chunks: Buffer[] = [];
  for (const ch of Array.from(normalized)) {
    const code = ch.charCodeAt(0);
    if (ch.length === 1 && code <= 0x7f) {
      chunks.push(Buffer.from([code]));
      continue;
    }
    const direct = table.get(ch);
    if (direct) {
      chunks.push(direct);
      continue;
    }
    if (encoding === 'big5' && BIG5_FALLBACK_CHAR_MAP[ch]) {
      const fb = table.get(BIG5_FALLBACK_CHAR_MAP[ch]);
      if (fb) {
        chunks.push(fb);
        continue;
      }
    }
    // Fallback to ASCII '?' so binary string never contains invalid null bytes
    chunks.push(Buffer.from([0x3f]));
  }
  return Buffer.concat(chunks);
}

export function decodeWolfStringBytes(
  raw: Buffer,
  preferredEncoding: 'utf8' | 'shift_jis' = 'shift_jis',
): { text: string; encoding: 'utf8' | 'shift_jis' } {
  if (raw.length === 0) return { text: '', encoding: preferredEncoding };

  // Pure ASCII fast path
  let hasHighBit = false;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] >= 0x80) {
      hasHighBit = true;
      break;
    }
  }
  if (!hasHighBit) {
    return { text: raw.toString('ascii'), encoding: preferredEncoding };
  }

  // Try strict UTF-8 first — Shift-JIS multi-byte Japanese sequences almost never pass strict UTF-8!
  try {
    const utf8 = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    if (!utf8.includes('\ufffd')) {
      return { text: utf8, encoding: 'utf8' };
    }
  } catch {
    // Not valid UTF-8 -> Shift-JIS
  }

  try {
    const sjis = new TextDecoder('shift_jis', { fatal: false }).decode(raw);
    return { text: sjis, encoding: 'shift_jis' };
  } catch {
    return { text: raw.toString('utf8'), encoding: 'utf8' };
  }
}

// ---------------------------------------------------------------------------
// Backup Manifest & Path Helpers
// ---------------------------------------------------------------------------

function findChildDirCI(parent: string, name: string): string | null {
  const exact = path.join(parent, name);
  if (fs.existsSync(exact) && fs.statSync(exact).isDirectory()) return exact;
  if (!fs.existsSync(parent)) return null;
  const want = name.toLowerCase();
  try {
    for (const ent of fs.readdirSync(parent, { withFileTypes: true })) {
      if (ent.isDirectory() && ent.name.toLowerCase() === want) {
        return path.join(parent, ent.name);
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function findChildFileCI(parent: string, name: string): string | null {
  const exact = path.join(parent, name);
  if (fs.existsSync(exact) && fs.statSync(exact).isFile()) return exact;
  if (!fs.existsSync(parent)) return null;
  const want = name.toLowerCase();
  try {
    for (const ent of fs.readdirSync(parent, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.toLowerCase() === want) {
        return path.join(parent, ent.name);
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function readWolfBackupManifest(rootDir: string): WolfBackupManifest | null {
  const mPath = path.join(rootDir, WOLF_BACKUP_DIR_NAME, WOLF_MANIFEST_NAME);
  if (!fs.existsSync(mPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(mPath, 'utf8'));
    if (raw && typeof raw === 'object') {
      return {
        version: Number(raw.version || 1),
        createdFiles: Array.isArray(raw.createdFiles) ? raw.createdFiles.map(String) : [],
        patchedFiles: Array.isArray(raw.patchedFiles) ? raw.patchedFiles.map(String) : [],
        archivedWolfFiles: Array.isArray(raw.archivedWolfFiles) ? raw.archivedWolfFiles.map(String) : [],
      };
    }
  } catch {
    // ignore
  }
  return null;
}

function writeWolfBackupManifest(rootDir: string, manifest: WolfBackupManifest): void {
  const bDir = path.join(rootDir, WOLF_BACKUP_DIR_NAME);
  fs.mkdirSync(bDir, { recursive: true });
  const mPath = path.join(bDir, WOLF_MANIFEST_NAME);
  const tmp = `${mPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf8');
  fs.renameSync(tmp, mPath);
}

export function hasWolfBackup(gameDir: string): boolean {
  const root = path.resolve(gameDir);
  return fs.existsSync(path.join(root, WOLF_BACKUP_DIR_NAME, WOLF_MANIFEST_NAME));
}

function readOriginalWolfFile(rootDir: string, filePath: string): Buffer {
  const rel = path.relative(rootDir, filePath).replace(/\\/g, '/');
  const bakFile = path.join(rootDir, WOLF_BACKUP_DIR_NAME, 'files', rel);
  if (fs.existsSync(bakFile) && fs.statSync(bakFile).isFile()) {
    return fs.readFileSync(bakFile);
  }
  return fs.readFileSync(filePath);
}

function backupWolfFileOnce(rootDir: string, filePath: string, manifest: WolfBackupManifest): void {
  const rel = path.relative(rootDir, filePath).replace(/\\/g, '/');
  const bakFile = path.join(rootDir, WOLF_BACKUP_DIR_NAME, 'files', rel);
  if (!fs.existsSync(bakFile)) {
    fs.mkdirSync(path.dirname(bakFile), { recursive: true });
    fs.copyFileSync(filePath, bakFile);
  }
  if (!manifest.patchedFiles.includes(rel)) {
    manifest.patchedFiles.push(rel);
  }
}

// ---------------------------------------------------------------------------
// Text Validation & Classification
// ---------------------------------------------------------------------------

function isReasonableWolfText(text: string): boolean {
  const cleaned = text
    .replace(/\\(?:cself|cs|self|udb|cdb|sdb|sys|font|space|at|ax|ay|c|f|s|v|i)\[[^\]]+\]/gi, '')
    .replace(/\\r\[[^\]]+\]/g, '')
    .replace(/\\(?:E|-|!|\.|<|>|\\|n|r|t)/g, '')
    .trim();
  if (!cleaned) return false;
  if (!HAS_TRANSLATABLE_CHAR.test(cleaned)) return false;
  if (WOLF_ASSET_PATH_RE.test(text.trim()) || WOLF_ASSET_PATH_RE.test(cleaned)) return false;
  if (/^https?:\/\/\S+$/i.test(cleaned)) return false;
  if (/^#[0-9a-f]{3,8}$/i.test(cleaned)) return false;
  // Skip internal pure-ASCII technical identifiers (snake_case / camelCase / path tokens)
  if (/^[A-Za-z0-9_./:-]+$/.test(cleaned) && !/\s/.test(cleaned)) {
    if (cleaned.includes('_') || cleaned.includes('/') || cleaned.includes('\\') || cleaned.includes('.')) {
      return false;
    }
    if (cleaned.length <= 2) return false;
  }
  return true;
}

function classifyWolfText(text: string, hint: EntryCategory): EntryCategory {
  if (isR18Text(text)) return 'r18';
  return hint;
}

// ---------------------------------------------------------------------------
// Binary Span Extraction & Splice Engine (Zero-Corruption Length-Prefixed Strings)
// ---------------------------------------------------------------------------

interface WolfStringSpan {
  /** Byte offset of the 4-byte uint32_le length prefix */
  lenOffset: number;
  /** Original byte length stored in uint32_le (includes trailing 0x00 terminator) */
  rawByteLen: number;
  /** Decoded normalized text (\n line endings) */
  text: string;
  /** Classification hint */
  category: EntryCategory;
  /** Whether this looks like a proper noun / DB name for glossary extraction */
  isTermCandidate?: boolean;
  /** Detected encoding of this string */
  detectedEncoding: 'utf8' | 'shift_jis';
}

function readWolfStringAt(
  buf: Buffer,
  offset: number,
  maxBytes = 16384,
): { text: string; rawByteLen: number; nextOffset: number; detectedEncoding: 'utf8' | 'shift_jis' } | null {
  if (offset < 0 || offset + 4 > buf.length) return null;
  const rawByteLen = buf.readUInt32LE(offset);
  if (rawByteLen === 0) {
    return { text: '', rawByteLen: 0, nextOffset: offset + 4, detectedEncoding: 'shift_jis' };
  }
  if (rawByteLen > maxBytes || offset + 4 + rawByteLen > buf.length) return null;
  // WOLF RPG null-terminated strings end with 0x00 and have no interior NULs
  if (buf[offset + 4 + rawByteLen - 1] !== 0x00) return null;
  const strSlice = buf.subarray(offset + 4, offset + 4 + rawByteLen - 1);
  for (let i = 0; i < strSlice.length; i++) {
    if (strSlice[i] === 0x00) return null;
  }
  const decoded = decodeWolfStringBytes(strSlice);
  const normalized = decoded.text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return {
    text: normalized,
    rawByteLen,
    nextOffset: offset + 4 + rawByteLen,
    detectedEncoding: decoded.encoding,
  };
}

/**
 * Splices translated length-prefixed strings into a WOLF RPG binary buffer.
 * Spans must be non-overlapping and are applied in ascending offset order.
 */
function spliceWolfStringSpans(
  buf: Buffer,
  spans: WolfStringSpan[],
  translations: Map<string, string>,
  outEncoding: 'utf8' | 'big5' | 'shift_jis',
): { patched: Buffer; replacements: number } {
  if (spans.length === 0) return { patched: buf, replacements: 0 };

  const sorted = [...spans].sort((a, b) => a.lenOffset - b.lenOffset);
  const parts: Buffer[] = [];
  let cursor = 0;
  let replacements = 0;

  for (const sp of sorted) {
    if (sp.lenOffset < cursor) continue; // safety guard against any overlap
    const tr = translations.get(sp.text);
    if (!tr || !tr.trim() || tr === sp.text) continue;

    const encodedBody = encodeWolfStringBytes(tr, outEncoding);
    const newLen = encodedBody.length + 1; // +1 for null terminator
    const lenBuf = Buffer.allocUnsafe(4);
    lenBuf.writeUInt32LE(newLen, 0);

    parts.push(buf.subarray(cursor, sp.lenOffset));
    parts.push(lenBuf, encodedBody, Buffer.from([0x00]));
    cursor = sp.lenOffset + 4 + sp.rawByteLen;
    replacements++;
  }

  if (replacements === 0) return { patched: buf, replacements: 0 };
  parts.push(buf.subarray(cursor));
  return { patched: Buffer.concat(parts), replacements };
}

/**
 * Scans WOLF RPG binary Event Commands inside `.mps` (Map files) and `CommonEvent.dat`.
 * Strictly validates each command's exact binary structure:
 *   [uint8 numIntArgs] [int32 cmdId] [int32 args...] [uint8 indent] [uint8 numStrArgs] [WolfString...] [uint8 moveFlag]
 *
 * Supported commands:
 * - 101: Show Message (dialogue)
 * - 102: Show Choices (verified by `(args[1] & 0x0F) === numStrArgs`)
 * - 122: Set String Variable (strictly literal assignment/append with Japanese/human non-path text)
 * - 150: Show Picture in Text-Render Mode (`((args[1] >> 4) & 0x07) === 1`)
 */
export function scanWolfEventCommandSpans(buf: Buffer): WolfStringSpan[] {
  const spans: WolfStringSpan[] = [];
  const len = buf.length;
  let i = 0;

  while (i + 10 < len) {
    const numIntArgs = buf[i];
    if (numIntArgs < 1 || numIntArgs > 32) {
      i++;
      continue;
    }
    const afterInts = i + 1 + numIntArgs * 4;
    if (afterInts + 3 > len) {
      i++;
      continue;
    }

    const cmdId = buf.readInt32LE(i + 1);
    const indent = buf[afterInts];
    const numStrArgs = buf[afterInts + 1];

    if (indent > 64 || numStrArgs < 1 || numStrArgs > 16) {
      i++;
      continue;
    }

    // 1. Command 101: Show Message -> numIntArgs === 1, numStrArgs === 1
    if (cmdId === 101 && numIntArgs === 1 && numStrArgs === 1) {
      const strOffset = afterInts + 2;
      const str = readWolfStringAt(buf, strOffset, 8192);
      if (str && str.nextOffset < len && buf[str.nextOffset] === 0x00) {
        if (isReasonableWolfText(str.text)) {
          spans.push({
            lenOffset: strOffset,
            rawByteLen: str.rawByteLen,
            text: str.text,
            category: classifyWolfText(str.text, 'dialogue'),
            detectedEncoding: str.detectedEncoding,
          });
        }
        i = str.nextOffset + 1;
        continue;
      }
    }

    // 2. Command 102: Show Choices -> numIntArgs === 2, (flags & 0x0F) === numStrArgs
    if (cmdId === 102 && numIntArgs === 2 && numStrArgs >= 1 && numStrArgs <= 12) {
      const flags = buf.readInt32LE(i + 5);
      if ((flags & 0x0f) === numStrArgs) {
        let pos = afterInts + 2;
        const choiceSpans: WolfStringSpan[] = [];
        let ok = true;
        for (let c = 0; c < numStrArgs; c++) {
          const str = readWolfStringAt(buf, pos, 2048);
          if (!str) {
            ok = false;
            break;
          }
          if (isReasonableWolfText(str.text)) {
            choiceSpans.push({
              lenOffset: pos,
              rawByteLen: str.rawByteLen,
              text: str.text,
              category: classifyWolfText(str.text, 'ui'),
              detectedEncoding: str.detectedEncoding,
            });
          }
          pos = str.nextOffset;
        }
        if (ok && pos < len && buf[pos] === 0x00) {
          spans.push(...choiceSpans);
          i = pos + 1;
          continue;
        }
      }
    }

    // 3. Command 122: Set String Variable (literal string assignment / append)
    //    args[1] = targetVarId, args[2] = opFlags (bits 0..3: 0=assign, 1=append; bits 4..7: 0=literal string)
    if (cmdId === 122 && numIntArgs >= 3 && numIntArgs <= 5 && numStrArgs >= 1 && numStrArgs <= 2) {
      const opFlags = buf.readInt32LE(i + 9);
      const srcMode = (opFlags >> 4) & 0x0f;
      const opKind = opFlags & 0x0f;
      if (srcMode === 0 && (opKind === 0 || opKind === 1)) {
        let pos = afterInts + 2;
        const firstStr = readWolfStringAt(buf, pos, 4096);
        if (firstStr) {
          let endPos = firstStr.nextOffset;
          let validTrail = true;
          for (let s = 1; s < numStrArgs; s++) {
            const extra = readWolfStringAt(buf, endPos, 4096);
            if (!extra) {
              validTrail = false;
              break;
            }
            endPos = extra.nextOffset;
          }
          if (validTrail && endPos < len && buf[endPos] === 0x00) {
            // Require Japanese chars for SetString to avoid mutating internal English script tokens
            if (isReasonableWolfText(firstStr.text) && HAS_JAPANESE_CHAR.test(firstStr.text)) {
              spans.push({
                lenOffset: pos,
                rawByteLen: firstStr.rawByteLen,
                text: firstStr.text,
                category: classifyWolfText(firstStr.text, firstStr.text.length <= 16 ? 'ui' : 'dialogue'),
                isTermCandidate: firstStr.text.length >= 2 && firstStr.text.length <= 16,
                detectedEncoding: firstStr.detectedEncoding,
              });
            }
            i = endPos + 1;
            continue;
          }
        }
      }
    }

    // 4. Command 150: Show Picture in Text-Render Mode (`((args[1] >> 4) & 0x07) === 1`)
    if (cmdId === 150 && numIntArgs >= 6 && numIntArgs <= 24 && numStrArgs >= 1 && numStrArgs <= 2) {
      const picFlags = buf.readInt32LE(i + 5);
      const picType = (picFlags >> 4) & 0x07;
      if (picType === 1) {
        const strOffset = afterInts + 2;
        const firstStr = readWolfStringAt(buf, strOffset, 4096);
        if (firstStr) {
          let endPos = firstStr.nextOffset;
          let validTrail = true;
          for (let s = 1; s < numStrArgs; s++) {
            const extra = readWolfStringAt(buf, endPos, 4096);
            if (!extra) {
              validTrail = false;
              break;
            }
            endPos = extra.nextOffset;
          }
          if (validTrail && endPos < len && buf[endPos] === 0x00) {
            if (isReasonableWolfText(firstStr.text) && HAS_JAPANESE_CHAR.test(firstStr.text)) {
              spans.push({
                lenOffset: strOffset,
                rawByteLen: firstStr.rawByteLen,
                text: firstStr.text,
                category: classifyWolfText(firstStr.text, 'ui'),
                detectedEncoding: firstStr.detectedEncoding,
              });
            }
            i = endPos + 1;
            continue;
          }
        }
      }
    }

    i++;
  }

  return spans;
}

/**
 * Parses WOLF RPG Editor Database files (`DataBase.dat`, `CDataBase.dat`, `SysDataBase.dat`)
 * using the exact binary table schema (`0xFE` type headers + `fieldTypeIds >= 2000` string columns).
 * Returns `null` if the file does not conform strictly to the schema (prevents any corruption).
 */
export function parseWolfDatabaseSpans(buf: Buffer): WolfStringSpan[] | null {
  if (buf.length < 16) return null;
  if (!buf.subarray(0, 10).equals(WOLF_DB_MAGIC)) return null;

  let pos = 11; // 10-byte magic + 1-byte header marker (typically 0xC1)
  const typeCount = buf.readUInt32LE(pos);
  pos += 4;
  if (typeCount > 2000) return null;

  const spans: WolfStringSpan[] = [];

  for (let t = 0; t < typeCount; t++) {
    if (pos + 9 > buf.length || buf[pos] !== 0xfe) return null;
    pos += 1; // 0xFE marker
    pos += 4; // type flags / unknown int32
    const fieldCount = buf.readUInt32LE(pos);
    pos += 4;
    if (fieldCount > 1000 || pos + fieldCount * 4 + 4 > buf.length) return null;

    let numIntFields = 0;
    let numStrFields = 0;
    for (let f = 0; f < fieldCount; f++) {
      const fType = buf.readUInt32LE(pos);
      pos += 4;
      if (fType >= 2000 && fType < 3000) {
        numStrFields++;
      } else {
        numIntFields++;
      }
    }

    const rowCount = buf.readUInt32LE(pos);
    pos += 4;
    if (rowCount > 100000) return null;

    for (let r = 0; r < rowCount; r++) {
      if (pos + numIntFields * 4 > buf.length) return null;
      pos += numIntFields * 4;

      for (let s = 0; s < numStrFields; s++) {
        const strOffset = pos;
        const str = readWolfStringAt(buf, strOffset, 8192);
        if (!str) return null;
        if (isReasonableWolfText(str.text) && HAS_JAPANESE_CHAR.test(str.text)) {
          spans.push({
            lenOffset: strOffset,
            rawByteLen: str.rawByteLen,
            text: str.text,
            category: classifyWolfText(str.text, 'ui'),
            isTermCandidate: s === 0 && str.text.length >= 2 && str.text.length <= 20,
            detectedEncoding: str.detectedEncoding,
          });
        }
        pos = str.nextOffset;
      }
    }
  }

  // Strict structural verification: end of types must land right at trailing marker (1..8 bytes)
  if (pos > buf.length || buf.length - pos > 8) return null;
  return spans;
}

/**
 * Extracts the game title span from `Data/BasicData/Game.dat` (if present & structurally valid).
 */
export function parseWolfGameDatTitleSpan(buf: Buffer): WolfStringSpan | null {
  if (buf.length < 32) return null;
  // Standard Game.dat starts with WOLF_GAME_MAGIC (10 bytes), followed by settings & length-prefixed strings
  const hasMagic = buf.subarray(0, 10).equals(WOLF_GAME_MAGIC);
  const startSearch = hasMagic ? 10 : 0;
  const maxSearch = Math.min(buf.length - 6, 512);

  for (let off = startSearch; off < maxSearch; off++) {
    const str = readWolfStringAt(buf, off, 256);
    if (!str || str.rawByteLen < 3) continue;
    const txt = str.text.trim();
    if (!txt || txt.length < 2 || txt.length > 100) continue;
    if (WOLF_ASSET_PATH_RE.test(txt)) continue;
    if (/^(?:MS |ＭＳ |Meiryo|メイリオ|Yu |游|Noto |Hiragino)/i.test(txt)) continue;
    if (HAS_TRANSLATABLE_CHAR.test(txt) && !/[\x00-\x08\x0e-\x1f\ufffd]/.test(txt)) {
      return {
        lenOffset: off,
        rawByteLen: str.rawByteLen,
        text: str.text,
        category: 'ui',
        detectedEncoding: str.detectedEncoding,
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Detection, Inspection, Title Reading & Discovery
// ---------------------------------------------------------------------------

export function isWolfEngine(engine: string | undefined | null): boolean {
  return engine === 'WolfRPG';
}

export function inspectWolfGame(gameDir: string): WolfInspection | null {
  if (!gameDir) return null;
  const root = path.resolve(gameDir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return null;

  // Exclude RPG Maker MV/MZ immediately
  if (
    fs.existsSync(path.join(root, 'data', 'System.json')) ||
    fs.existsSync(path.join(root, 'www', 'data', 'System.json'))
  ) {
    return null;
  }

  const wolfArchives: string[] = [];
  try {
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (ent.isFile() && /\.wolf$/i.test(ent.name)) {
        wolfArchives.push(path.join(root, ent.name));
      }
    }
  } catch {
    // ignore
  }

  const dataDir = findChildDirCI(root, 'Data') || path.join(root, 'Data');
  if (fs.existsSync(dataDir) && fs.statSync(dataDir).isDirectory()) {
    try {
      for (const ent of fs.readdirSync(dataDir, { withFileTypes: true })) {
        if (ent.isFile() && /\.wolf$/i.test(ent.name)) {
          wolfArchives.push(path.join(dataDir, ent.name));
        }
      }
    } catch {
      // ignore
    }
  }

  const basicDataDir = fs.existsSync(dataDir) ? findChildDirCI(dataDir, 'BasicData') : null;
  const mapDataDir = fs.existsSync(dataDir) ? findChildDirCI(dataDir, 'MapData') : null;

  const mapFiles: string[] = [];
  if (mapDataDir) {
    try {
      for (const ent of fs.readdirSync(mapDataDir, { withFileTypes: true })) {
        if (ent.isFile() && /\.mps$/i.test(ent.name)) {
          mapFiles.push(path.join(mapDataDir, ent.name));
        }
      }
      mapFiles.sort();
    } catch {
      // ignore
    }
  }

  const commonEventFile = basicDataDir ? findChildFileCI(basicDataDir, 'CommonEvent.dat') : null;
  const gameDatFile = basicDataDir ? findChildFileCI(basicDataDir, 'Game.dat') : null;
  const dbFiles: string[] = [];
  if (basicDataDir) {
    for (const dbName of ['DataBase.dat', 'CDataBase.dat', 'SysDataBase.dat']) {
      const found = findChildFileCI(basicDataDir, dbName);
      if (found) dbFiles.push(found);
    }
  }

  // Verify at least one authentic WOLF RPG marker exists
  const hasVerifiedUnpacked =
    Boolean(commonEventFile) ||
    dbFiles.length > 0 ||
    mapFiles.some((mf) => {
      try {
        const head = Buffer.alloc(32);
        const fd = fs.openSync(mf, 'r');
        const n = fs.readSync(fd, head, 0, 32, 0);
        fs.closeSync(fd);
        return head.subarray(0, n).includes(WOLF_MAP_MAGIC);
      } catch {
        return false;
      }
    }) ||
    Boolean(
      gameDatFile &&
        (() => {
          try {
            const head = Buffer.alloc(16);
            const fd = fs.openSync(gameDatFile, 'r');
            const n = fs.readSync(fd, head, 0, 16, 0);
            fs.closeSync(fd);
            return n >= 10 && head.subarray(0, 10).equals(WOLF_GAME_MAGIC);
          } catch {
            return false;
          }
        })(),
    );

  if (!hasVerifiedUnpacked && wolfArchives.length === 0) {
    return null;
  }

  // Detect UTF-8 (WOLF v3) vs Shift-JIS (WOLF v2) by sampling parsed strings
  let utf8Votes = 0;
  let sjisVotes = 0;
  const sampleFiles = [...mapFiles.slice(0, 3), ...(commonEventFile ? [commonEventFile] : [])];
  for (const sf of sampleFiles) {
    try {
      const buf = readOriginalWolfFile(root, sf);
      const spans = scanWolfEventCommandSpans(buf);
      for (const sp of spans.slice(0, 30)) {
        if (!HAS_JAPANESE_CHAR.test(sp.text)) continue;
        if (sp.detectedEncoding === 'utf8') utf8Votes++;
        else sjisVotes++;
      }
    } catch {
      // ignore
    }
  }
  if (utf8Votes === 0 && sjisVotes === 0) {
    for (const dbf of dbFiles.slice(0, 2)) {
      try {
        const spans = parseWolfDatabaseSpans(readOriginalWolfFile(root, dbf));
        for (const sp of (spans || []).slice(0, 30)) {
          if (!HAS_JAPANESE_CHAR.test(sp.text)) continue;
          if (sp.detectedEncoding === 'utf8') utf8Votes++;
          else sjisVotes++;
        }
      } catch {
        // ignore
      }
    }
  }

  const detectedEncoding: 'utf8' | 'shift_jis' = utf8Votes > sjisVotes ? 'utf8' : 'shift_jis';

  return {
    engine: 'WolfRPG',
    rootDir: root,
    dataDir: fs.existsSync(dataDir) ? dataDir : root,
    wolfArchives,
    mapFiles,
    commonEventFile,
    dbFiles,
    gameDatFile,
    unpackedDataRequired: !hasVerifiedUnpacked && wolfArchives.length > 0,
    detectedEncoding,
    wolfVersionHint: detectedEncoding === 'utf8' ? 'v3-utf8' : 'v2-ansi',
  };
}

export function isWolfGameDir(gameDir: string): boolean {
  return inspectWolfGame(gameDir) !== null;
}

export function readWolfGameTitle(gameDir: string): string {
  const info = inspectWolfGame(gameDir);
  if (!info) return path.basename(path.resolve(gameDir));
  if (info.gameDatFile) {
    try {
      const span = parseWolfGameDatTitleSpan(readOriginalWolfFile(info.rootDir, info.gameDatFile));
      if (span && span.text.trim()) return span.text.trim();
    } catch {
      // fallback to folder name
    }
  }
  return path.basename(info.rootDir);
}

export function discoverWolfGames(
  rootDirs: string[],
  maxDepth = 3,
  skipDirs: string[] = [],
): DiscoveredWolfGame[] {
  const skipSet = new Set(skipDirs.map((d) => path.resolve(d)));
  const found: DiscoveredWolfGame[] = [];
  const seen = new Set<string>();

  for (const rawRoot of rootDirs) {
    if (!rawRoot || !fs.existsSync(rawRoot)) continue;
    const queue: Array<{ dir: string; depth: number }> = [{ dir: path.resolve(rawRoot), depth: 0 }];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (seen.has(cur.dir) || skipSet.has(cur.dir)) continue;
      seen.add(cur.dir);

      const inspected = inspectWolfGame(cur.dir);
      if (inspected) {
        found.push({
          name: readWolfGameTitle(cur.dir),
          path: cur.dir,
          engine: 'WolfRPG',
          is_demo: false,
        });
        continue;
      }

      if (cur.depth >= maxDepth) continue;
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(cur.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        if (ent.name.startsWith('.') || SKIP_SCAN_DIRS.has(ent.name)) continue;
        queue.push({ dir: path.join(cur.dir, ent.name), depth: cur.depth + 1 });
      }
    }
  }

  return found.sort((a, b) => a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------
// Unified Extract, Term Extraction, Patch, Restore & Patch ZIP Collector
// ---------------------------------------------------------------------------

function collectAllWolfSpans(info: WolfInspection): Array<{ filePath: string; buf: Buffer; spans: WolfStringSpan[] }> {
  const results: Array<{ filePath: string; buf: Buffer; spans: WolfStringSpan[] }> = [];

  for (const mf of info.mapFiles) {
    try {
      const buf = readOriginalWolfFile(info.rootDir, mf);
      const spans = scanWolfEventCommandSpans(buf);
      if (spans.length > 0) results.push({ filePath: mf, buf, spans });
    } catch {
      // ignore unreadable map
    }
  }

  if (info.commonEventFile) {
    try {
      const buf = readOriginalWolfFile(info.rootDir, info.commonEventFile);
      if (buf.length >= 10 && buf.subarray(0, 10).equals(WOLF_COMMON_MAGIC)) {
        const spans = scanWolfEventCommandSpans(buf);
        if (spans.length > 0) results.push({ filePath: info.commonEventFile, buf, spans });
      } else {
        const spans = scanWolfEventCommandSpans(buf);
        if (spans.length > 0) results.push({ filePath: info.commonEventFile, buf, spans });
      }
    } catch {
      // ignore
    }
  }

  for (const dbf of info.dbFiles) {
    try {
      const buf = readOriginalWolfFile(info.rootDir, dbf);
      const spans = parseWolfDatabaseSpans(buf);
      if (spans && spans.length > 0) {
        results.push({ filePath: dbf, buf, spans });
      }
    } catch {
      // ignore
    }
  }

  if (info.gameDatFile) {
    try {
      const buf = readOriginalWolfFile(info.rootDir, info.gameDatFile);
      const titleSpan = parseWolfGameDatTitleSpan(buf);
      if (titleSpan) {
        results.push({ filePath: info.gameDatFile, buf, spans: [titleSpan] });
      }
    } catch {
      // ignore
    }
  }

  return results;
}

export function extractWolfEntries(gameDir: string): TextEntry[] {
  const info = inspectWolfGame(gameDir);
  if (!info) {
    throw new Error(`找不到支援的 WOLF RPG Editor 遊戲目錄：${gameDir}`);
  }
  const seen = new Set<string>();
  const entries: TextEntry[] = [];

  for (const item of collectAllWolfSpans(info)) {
    for (const sp of item.spans) {
      if (!sp.text || seen.has(sp.text)) continue;
      seen.add(sp.text);
      entries.push({
        text: sp.text,
        category: sp.category,
        engineMode: 'wolf',
      });
    }
  }

  return entries;
}

export function extractWolfTerms(gameDir: string, limit = 300): string[] {
  const info = inspectWolfGame(gameDir);
  if (!info) return [];
  const counts = new Map<string, number>();

  for (const item of collectAllWolfSpans(info)) {
    for (const sp of item.spans) {
      if (!sp.isTermCandidate) continue;
      const clean = sp.text.trim();
      if (!clean || clean.length < 2 || clean.length > 20 || /[。！？「」『』\n]/.test(clean)) continue;
      counts.set(clean, (counts.get(clean) ?? 0) + 1);
    }
  }

  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([k]) => k);
}

export function patchWolfGame(
  gameDir: string,
  translations: Record<string, string>,
  options: {
    createBackup?: boolean;
    encodingMode?: WolfEncodingMode;
    targetLang?: string;
    managedLeProcPath?: string;
  } = {},
): WolfPatchStats {
  const info = inspectWolfGame(gameDir);
  if (!info) {
    throw new Error(`找不到支援的 WOLF RPG Editor 遊戲目錄：${gameDir}`);
  }
  if (info.unpackedDataRequired) {
    throw new Error('此 WOLF RPG 遊戲尚未解包 Data.wolf，請先點擊「掃描」或「一鍵自動解包」完成解包後再寫回');
  }

  const createBackup = options.createBackup !== false;
  const root = info.rootDir;
  const transMap = new Map<string, string>(Object.entries(translations));

  const mode = options.encodingMode ?? 'auto';
  const targetLang = String(options.targetLang || '繁體中文');
  const outEncoding: 'utf8' | 'big5' | 'shift_jis' =
    mode === 'auto'
      ? info.detectedEncoding === 'utf8'
        ? 'utf8'
        : /繁體|正體|zh-tw|zh-hk/i.test(targetLang)
          ? 'big5'
          : 'utf8'
      : mode;

  const existingManifest = readWolfBackupManifest(root);
  const manifest: WolfBackupManifest = existingManifest ?? {
    version: 1,
    createdFiles: [],
    patchedFiles: [],
  };

  let filesModified = 0;
  let stringsReplaced = 0;

  for (const item of collectAllWolfSpans(info)) {
    const res = spliceWolfStringSpans(item.buf, item.spans, transMap, outEncoding);
    if (res.replacements <= 0) continue;

    if (createBackup) {
      backupWolfFileOnce(root, item.filePath, manifest);
    }
    const tmp = `${item.filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, res.patched);
    fs.renameSync(tmp, item.filePath);

    filesModified++;
    stringsReplaced += res.replacements;
  }

  // Also generate optional Windows Locale Emulator helper for Japanese-filename WOLF games
  const localeFiles = writeWindowsLocaleSupportFiles(root, {
    managedLeProcPath: options.managedLeProcPath,
  });
  for (const rel of localeFiles.createdFiles) {
    if (!manifest.createdFiles.includes(rel)) {
      manifest.createdFiles.push(rel);
    }
  }

  if (createBackup && (filesModified > 0 || manifest.createdFiles.length > 0 || manifest.patchedFiles.length > 0)) {
    writeWolfBackupManifest(root, manifest);
  }

  return {
    engine: 'WolfRPG',
    files_modified: filesModified,
    strings_replaced: stringsReplaced,
    encoding_used: outEncoding,
    ...(localeFiles.launcherBatRel ? { locale_launcher: localeFiles.launcherBatRel } : {}),
    ...(localeFiles.leConfigRel ? { le_config: localeFiles.leConfigRel } : {}),
  };
}

export function restoreWolfGame(gameDir: string): {
  ok: boolean;
  files_restored: number;
  removed_files: number;
} {
  const root = path.resolve(gameDir);
  const manifest = readWolfBackupManifest(root);
  if (!manifest) {
    return { ok: false, files_restored: 0, removed_files: 0 };
  }

  let filesRestored = 0;
  let removedFiles = 0;
  const bakFilesDir = path.join(root, WOLF_BACKUP_DIR_NAME, 'files');

  const isInside = (baseDir: string, targetPath: string): boolean => {
    const relPath = path.relative(baseDir, targetPath);
    return relPath !== '' && !relPath.startsWith('..') && !path.isAbsolute(relPath);
  };

  for (const rel of manifest.patchedFiles) {
    const srcBak = path.resolve(bakFilesDir, rel);
    const dstGame = path.resolve(root, rel);
    if (!isInside(bakFilesDir, srcBak) || !isInside(root, dstGame)) continue;
    if (fs.existsSync(srcBak) && fs.statSync(srcBak).isFile()) {
      fs.mkdirSync(path.dirname(dstGame), { recursive: true });
      fs.copyFileSync(srcBak, dstGame);
      filesRestored++;
    }
  }

  for (const rel of manifest.createdFiles) {
    const createdPath = path.resolve(root, rel);
    if (!isInside(root, createdPath)) continue;
    if (fs.existsSync(createdPath) && fs.statSync(createdPath).isFile()) {
      fs.unlinkSync(createdPath);
      removedFiles++;
    }
  }

  // Restore any original .wolf archive files moved aside during automatic unpacking
  const bakArchivesDir = path.join(root, WOLF_BACKUP_DIR_NAME, 'archives');
  for (const rel of manifest.archivedWolfFiles || []) {
    const srcArchive = path.resolve(bakArchivesDir, rel);
    const dstArchive = path.resolve(root, rel);
    if (!isInside(bakArchivesDir, srcArchive) || !isInside(root, dstArchive)) continue;
    if (fs.existsSync(srcArchive) && fs.statSync(srcArchive).isFile()) {
      fs.mkdirSync(path.dirname(dstArchive), { recursive: true });
      fs.renameSync(srcArchive, dstArchive);
      filesRestored++;
    }
  }

  try {
    fs.rmSync(path.join(root, WOLF_BACKUP_DIR_NAME), { recursive: true, force: true });
  } catch {
    // ignore
  }

  return {
    ok: true,
    files_restored: filesRestored,
    removed_files: removedFiles,
  };
}

export function collectWolfPatchFilesForZip(gameDir: string): Array<{ relPath: string; filePath: string }> {
  const root = path.resolve(gameDir);
  const manifest = readWolfBackupManifest(root);
  const out: Array<{ relPath: string; filePath: string }> = [];
  const seen = new Set<string>();

  if (manifest) {
    for (const rel of [...manifest.createdFiles, ...manifest.patchedFiles]) {
      const cleanRel = rel.replace(/\\/g, '/');
      const full = path.join(root, cleanRel);
      if (!seen.has(cleanRel) && fs.existsSync(full) && fs.statSync(full).isFile()) {
        seen.add(cleanRel);
        out.push({ relPath: cleanRel, filePath: full });
      }
    }
  }

  return out;
}
