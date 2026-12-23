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
import {
  decodeWolfContainer,
  encodeWolfContainer,
  isWolfCommonMagic,
  isWolfDbMagic,
  isWolfGameDatMagic,
  isWolfMapHeader,
  isWolfProtectedDatHeader,
  type DecodedWolfContainer,
  type WolfBinaryFileKind,
} from './wolfCodec';

export const WOLF_BACKUP_DIR_NAME = 'faptool_wolf_backup';
const WOLF_MANIFEST_NAME = 'manifest.json';

const HAS_TRANSLATABLE_CHAR =
  /[A-Za-z\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;
const HAS_JAPANESE_CHAR = /[\u3040-\u30ff\u4e00-\u9fff]/;

const WOLF_ASSET_PATH_RE =
  /(?:\.(?:png|jpe?g|webp|gif|bmp|tga|svg|ogg|mp3|wav|mid|midi|m4a|opus|flac|aac|mp4|webm|wmv|avi|ttf|otf|ttc|woff2?|ico|dll|exe|dat|mps|wolf|wolfx|pak|bin|project|tile|txt|ini|cfg|csv|json|xml|sav)$|^(?:CharaChip|MapChip|Picture|BGM|BGS|SE|ME|BasicData|MapData|SystemFile|Audio|Graphic|Data)[\\/])/i;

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

const WOLF_MAP_MAGIC = Buffer.from('WOLFM', 'ascii');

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
  hasProtectedDatFiles: boolean;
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

export function hasWolfPatchedFiles(gameDir: string): boolean {
  const manifest = readWolfBackupManifest(path.resolve(gameDir));
  return Boolean(manifest && manifest.patchedFiles.length > 0);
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
interface ParsedWolfStringArg {
  lenOffset: number;
  rawByteLen: number;
  text: string;
  detectedEncoding: 'utf8' | 'shift_jis';
  cleanNullTerminated: boolean;
}

interface ParsedWolfCommand {
  cmdId: number;
  intArgs: number[];
  indent: number;
  strArgs: ParsedWolfStringArg[];
  nextOffset: number;
}

function readWolfStringRawAt(
  buf: Buffer,
  offset: number,
  maxBytes = 262144,
): (ParsedWolfStringArg & { nextOffset: number }) | null {
  if (offset < 0 || offset + 4 > buf.length) return null;
  const rawByteLen = buf.readUInt32LE(offset);
  if (rawByteLen === 0) {
    return {
      lenOffset: offset,
      rawByteLen: 0,
      text: '',
      detectedEncoding: 'shift_jis',
      cleanNullTerminated: false,
      nextOffset: offset + 4,
    };
  }
  if (rawByteLen > maxBytes || offset + 4 + rawByteLen > buf.length) return null;
  if (buf[offset + 4 + rawByteLen - 1] !== 0x00) return null;

  const strSlice = buf.subarray(offset + 4, offset + 4 + rawByteLen - 1);
  let hasInteriorNull = false;
  for (let i = 0; i < strSlice.length; i++) {
    if (strSlice[i] === 0x00) {
      hasInteriorNull = true;
      break;
    }
  }
  const effectiveSlice = hasInteriorNull ? strSlice.subarray(0, strSlice.indexOf(0x00)) : strSlice;
  const decoded = decodeWolfStringBytes(effectiveSlice);
  const normalized = decoded.text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return {
    lenOffset: offset,
    rawByteLen,
    text: normalized,
    detectedEncoding: decoded.encoding,
    cleanNullTerminated: !hasInteriorNull,
    nextOffset: offset + 4 + rawByteLen,
  };
}

function trySkipWolfRouteCommands(buf: Buffer, startPos: number, routeCount: number): number | null {
  if (routeCount > 8192) return null;
  let pos = startPos;
  for (let r = 0; r < routeCount; r++) {
    if (pos + 2 > buf.length) return null;
    const argCount = buf[pos + 1];
    if (argCount > 32) return null;
    pos += 2 + argCount * 4;
    if (pos + 2 > buf.length || buf[pos] !== 0x01 || buf[pos + 1] !== 0x00) return null;
    pos += 2;
  }
  return pos;
}

function tryReadWolfCommand(buf: Buffer, offset: number, isV35: boolean): ParsedWolfCommand | null {
  if (offset < 0 || offset + 4 > buf.length) return null;
  const numIntArgs = buf[offset];
  if (numIntArgs > 64) return null;
  const afterInts = offset + 1 + numIntArgs * 4;
  if (afterInts + 3 > buf.length) return null;

  const intArgs: number[] = [];
  for (let k = 0; k < numIntArgs; k++) {
    intArgs.push(buf.readInt32LE(offset + 1 + k * 4));
  }
  const cmdId = numIntArgs >= 1 ? intArgs[0] : 0;
  if (numIntArgs >= 1 && (cmdId < 0 || cmdId > 9999)) return null;

  const indent = buf[afterInts];
  const numStrArgs = buf[afterInts + 1];
  if (indent > 100 || numStrArgs > 32) return null;

  let pos = afterInts + 2;
  const strArgs: ParsedWolfStringArg[] = [];
  for (let s = 0; s < numStrArgs; s++) {
    const str = readWolfStringRawAt(buf, pos, 131072);
    if (!str) return null;
    strArgs.push({
      lenOffset: str.lenOffset,
      rawByteLen: str.rawByteLen,
      text: str.text,
      detectedEncoding: str.detectedEncoding,
      cleanNullTerminated: str.cleanNullTerminated,
    });
    pos = str.nextOffset;
  }

  if (pos >= buf.length) return null;
  const term = buf[pos++];
  if (term === 0x01) {
    if (pos + 9 > buf.length) return null;
    pos += 5; // 5 unknown move-route header bytes
    const routeCount = buf.readUInt32LE(pos);
    pos += 4;
    const afterRoutes = trySkipWolfRouteCommands(buf, pos, routeCount);
    if (afterRoutes === null) return null;
    pos = afterRoutes;
  } else if (term !== 0x00) {
    return null;
  }

  if (isV35) {
    if (pos >= buf.length) return null;
    const unkLen = buf[pos++];
    if (pos + unkLen > buf.length) return null;
    pos += unkLen;
  }

  return { cmdId, intArgs, indent, strArgs, nextOffset: pos };
}

function getWolfMapEventsStartOffset(buf: Buffer): number {
  if (isWolfMapHeader(buf) && buf.length >= 41) {
    const width = buf.readUInt32LE(29);
    const height = buf.readUInt32LE(33);
    if (width > 0 && height > 0 && width <= 4096 && height <= 4096) {
      const tileBytes = width * height * 12;
      if (41 + tileBytes < buf.length) {
        return 41 + tileBytes;
      }
    }
  }
  return 0;
}

function tryParseWolfMapCommandsStructurally(buf: Buffer, isV35: boolean): ParsedWolfCommand[] | null {
  const start = getWolfMapEventsStartOffset(buf);
  if (start <= 0 || start >= buf.length) return null;
  if (buf[start] !== 0x6f && buf[start] !== 0x66) return null;

  const commands: ParsedWolfCommand[] = [];
  let pos = start;

  while (pos < buf.length) {
    const indicator = buf[pos];
    if (indicator === 0x66) {
      // End of map events
      return commands;
    }
    if (indicator !== 0x6f) return null;
    if (pos + 5 > buf.length) return null;
    pos += 5; // 0x6F + uint32 eventId
    const evName = readWolfStringRawAt(buf, pos, 4096);
    if (!evName) return null;
    pos = evName.nextOffset;

    if (pos + 16 > buf.length) return null;
    const pageCount = buf.readUInt32LE(pos + 8);
    if (pageCount > 256) return null;
    pos += 16; // posX (4) + posY (4) + pageCount (4) + unknown (4)

    for (let p = 0; p < pageCount; p++) {
      if (pos + 5 > buf.length || buf[pos] !== 0x79) return null;
      pos += 5; // 0x79 + uint32 unknown1
      const graphic = readWolfStringRawAt(buf, pos, 4096);
      if (!graphic) return null;
      pos = graphic.nextOffset;

      // 4 graphic bytes + 37 condition bytes + 4 movement bytes + 1 option byte = 46 bytes
      if (pos + 50 > buf.length) return null;
      pos += 46;
      const routeCount = buf.readUInt32LE(pos);
      pos += 4;
      const afterPageRoutes = trySkipWolfRouteCommands(buf, pos, routeCount);
      if (afterPageRoutes === null) return null;
      pos = afterPageRoutes;

      if (pos + 4 > buf.length) return null;
      const cmdCount = buf.readUInt32LE(pos);
      pos += 4;
      if (cmdCount > 200000) return null;

      for (let c = 0; c < cmdCount; c++) {
        const cmd = tryReadWolfCommand(buf, pos, isV35);
        if (!cmd) return null;
        commands.push(cmd);
        pos = cmd.nextOffset;
      }

      // Page footer ending with 0x7A:
      // Standard: uint32 commandEnd (4) + shadow/range (3) = 7 bytes + 0x7A,
      // or uint32 commandEnd (4) + WolfString memo + shadow/range (3) + 0x7A.
      if (pos + 8 <= buf.length && buf[pos + 7] === 0x7a) {
        pos += 8;
      } else if (pos + 8 <= buf.length) {
        const maybeMemo = readWolfStringRawAt(buf, pos + 4, 16384);
        if (maybeMemo && maybeMemo.nextOffset + 4 <= buf.length && buf[maybeMemo.nextOffset + 3] === 0x7a) {
          pos = maybeMemo.nextOffset + 4;
        } else {
          return null;
        }
      } else {
        return null;
      }
    }

    if (pos >= buf.length || buf[pos] !== 0x70) return null;
    pos += 1; // 0x70 Event End indicator
  }

  return null;
}

function tryParseWolfCommonEventCommandsStructurally(
  buf: Buffer,
  isV35: boolean,
  protectedNamesOut?: Set<string>,
): ParsedWolfCommand[] | null {
  if (!isWolfCommonMagic(buf) || buf.length < 16) return null;
  const eventsCount = buf.readUInt32LE(11);
  if (eventsCount > 50000) return null;
  if (eventsCount === 0) return [];

  const commands: ParsedWolfCommand[] = [];
  let pos = 15;
  let matchedEvents = 0;
  let lastEventId = -1;

  while (pos + 24 < buf.length && matchedEvents < eventsCount) {
    if (buf[pos] !== 0x8e) {
      pos++;
      continue;
    }

    const evId = buf.readUInt32LE(pos + 1);
    const runCond = buf[pos + 5];
    const numIntParams = buf[pos + 14];
    const numStrParams = buf[pos + 15];
    if (
      evId <= lastEventId ||
      evId >= eventsCount + 256 ||
      runCond > 16 ||
      numIntParams > 20 ||
      numStrParams > 20
    ) {
      pos++;
      continue;
    }

    const evName = readWolfStringRawAt(buf, pos + 16, 2048);
    if (!evName || evName.nextOffset + 4 > buf.length) {
      pos++;
      continue;
    }

    const cmdCount = buf.readUInt32LE(evName.nextOffset);
    if (cmdCount > 250000) {
      pos++;
      continue;
    }

    let cPos = evName.nextOffset + 4;
    const evCmds: ParsedWolfCommand[] = [];
    let ok = true;
    for (let c = 0; c < cmdCount; c++) {
      const cmd = tryReadWolfCommand(buf, cPos, isV35);
      if (!cmd) {
        ok = false;
        break;
      }
      evCmds.push(cmd);
      cPos = cmd.nextOffset;
    }
    if (!ok) {
      pos++;
      continue;
    }

    // Immediately after Command[] in CommonEvent sits a WolfString (description / memo)
    const afterMemo = readWolfStringRawAt(buf, cPos, 65536);
    if (!afterMemo) {
      pos++;
      continue;
    }

    if (evName.text.trim() && protectedNamesOut) {
      protectedNamesOut.add(evName.text);
      protectedNamesOut.add(evName.text.trim());
    }
    commands.push(...evCmds);
    lastEventId = evId;
    matchedEvents++;
    pos = afterMemo.nextOffset;
  }

  return matchedEvents === eventsCount ? commands : null;
}

function collectProtectedStringsFromCommands(commands: ParsedWolfCommand[], out: Set<string>): void {
  for (const cmd of commands) {
    // 112: String Condition, 212: Set Label, 213: Jump Label
    if (cmd.cmdId === 112 || cmd.cmdId === 212 || cmd.cmdId === 213) {
      for (const sa of cmd.strArgs) {
        if (sa.text) {
          out.add(sa.text);
          out.add(sa.text.trim());
        }
      }
    } else if (cmd.cmdId === 300 && cmd.strArgs.length >= 1) {
      // 300: CommonEventByName — strArgs[0] is target Common Event lookup name!
      const targetName = cmd.strArgs[0].text;
      if (targetName) {
        out.add(targetName);
        out.add(targetName.trim());
      }
    }
  }
}

function isLikelyCustomCommonEventDialogueArg(text: string, protectedStrings?: Set<string>): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (protectedStrings && (protectedStrings.has(text) || protectedStrings.has(trimmed))) return false;
  if (!isReasonableWolfText(trimmed) || !HAS_JAPANESE_CHAR.test(trimmed)) return false;
  // Require clear natural-language dialogue/narration markers so short CommonEvent mode flags
  // or dynamic asset name prefixes (e.g. "通常", "右向き", "立ち絵A") are never mutated:
  if (/[「」『』【】《》、。！？…\n]|\\(?:c|f|s|r|cself|cs|self|cdb|udb|sdb|v)\[/i.test(trimmed)) {
    return true;
  }
  if (trimmed.length >= 6 && /[\u3040-\u309f]/.test(trimmed) && !/[_\\/]/.test(trimmed)) {
    return true;
  }
  return false;
}

function extractSpansFromParsedWolfCommands(
  commands: ParsedWolfCommand[],
  protectedStrings?: Set<string>,
): WolfStringSpan[] {
  const spans: WolfStringSpan[] = [];
  const isProtected = (txt: string) =>
    Boolean(protectedStrings && (protectedStrings.has(txt) || protectedStrings.has(txt.trim())));

  for (const cmd of commands) {
    // 1. Command 101: Show Message
    if (cmd.cmdId === 101 && cmd.strArgs.length >= 1) {
      const s0 = cmd.strArgs[0];
      if (s0.cleanNullTerminated && s0.rawByteLen > 0 && isReasonableWolfText(s0.text)) {
        spans.push({
          lenOffset: s0.lenOffset,
          rawByteLen: s0.rawByteLen,
          text: s0.text,
          category: classifyWolfText(s0.text, 'dialogue'),
          detectedEncoding: s0.detectedEncoding,
        });
      }
      continue;
    }

    // 2. Command 102: Show Choices
    if (cmd.cmdId === 102 && cmd.strArgs.length >= 1) {
      const choiceCount =
        cmd.intArgs.length >= 2 && (cmd.intArgs[1] & 0x0f) > 0
          ? Math.min(cmd.strArgs.length, cmd.intArgs[1] & 0x0f)
          : cmd.strArgs.length;
      for (let c = 0; c < choiceCount; c++) {
        const sc = cmd.strArgs[c];
        if (sc.cleanNullTerminated && sc.rawByteLen > 0 && isReasonableWolfText(sc.text)) {
          spans.push({
            lenOffset: sc.lenOffset,
            rawByteLen: sc.rawByteLen,
            text: sc.text,
            category: classifyWolfText(sc.text, 'ui'),
            detectedEncoding: sc.detectedEncoding,
          });
        }
      }
      continue;
    }

    // 3. Command 122: Set String Variable (literal string assignment / append)
    if (cmd.cmdId === 122 && cmd.intArgs.length >= 3 && cmd.strArgs.length >= 1) {
      const opFlags = cmd.intArgs[2];
      const srcMode = (opFlags >> 4) & 0x0f;
      const opKind = opFlags & 0x0f;
      if (srcMode === 0 && opKind >= 0 && opKind <= 2) {
        const s0 = cmd.strArgs[0];
        if (
          s0.cleanNullTerminated &&
          s0.rawByteLen > 0 &&
          !isProtected(s0.text) &&
          isReasonableWolfText(s0.text) &&
          HAS_JAPANESE_CHAR.test(s0.text)
        ) {
          spans.push({
            lenOffset: s0.lenOffset,
            rawByteLen: s0.rawByteLen,
            text: s0.text,
            category: classifyWolfText(s0.text, s0.text.length <= 16 ? 'ui' : 'dialogue'),
            isTermCandidate: s0.text.length >= 2 && s0.text.length <= 16,
            detectedEncoding: s0.detectedEncoding,
          });
        }
      }
      continue;
    }

    // 4. Command 150: Show Picture in Text-Render Mode (`PictureType::text` === 2; also allow 1 if pure non-path JP text)
    if (cmd.cmdId === 150 && cmd.intArgs.length >= 4 && cmd.strArgs.length >= 1) {
      const picType = (cmd.intArgs[1] >> 4) & 0x07;
      if (picType === 2 || picType === 1) {
        const s0 = cmd.strArgs[0];
        const safeNonPath = picType === 2 || !/[./\\]/.test(s0.text);
        if (
          safeNonPath &&
          s0.cleanNullTerminated &&
          s0.rawByteLen > 0 &&
          !isProtected(s0.text) &&
          isReasonableWolfText(s0.text) &&
          HAS_JAPANESE_CHAR.test(s0.text)
        ) {
          spans.push({
            lenOffset: s0.lenOffset,
            rawByteLen: s0.rawByteLen,
            text: s0.text,
            category: classifyWolfText(s0.text, s0.text.length <= 20 ? 'ui' : 'dialogue'),
            detectedEncoding: s0.detectedEncoding,
          });
        }
      }
      continue;
    }

    // 5. Commands 210 (CommonEvent by ID) & 300 (CommonEventByName — skip strArgs[0] event name!)
    //    Captures custom ADV dialogue/message wrapper Common Events widely used in commercial WOLF v3/v3.5 games.
    if ((cmd.cmdId === 210 || cmd.cmdId === 300) && cmd.strArgs.length >= (cmd.cmdId === 300 ? 2 : 1)) {
      const startIdx = cmd.cmdId === 300 ? 1 : 0;
      for (let idx = startIdx; idx < cmd.strArgs.length; idx++) {
        const sa = cmd.strArgs[idx];
        if (
          sa.cleanNullTerminated &&
          sa.rawByteLen > 0 &&
          isLikelyCustomCommonEventDialogueArg(sa.text, protectedStrings)
        ) {
          spans.push({
            lenOffset: sa.lenOffset,
            rawByteLen: sa.rawByteLen,
            text: sa.text,
            category: classifyWolfText(sa.text, 'dialogue'),
            detectedEncoding: sa.detectedEncoding,
          });
        }
      }
    }
  }

  return spans;
}

/**
 * Scans WOLF RPG binary Event Commands inside `.mps` (Map files) and `CommonEvent.dat`.
 * Strictly validates each command's exact binary structure:
 *   [uint8 numIntArgs] [int32 cmdId] [int32 args...] [uint8 indent] [uint8 numStrArgs] [WolfString...] [uint8 moveFlag] [v35Unknown?]
 *
 * Supported commands:
 * - 101: Show Message (dialogue)
 * - 102: Show Choices (verified by `(args[1] & 0x0F) === numStrArgs`)
 * - 122: Set String Variable (strictly literal assignment/append with Japanese/human non-path text)
 * - 150: Show Picture in Text-Render Mode (`PictureType::text` === 2 or legacy synthetic 1)
 * - 210 / 300: Custom Common Event dialogue arguments (protecting 112 StringCondition & 300 target name)
 */
export function scanWolfEventCommandSpans(
  buf: Buffer,
  options: {
    startOffset?: number;
    isV35?: boolean;
    protectedStrings?: Set<string>;
  } = {},
): WolfStringSpan[] {
  const spans: WolfStringSpan[] = [];
  const len = buf.length;
  const isV35 = Boolean(options.isV35);
  const startOffset = Math.max(0, options.startOffset ?? getWolfMapEventsStartOffset(buf));

  const advanceAfterTerminator = (termPos: number): number | null => {
    if (termPos >= len || buf[termPos] !== 0x00) return null;
    if (!isV35) return termPos + 1;
    if (termPos + 1 >= len) return termPos + 1;
    const unkLen = buf[termPos + 1];
    if (termPos + 2 + unkLen > len) return null;
    return termPos + 2 + unkLen;
  };

  // Pre-pass: collect protected branch/label/CommonEventByName target strings if not already supplied
  const protectedSet = new Set<string>(options.protectedStrings || []);
  let pCursor = startOffset;
  while (pCursor + 10 < len) {
    const nInts = buf[pCursor];
    if (nInts >= 1 && nInts <= 16) {
      const after = pCursor + 1 + nInts * 4;
      if (after + 3 <= len) {
        const cid = buf.readInt32LE(pCursor + 1);
        const ind = buf[after];
        const nStrs = buf[after + 1];
        if (ind <= 64 && nStrs >= 1 && nStrs <= 10 && (cid === 112 || cid === 212 || cid === 213 || cid === 300)) {
          let sPos = after + 2;
          const foundStrs: string[] = [];
          let ok = true;
          for (let s = 0; s < nStrs; s++) {
            const st = readWolfStringAt(buf, sPos, 4096);
            if (!st) {
              ok = false;
              break;
            }
            foundStrs.push(st.text);
            sPos = st.nextOffset;
          }
          const nextP = ok ? advanceAfterTerminator(sPos) : null;
          if (nextP !== null) {
            if (cid === 300) {
              if (foundStrs[0]) {
                protectedSet.add(foundStrs[0]);
                protectedSet.add(foundStrs[0].trim());
              }
            } else {
              for (const fsTxt of foundStrs) {
                if (fsTxt) {
                  protectedSet.add(fsTxt);
                  protectedSet.add(fsTxt.trim());
                }
              }
            }
            pCursor = nextP;
            continue;
          }
        }
      }
    }
    pCursor++;
  }

  const isProtected = (txt: string) => protectedSet.has(txt) || protectedSet.has(txt.trim());

  let i = startOffset;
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

    // 1. Command 101: Show Message -> numIntArgs 1..4, numStrArgs === 1
    if (cmdId === 101 && numIntArgs >= 1 && numIntArgs <= 4 && numStrArgs === 1) {
      const strOffset = afterInts + 2;
      const str = readWolfStringAt(buf, strOffset, 16384);
      const nextI = str ? advanceAfterTerminator(str.nextOffset) : null;
      if (str && nextI !== null) {
        if (isReasonableWolfText(str.text)) {
          spans.push({
            lenOffset: strOffset,
            rawByteLen: str.rawByteLen,
            text: str.text,
            category: classifyWolfText(str.text, 'dialogue'),
            detectedEncoding: str.detectedEncoding,
          });
        }
        i = nextI;
        continue;
      }
    }

    // 2. Command 102: Show Choices -> numIntArgs 2..4, (flags & 0x0F) === numStrArgs
    if (cmdId === 102 && numIntArgs >= 2 && numIntArgs <= 4 && numStrArgs >= 1 && numStrArgs <= 12) {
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
        const nextI = ok ? advanceAfterTerminator(pos) : null;
        if (nextI !== null) {
          spans.push(...choiceSpans);
          i = nextI;
          continue;
        }
      }
    }

    // 3. Command 122: Set String Variable (literal string assignment / append)
    if (cmdId === 122 && numIntArgs >= 3 && numIntArgs <= 6 && numStrArgs >= 1 && numStrArgs <= 2) {
      const opFlags = buf.readInt32LE(i + 9);
      const srcMode = (opFlags >> 4) & 0x0f;
      const opKind = opFlags & 0x0f;
      if (srcMode === 0 && opKind >= 0 && opKind <= 2) {
        const pos = afterInts + 2;
        const firstStr = readWolfStringAt(buf, pos, 16384);
        if (firstStr) {
          let endPos = firstStr.nextOffset;
          let validTrail = true;
          for (let s = 1; s < numStrArgs; s++) {
            const extra = readWolfStringAt(buf, endPos, 16384);
            if (!extra) {
              validTrail = false;
              break;
            }
            endPos = extra.nextOffset;
          }
          const nextI = validTrail ? advanceAfterTerminator(endPos) : null;
          if (nextI !== null) {
            if (!isProtected(firstStr.text) && isReasonableWolfText(firstStr.text) && HAS_JAPANESE_CHAR.test(firstStr.text)) {
              spans.push({
                lenOffset: pos,
                rawByteLen: firstStr.rawByteLen,
                text: firstStr.text,
                category: classifyWolfText(firstStr.text, firstStr.text.length <= 16 ? 'ui' : 'dialogue'),
                isTermCandidate: firstStr.text.length >= 2 && firstStr.text.length <= 16,
                detectedEncoding: firstStr.detectedEncoding,
              });
            }
            i = nextI;
            continue;
          }
        }
      }
    }

    // 4. Command 150: Show Picture in Text-Render Mode (`PictureType::text` === 2; also allow 1 for pure non-path JP text)
    if (cmdId === 150 && numIntArgs >= 4 && numIntArgs <= 32 && numStrArgs >= 1 && numStrArgs <= 4) {
      const picFlags = buf.readInt32LE(i + 5);
      const picType = (picFlags >> 4) & 0x07;
      if (picType === 2 || picType === 1) {
        const strOffset = afterInts + 2;
        const firstStr = readWolfStringAt(buf, strOffset, 16384);
        if (firstStr) {
          let endPos = firstStr.nextOffset;
          let validTrail = true;
          for (let s = 1; s < numStrArgs; s++) {
            const extra = readWolfStringAt(buf, endPos, 16384);
            if (!extra) {
              validTrail = false;
              break;
            }
            endPos = extra.nextOffset;
          }
          const nextI = validTrail ? advanceAfterTerminator(endPos) : null;
          const safeNonPath = picType === 2 || !/[./\\]/.test(firstStr.text);
          if (nextI !== null) {
            if (
              safeNonPath &&
              !isProtected(firstStr.text) &&
              isReasonableWolfText(firstStr.text) &&
              HAS_JAPANESE_CHAR.test(firstStr.text)
            ) {
              spans.push({
                lenOffset: strOffset,
                rawByteLen: firstStr.rawByteLen,
                text: firstStr.text,
                category: classifyWolfText(firstStr.text, firstStr.text.length <= 20 ? 'ui' : 'dialogue'),
                detectedEncoding: firstStr.detectedEncoding,
              });
            }
            i = nextI;
            continue;
          }
        }
      }
    }

    // 5. Commands 210 & 300: Custom Common Event dialogue wrappers
    if (
      (cmdId === 210 || cmdId === 300) &&
      numIntArgs >= 3 &&
      numIntArgs <= 16 &&
      numStrArgs >= (cmdId === 300 ? 2 : 1) &&
      numStrArgs <= 10
    ) {
      let pos = afterInts + 2;
      const argSpans: Array<{ lenOffset: number; rawByteLen: number; text: string; enc: 'utf8' | 'shift_jis' }> = [];
      let ok = true;
      for (let s = 0; s < numStrArgs; s++) {
        const str = readWolfStringAt(buf, pos, 16384);
        if (!str) {
          ok = false;
          break;
        }
        argSpans.push({
          lenOffset: pos,
          rawByteLen: str.rawByteLen,
          text: str.text,
          enc: str.detectedEncoding,
        });
        pos = str.nextOffset;
      }
      const nextI = ok ? advanceAfterTerminator(pos) : null;
      if (nextI !== null) {
        const startIdx = cmdId === 300 ? 1 : 0;
        for (let idx = startIdx; idx < argSpans.length; idx++) {
          const sa = argSpans[idx];
          if (isLikelyCustomCommonEventDialogueArg(sa.text, protectedSet)) {
            spans.push({
              lenOffset: sa.lenOffset,
              rawByteLen: sa.rawByteLen,
              text: sa.text,
              category: classifyWolfText(sa.text, 'dialogue'),
              detectedEncoding: sa.enc,
            });
          }
        }
        i = nextI;
        continue;
      }
    }

    i++;
  }

  return spans;
}

/**
 * Parses WOLF RPG Editor Database files (`DataBase.dat`, `CDataBase.dat`, `SysDataBase.dat`)
 * using the exact binary table schema:
 * - Accepts both WOLF v2 (`byte[6] === 0x00`) and WOLF v3 UTF-8 (`byte[6] === 0x55`) headers
 *   after LZ4 decompression (`0xC1` / `0xC4`).
 * - Supports authentic 4-byte `DAT_TYPE_SEPARATOR` (`FE FF FF FF`) + `uint32 unknown1`
 *   (+ optional `unknown2` WolfString when `unknown1 === 0x0001D4C0`), as well as synthetic
 *   5-byte `[0xFE, 0,0,0,0]` unit test fixtures.
 * Returns `null` if the file does not conform strictly to the schema (prevents any corruption).
 */
export function parseWolfDatabaseSpans(buf: Buffer): WolfStringSpan[] | null {
  if (buf.length < 16 || !isWolfDbMagic(buf)) return null;

  let pos = 11; // 10-byte magic + 1-byte version marker (0xC1 uncompressed / 0xC4 after LZ4 decode)
  const typeCount = buf.readUInt32LE(pos);
  pos += 4;
  if (typeCount > 5000) return null;

  const spans: WolfStringSpan[] = [];

  for (let t = 0; t < typeCount; t++) {
    if (pos + 9 > buf.length || buf[pos] !== 0xfe) return null;

    let unknown1 = 0;
    let fieldCount = 0;
    if (
      pos + 12 <= buf.length &&
      buf[pos] === 0xfe &&
      buf[pos + 1] === 0xff &&
      buf[pos + 2] === 0xff &&
      buf[pos + 3] === 0xff
    ) {
      // Authentic WOLF RPG `DAT_TYPE_SEPARATOR` (4 bytes: FE FF FF FF) + uint32 unknown1 + uint32 fieldsSize
      unknown1 = buf.readUInt32LE(pos + 4);
      fieldCount = buf.readUInt32LE(pos + 8);
      pos += 12;
      if (unknown1 === 0x0001d4c0) {
        const extraStr = readWolfStringRawAt(buf, pos, 65536);
        if (!extraStr) return null;
        pos = extraStr.nextOffset;
      }
    } else {
      // Legacy 5-byte `[0xFE, 0,0,0,0]` synthetic fixture compatibility
      unknown1 = buf.readUInt32LE(pos + 1);
      fieldCount = buf.readUInt32LE(pos + 5);
      pos += 9;
    }

    if (fieldCount > 2000 || pos + fieldCount * 4 + 4 > buf.length) return null;

    let numIntFields = 0;
    let numStrFields = 0;
    for (let f = 0; f < fieldCount; f++) {
      const fType = buf.readUInt32LE(pos);
      pos += 4;
      if (fType >= 2000) {
        numStrFields++;
      } else {
        numIntFields++;
      }
    }

    const rowCount = buf.readUInt32LE(pos);
    pos += 4;
    if (rowCount > 200000) return null;

    for (let r = 0; r < rowCount; r++) {
      if (pos + numIntFields * 4 > buf.length) return null;
      pos += numIntFields * 4;

      for (let s = 0; s < numStrFields; s++) {
        const strOffset = pos;
        const str = readWolfStringRawAt(buf, strOffset, 262144);
        if (!str) return null;
        if (
          str.cleanNullTerminated &&
          str.rawByteLen > 0 &&
          isReasonableWolfText(str.text) &&
          HAS_JAPANESE_CHAR.test(str.text)
        ) {
          spans.push({
            lenOffset: strOffset,
            rawByteLen: str.rawByteLen,
            text: str.text,
            category: classifyWolfText(str.text, str.text.length <= 24 ? 'ui' : 'dialogue'),
            isTermCandidate: s === 0 && str.text.length >= 2 && str.text.length <= 20,
            detectedEncoding: str.detectedEncoding,
          });
        }
        pos = str.nextOffset;
      }
    }
  }

  // Strict structural verification: end of types must land right at trailing marker (0..16 bytes)
  if (pos > buf.length || buf.length - pos > 16) return null;
  return spans;
}

/**
 * Extracts the game title span from `Data/BasicData/Game.dat` (if present & structurally valid).
 */
export function parseWolfGameDatTitleSpan(buf: Buffer): WolfStringSpan | null {
  if (buf.length < 28) return null;
  const hasMagic = isWolfGameDatMagic(buf);

  // 1. Exact O(1) structural lookup for authentic WOLF RPG `Game.dat` (verified by `"0000-0000"` at string slot 1)
  if (hasMagic && buf.length >= 32) {
    let pos = 10;
    if (pos + 4 <= buf.length) {
      const unk1Len = buf.readUInt32LE(pos);
      if (unk1Len <= buf.length && pos + 8 + unk1Len <= buf.length) {
        pos += 4 + unk1Len;
        const strCount = buf.readUInt32LE(pos);
        pos += 4;
        if (strCount >= 4 && strCount <= 32) {
          const titleOffset = pos;
          const titleStr = readWolfStringAt(buf, titleOffset, 1024);
          if (titleStr) {
            const magicSlot = readWolfStringRawAt(buf, titleStr.nextOffset, 64);
            if (magicSlot && magicSlot.text.trim() === '0000-0000') {
              const txt = titleStr.text.trim();
              if (txt && HAS_TRANSLATABLE_CHAR.test(txt) && !WOLF_ASSET_PATH_RE.test(txt)) {
                return {
                  lenOffset: titleOffset,
                  rawByteLen: titleStr.rawByteLen,
                  text: titleStr.text,
                  category: 'ui',
                  detectedEncoding: titleStr.detectedEncoding,
                };
              }
            }
          }
        }
      }
    }
  }

  // 2. Fallback bounded scan for non-standard / synthetic Game.dat headers
  const startSearch = hasMagic ? 10 : 0;
  const maxSearch = Math.min(buf.length - 6, 1024);

  for (let off = startSearch; off < maxSearch; off++) {
    const str = readWolfStringAt(buf, off, 256);
    if (!str || str.rawByteLen < 3) continue;
    const txt = str.text.trim();
    if (!txt || txt.length < 2 || txt.length > 100) continue;
    if (txt === '0000-0000') continue;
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

function collectMapMpsFiles(mapDataDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isFile() && /\.mps$/i.test(ent.name)) {
        out.push(full);
      } else if (ent.isDirectory() && depth < 2 && !ent.name.startsWith('.')) {
        walk(full, depth + 1);
      }
    }
  };
  walk(mapDataDir, 0);
  return out.sort();
}

function isDxArchiveFile(filePath: string): boolean {
  try {
    const head = Buffer.alloc(4);
    const fd = fs.openSync(filePath, 'r');
    const n = fs.readSync(fd, head, 0, 4, 0);
    fs.closeSync(fd);
    // Standard DXArchive ("DX") or WolfPro obfuscated archive header alongside GamePro.exe
    return n >= 4 && head[0] === 0x44 && head[1] === 0x58;
  } catch {
    return false;
  }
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

  const hasGameProExe = Boolean(findChildFileCI(root, 'GamePro.exe'));
  const wolfArchives: string[] = [];
  const scanArchiveCandidates = (dir: string) => {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return;
    try {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!ent.isFile()) continue;
        const full = path.join(dir, ent.name);
        if (/\.wolf$/i.test(ent.name)) {
          wolfArchives.push(full);
        } else if (
          hasGameProExe &&
          /^(?:Data|BasicData|MapData)\.(?:pak|bin|dat|data|arc)$/i.test(ent.name) &&
          isDxArchiveFile(full)
        ) {
          wolfArchives.push(full);
        }
      }
    } catch {
      // ignore
    }
  };

  scanArchiveCandidates(root);
  const dataDir = findChildDirCI(root, 'Data') || path.join(root, 'Data');
  if (path.resolve(dataDir) !== root) {
    scanArchiveCandidates(dataDir);
  }

  const basicDataDir = fs.existsSync(dataDir) ? findChildDirCI(dataDir, 'BasicData') : null;
  const mapDataDir = fs.existsSync(dataDir) ? findChildDirCI(dataDir, 'MapData') : null;
  const mapFiles = mapDataDir ? collectMapMpsFiles(mapDataDir) : [];

  const commonEventFile = basicDataDir ? findChildFileCI(basicDataDir, 'CommonEvent.dat') : null;
  const gameDatFile = basicDataDir ? findChildFileCI(basicDataDir, 'Game.dat') : null;
  const dbFiles: string[] = [];
  if (basicDataDir) {
    for (const dbName of ['DataBase.dat', 'CDataBase.dat', 'SysDataBase.dat']) {
      const found = findChildFileCI(basicDataDir, dbName);
      if (found) dbFiles.push(found);
    }
  }

  const readHeaderSlice = (fp: string, maxLen = 48): Buffer => {
    try {
      const head = Buffer.alloc(maxLen);
      const fd = fs.openSync(fp, 'r');
      const n = fs.readSync(fd, head, 0, maxLen, 0);
      fs.closeSync(fd);
      return head.subarray(0, n);
    } catch {
      return Buffer.alloc(0);
    }
  };

  let hasAnyUtf8Header = false;
  let hasProtectedDatFiles = false;
  let hasLz4V3Container = false;

  const checkDatHeader = (fp: string | null, kind: Exclude<WolfBinaryFileKind, 'map'>): boolean => {
    if (!fp) return false;
    const head = readHeaderSlice(fp, 48);
    if (head.length < 10) return false;
    if (isWolfProtectedDatHeader(head, kind)) {
      hasProtectedDatFiles = true;
      if (head[1] === 0x50) hasAnyUtf8Header = true;
      return true;
    }
    if (kind === 'common_event' && isWolfCommonMagic(head)) {
      if (head[6] === 0x55) hasAnyUtf8Header = true;
      if (head.length >= 11 && (head[10] === 0x93 || head[10] === 0xcc)) hasLz4V3Container = true;
      return true;
    }
    if (kind === 'database' && isWolfDbMagic(head)) {
      if (head[6] === 0x55) hasAnyUtf8Header = true;
      if (head.length >= 11 && head[10] === 0xc4) hasLz4V3Container = true;
      return true;
    }
    if (kind === 'game_dat' && isWolfGameDatMagic(head)) {
      if (head[6] === 0x55 || head[9] === 0x55) hasAnyUtf8Header = true;
      return true;
    }
    return false;
  };

  let hasValidMap = false;
  for (const mf of mapFiles.slice(0, 5)) {
    const head = readHeaderSlice(mf, 36);
    if (isWolfMapHeader(head)) {
      hasValidMap = true;
      if (head[16] === 0x55) hasAnyUtf8Header = true;
      if (head.readUInt32LE(20) >= 0x65) hasLz4V3Container = true;
    } else if (head.includes(WOLF_MAP_MAGIC)) {
      hasValidMap = true;
    }
  }

  const hasValidCommon = checkDatHeader(commonEventFile, 'common_event');
  let hasValidDb = false;
  for (const dbf of dbFiles) {
    if (checkDatHeader(dbf, 'database')) hasValidDb = true;
  }
  const hasValidGameDat = checkDatHeader(gameDatFile, 'game_dat');

  // Verify at least one authentic WOLF RPG marker exists
  const hasVerifiedUnpacked =
    hasValidCommon || hasValidDb || hasValidMap || hasValidGameDat || Boolean(commonEventFile) || dbFiles.length > 0;

  if (!hasVerifiedUnpacked && wolfArchives.length === 0) {
    return null;
  }

  // Detect UTF-8 (WOLF v3) vs Shift-JIS (WOLF v2):
  // 1) Explicit WOLF v3 UTF-8 magic flag (`0x55` 'U') or `GamePro.exe` + LZ4 v3.1+ container -> UTF-8 immediately.
  // 2) Otherwise sample decoded strings across maps, CommonEvent.dat, *DataBase.dat, and Game.dat.
  let detectedEncoding: 'utf8' | 'shift_jis' = 'shift_jis';
  if (hasAnyUtf8Header || (hasGameProExe && hasLz4V3Container)) {
    detectedEncoding = 'utf8';
  } else {
    let utf8Votes = 0;
    let sjisVotes = 0;
    const tallySpans = (spans: WolfStringSpan[] | null | undefined) => {
      for (const sp of (spans || []).slice(0, 30)) {
        if (!HAS_JAPANESE_CHAR.test(sp.text)) continue;
        if (sp.detectedEncoding === 'utf8') utf8Votes++;
        else sjisVotes++;
      }
    };

    for (const mf of mapFiles.slice(0, 3)) {
      try {
        const dec = decodeWolfContainer(readOriginalWolfFile(root, mf), 'map');
        if (dec.isUtf8Header) hasAnyUtf8Header = true;
        tallySpans(scanWolfEventCommandSpans(dec.buf, { isV35: dec.isV35CommandFormat }));
      } catch {
        // ignore
      }
    }
    if (commonEventFile) {
      try {
        const dec = decodeWolfContainer(readOriginalWolfFile(root, commonEventFile), 'common_event');
        if (dec.isUtf8Header) hasAnyUtf8Header = true;
        tallySpans(scanWolfEventCommandSpans(dec.buf, { isV35: dec.isV35CommandFormat }));
      } catch {
        // ignore
      }
    }
    if (utf8Votes === 0 && sjisVotes === 0) {
      for (const dbf of dbFiles.slice(0, 2)) {
        try {
          const dec = decodeWolfContainer(readOriginalWolfFile(root, dbf), 'database');
          if (dec.isUtf8Header) hasAnyUtf8Header = true;
          tallySpans(parseWolfDatabaseSpans(dec.buf));
        } catch {
          // ignore
        }
      }
    }
    if (utf8Votes === 0 && sjisVotes === 0 && gameDatFile) {
      try {
        const dec = decodeWolfContainer(readOriginalWolfFile(root, gameDatFile), 'game_dat');
        if (dec.isUtf8Header) hasAnyUtf8Header = true;
        const titleSpan = parseWolfGameDatTitleSpan(dec.buf);
        if (titleSpan) tallySpans([titleSpan]);
      } catch {
        // ignore
      }
    }
    detectedEncoding = hasAnyUtf8Header || utf8Votes > sjisVotes ? 'utf8' : 'shift_jis';
  }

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
    hasProtectedDatFiles,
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
      const dec = decodeWolfContainer(readOriginalWolfFile(info.rootDir, info.gameDatFile), 'game_dat');
      const span = parseWolfGameDatTitleSpan(dec.buf);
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

interface CollectedWolfFileSpans {
  filePath: string;
  kind: WolfBinaryFileKind;
  decoded: DecodedWolfContainer;
  spans: WolfStringSpan[];
}

function collectAllWolfSpans(info: WolfInspection): CollectedWolfFileSpans[] {
  const results: CollectedWolfFileSpans[] = [];
  const globalProtectedStrings = new Set<string>();

  // Decode CommonEvent.dat and Maps first so globalProtectedStrings (112 StringCondition,
  // 212/213 Labels, CommonEvent names, and 300 CommonEventByName targets) protects every file!
  let commonDecoded: DecodedWolfContainer | null = null;
  let commonCommands: ParsedWolfCommand[] | null = null;
  if (info.commonEventFile) {
    try {
      const raw = readOriginalWolfFile(info.rootDir, info.commonEventFile);
      commonDecoded = decodeWolfContainer(raw, 'common_event');
      commonCommands = tryParseWolfCommonEventCommandsStructurally(
        commonDecoded.buf,
        commonDecoded.isV35CommandFormat,
        globalProtectedStrings,
      );
      if (commonCommands) {
        collectProtectedStringsFromCommands(commonCommands, globalProtectedStrings);
      }
    } catch {
      commonDecoded = null;
      commonCommands = null;
    }
  }

  const decodedMaps: Array<{
    filePath: string;
    decoded: DecodedWolfContainer;
    commands: ParsedWolfCommand[] | null;
  }> = [];
  for (const mf of info.mapFiles) {
    try {
      const raw = readOriginalWolfFile(info.rootDir, mf);
      const decoded = decodeWolfContainer(raw, 'map');
      const commands = tryParseWolfMapCommandsStructurally(decoded.buf, decoded.isV35CommandFormat);
      if (commands) {
        collectProtectedStringsFromCommands(commands, globalProtectedStrings);
      }
      decodedMaps.push({ filePath: mf, decoded, commands });
    } catch {
      // ignore unreadable map
    }
  }

  for (const m of decodedMaps) {
    const spans = m.commands
      ? extractSpansFromParsedWolfCommands(m.commands, globalProtectedStrings)
      : scanWolfEventCommandSpans(m.decoded.buf, {
          isV35: m.decoded.isV35CommandFormat,
          protectedStrings: globalProtectedStrings,
        });
    if (spans.length > 0) {
      results.push({
        filePath: m.filePath,
        kind: 'map',
        decoded: m.decoded,
        spans,
      });
    }
  }

  if (info.commonEventFile && commonDecoded) {
    const spans = commonCommands
      ? extractSpansFromParsedWolfCommands(commonCommands, globalProtectedStrings)
      : scanWolfEventCommandSpans(commonDecoded.buf, {
          startOffset: isWolfCommonMagic(commonDecoded.buf) ? 15 : 0,
          isV35: commonDecoded.isV35CommandFormat,
          protectedStrings: globalProtectedStrings,
        });
    if (spans.length > 0 || commonDecoded.wasEncrypted) {
      results.push({
        filePath: info.commonEventFile,
        kind: 'common_event',
        decoded: commonDecoded,
        spans,
      });
    }
  }

  for (const dbf of info.dbFiles) {
    try {
      const raw = readOriginalWolfFile(info.rootDir, dbf);
      const decoded = decodeWolfContainer(raw, 'database');
      const spans = parseWolfDatabaseSpans(decoded.buf) || [];
      if (spans.length > 0 || decoded.wasEncrypted) {
        results.push({
          filePath: dbf,
          kind: 'database',
          decoded,
          spans,
        });
      }
    } catch {
      // ignore
    }
  }

  if (info.gameDatFile) {
    try {
      const raw = readOriginalWolfFile(info.rootDir, info.gameDatFile);
      const decoded = decodeWolfContainer(raw, 'game_dat');
      const titleSpan = parseWolfGameDatTitleSpan(decoded.buf);
      if (titleSpan || decoded.wasEncrypted) {
        results.push({
          filePath: info.gameDatFile,
          kind: 'game_dat',
          decoded,
          spans: titleSpan ? [titleSpan] : [],
        });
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

  const collectedItems = collectAllWolfSpans(info);
  const patchedResults: Array<{ item: CollectedWolfFileSpans; patchedUncompressed: Buffer; replacements: number }> = [];

  for (const item of collectedItems) {
    const res = spliceWolfStringSpans(item.decoded.buf, item.spans, transMap, outEncoding);
    patchedResults.push({
      item,
      patchedUncompressed: res.patched,
      replacements: res.replacements,
    });
  }

  const anyTranslatedWrite = patchedResults.some((r) => r.replacements > 0);
  for (const { item, patchedUncompressed, replacements } of patchedResults) {
    // Write file when strings were translated, OR when patching an encrypted WolfPro BasicData set
    // so all BasicData/*.dat headers remain in a consistent unprotected state for GamePro.exe.
    const shouldWriteUnprotectedPeer = anyTranslatedWrite && item.decoded.wasEncrypted && item.kind !== 'map';
    if (replacements <= 0 && !shouldWriteUnprotectedPeer) continue;

    if (createBackup) {
      backupWolfFileOnce(root, item.filePath, manifest);
    }
    const encodedOnDisk = encodeWolfContainer(
      patchedUncompressed,
      item.decoded,
      item.kind,
      item.decoded.buf.length,
    );
    const tmp = `${item.filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, encodedOnDisk);
    fs.renameSync(tmp, item.filePath);

    filesModified++;
    stringsReplaced += replacements;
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
