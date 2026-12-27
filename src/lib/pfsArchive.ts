/**
 * Artemis Engine `.pfs` (`pf8` / `pf6` / `pf2`) archive reader and non-destructive
 * sequential patch archive writer (`root.pfs.003`, etc.).
 *
 * Binary specification verified against GARbro (`ArcPFS.cs`) and `pf8` (`0.1.6`):
 *
 *   [0x00 .. 0x03)  magic: "pf8" (SHA-1 XOR encrypted) | "pf6" (unencrypted) | "pf2" (legacy unencrypted)
 *   [0x03 .. 0x07)  uint32 LE index_size (bytes starting at 0x07, covering entries + trailing offset table)
 *   [0x07 .. 0x0B)  uint32 LE index_count (for pf6/pf8; for pf2 count is at 0x0B)
 *   [0x0B .. ...)   index_count file entries:
 *                     uint32 LE name_length
 *                     bytes[name_length] name (UTF-8 or CP932/Shift-JIS, '\'-separated in archive)
 *                     uint32 LE 0 (reserved/padding; 12 bytes in pf2)
 *                     uint32 LE offset (absolute file offset)
 *                     uint32 LE size (payload byte length)
 *   Trailing filesize offset table (inside index_size, required by Artemis C++ loader):
 *                     uint32 LE filesize_count (= index_count + 1)
 *                     uint64 LE filesize_offsets[index_count] (offset of each entry's size field from 0x0F)
 *                     uint64 LE 0 (end marker)
 *                     uint32 LE filesize_count_offset (offset of filesize_count field from 0x07)
 *
 *   pf8 encryption:
 *     key = SHA-1(archive[0x07 .. 0x07 + index_size]) (20 bytes)
 *     Each payload (except unencrypted video extensions `.mp4`, `.flv`) is XOR'd with `key[i % 20]`.
 *
 * Artemis load priority (lowest -> highest):
 *   `root.pfs` < `root.pfs.000` < `root.pfs.001` < `root.pfs.002` < `root.pfs.003` < loose files.
 *
 * Reads ONLY the archive index header and seeks directly to individual entries on demand so
 * multi-gigabyte commercial archives (`root.pfs.001` ~1.3 GB) never exhaust RAM.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type PfsVersion = 'pf9' | 'pf8' | 'pf6' | 'pf5' | 'pf4' | 'pf2';

const PFS_ENCRYPTED_VERSIONS = new Set<PfsVersion>(['pf4', 'pf5', 'pf8', 'pf9']);

export interface PfsEntry {
  /** Normalized POSIX path inside archive (e.g. `script/01_01.ast`). */
  name: string;
  /** Original raw path string stored in the archive (usually `\`-separated). */
  rawName: string;
  offset: number;
  size: number;
  encrypted: boolean;
}

export interface PfsArchiveInfo {
  valid: boolean;
  version: PfsVersion | null;
  indexSize: number;
  entries: PfsEntry[];
  xorKey: Buffer | null;
}

export interface PfsWriteFile {
  /** Archive-relative path (POSIX `/` or Windows `\` accepted; normalized to `\` on write). */
  name: string;
  data: Buffer;
}

export interface MergedPfsEntry {
  archivePath: string;
  entry: PfsEntry;
  xorKey: Buffer | null;
  version: PfsVersion;
}

const PFS_FILENAME_RE = /\.pfs(?:\.(\d{3,4}))?$/i;
const PFS_UNENCRYPTED_EXT_RE = /\.(?:mp4|flv)$/i;
const MAX_SANE_INDEX_SIZE = 128 * 1024 * 1024; // 128 MB cap for malformed files
const MAX_SANE_ENTRY_COUNT = 500_000;

export function isPfsFileName(fileName: string): boolean {
  return PFS_FILENAME_RE.test(path.basename(fileName));
}

export function normalizePfsEntryPath(rawName: string): string {
  return rawName
    .replace(/\0+$/g, '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .trim();
}

export function toPfsArchiveBackslashPath(relPath: string): string {
  return relPath
    .replace(/\0+/g, '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/')
    .split('/')
    .filter(Boolean)
    .join('\\');
}

function decodePfsFileName(bytes: Buffer): string {
  const cleanBytes =
    bytes.length > 0 && bytes[bytes.length - 1] === 0 ? bytes.subarray(0, bytes.length - 1) : bytes;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(cleanBytes);
  } catch {
    try {
      return new TextDecoder('shift_jis').decode(cleanBytes);
    } catch {
      return cleanBytes.toString('utf8');
    }
  }
}

function parsePfsVersionMagic(buf: Buffer): PfsVersion | null {
  if (buf.length < 3 || buf[0] !== 0x70 || buf[1] !== 0x66) return null; // "pf"
  if (buf[2] === 0x39) return 'pf9';
  if (buf[2] === 0x38) return 'pf8';
  if (buf[2] === 0x36) return 'pf6';
  if (buf[2] === 0x35) return 'pf5';
  if (buf[2] === 0x34) return 'pf4';
  if (buf[2] === 0x32) return 'pf2';
  return null;
}

export function isPfsFile(filePath: string): boolean {
  let fd: number | null = null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < 11) return false;
    fd = fs.openSync(filePath, 'r');
    const hdr = Buffer.alloc(3);
    const n = fs.readSync(fd, hdr, 0, 3, 0);
    return n === 3 && parsePfsVersionMagic(hdr) !== null;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

/**
 * Sorts Artemis `.pfs` / `.pfs.NNN` files in ascending mount priority order:
 * `root.pfs` -> `root.pfs.000` -> `root.pfs.001` -> `root.pfs.002` ...
 * Other `*.pfs` archives follow the same base-before-numbered order.
 */
export function sortArtemisPfsFiles(pfsFiles: string[]): string[] {
  const rank = (fullPath: string): { isRoot: number; base: string; hasNum: number; num: number } => {
    const file = path.basename(fullPath).toLowerCase();
    const m = /^(.+\.pfs)(?:\.(\d{3,4}))?$/i.exec(file);
    const base = m ? m[1] : file;
    const isRoot = base === 'root.pfs' ? 0 : 1;
    const hasNum = m && m[2] !== undefined ? 1 : 0;
    const num = m && m[2] !== undefined ? Number.parseInt(m[2], 10) : -1;
    return { isRoot, base, hasNum, num };
  };

  return [...pfsFiles].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    return (
      ra.isRoot - rb.isRoot ||
      ra.base.localeCompare(rb.base) ||
      ra.hasNum - rb.hasNum ||
      ra.num - rb.num
    );
  });
}

/**
 * Chooses the next sequential non-destructive Artemis patch archive filename
 * (e.g. `root.pfs.003` when `root.pfs`..`root.pfs.002` exist, or `root.pfs.000`
 * when only `root.pfs` exists). Reuses FapTool's previously created `.pfs.NNN`
 * when re-patching so repeated patches never leave orphan archives behind.
 */
export function chooseNextArtemisPatchPfsRelName(
  rootDir: string,
  existingPfsFiles: string[],
  previousCreatedFiles?: string[],
): string {
  if (previousCreatedFiles && previousCreatedFiles.length > 0) {
    const prev = previousCreatedFiles.find((rel) => isPfsFileName(rel));
    if (prev) return prev;
  }

  let primaryBase = 'root.pfs';
  const bases = new Set<string>();
  for (const fp of existingPfsFiles) {
    const file = path.basename(fp);
    const m = /^(.+\.pfs)(?:\.\d{3,4})?$/i.exec(file);
    if (m) bases.add(m[1]);
  }
  const rootBase = Array.from(bases).find((b) => b.toLowerCase() === 'root.pfs');
  if (rootBase) {
    primaryBase = rootBase;
  } else if (bases.size > 0) {
    primaryBase = Array.from(bases).sort()[0];
  }

  let maxNum = -1;
  const baseLower = primaryBase.toLowerCase();
  for (const fp of existingPfsFiles) {
    const file = path.basename(fp);
    const m = /^(.+\.pfs)\.(\d{3,4})$/i.exec(file);
    if (m && m[1].toLowerCase() === baseLower) {
      const n = Number.parseInt(m[2], 10);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }

  for (let next = maxNum + 1; next <= 999; next++) {
    const cand = `${primaryBase}.${String(next).padStart(3, '0')}`;
    if (!fs.existsSync(path.join(rootDir, cand))) {
      return cand;
    }
  }
  return `${primaryBase}.999`;
}

/**
 * Inspects an Artemis `.pfs` archive by reading only its header + index region.
 */
export function inspectPfsArchive(filePath: string): PfsArchiveInfo {
  const invalid: PfsArchiveInfo = {
    valid: false,
    version: null,
    indexSize: 0,
    entries: [],
    xorKey: null,
  };

  let fd: number | null = null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < 11) return invalid;
    fd = fs.openSync(filePath, 'r');

    const head = Buffer.alloc(15);
    const headRead = fs.readSync(fd, head, 0, Math.min(15, st.size), 0);
    if (headRead < 11) return invalid;

    const version = parsePfsVersionMagic(head);
    if (!version) return invalid;

    const indexSize = head.readUInt32LE(3);
    if (indexSize < 4 || indexSize > MAX_SANE_INDEX_SIZE || 7 + indexSize > st.size) {
      return invalid;
    }

    const indexBuf = Buffer.alloc(indexSize);
    const idxRead = fs.readSync(fd, indexBuf, 0, indexSize, 7);
    if (idxRead !== indexSize) return invalid;

    const entries: PfsEntry[] = [];

    if (version === 'pf2') {
      if (indexSize < 8) return invalid;
      const count = indexBuf.readUInt32LE(4);
      if (count > MAX_SANE_ENTRY_COUNT) return invalid;
      let cursor = 8;
      for (let i = 0; i < count; i++) {
        if (cursor + 4 > indexSize) return invalid;
        const nameLen = indexBuf.readUInt32LE(cursor);
        cursor += 4;
        if (cursor + nameLen + 20 > indexSize) return invalid;
        const rawName = decodePfsFileName(indexBuf.subarray(cursor, cursor + nameLen));
        cursor += nameLen + 12; // 12 reserved bytes in pf2 (matches GARbro `name_length + 0x10` from name_len field)
        const offset = indexBuf.readUInt32LE(cursor);
        const size = indexBuf.readUInt32LE(cursor + 4);
        cursor += 8;
        if (offset + size > st.size) return invalid;
        const name = normalizePfsEntryPath(rawName);
        if (name) {
          entries.push({ name, rawName, offset, size, encrypted: false });
        }
      }
      return {
        valid: true,
        version: 'pf2',
        indexSize,
        entries,
        xorKey: null,
      };
    }

    // pf4 / pf5 / pf6 / pf8 / pf9
    const isEncryptedVersion = PFS_ENCRYPTED_VERSIONS.has(version);
    const count = indexBuf.readUInt32LE(0);
    if (count > MAX_SANE_ENTRY_COUNT) return invalid;

    let cursor = 4;
    for (let i = 0; i < count; i++) {
      if (cursor + 4 > indexSize) return invalid;
      const nameLen = indexBuf.readUInt32LE(cursor);
      cursor += 4;
      if (cursor + nameLen + 12 > indexSize) return invalid;
      const rawName = decodePfsFileName(indexBuf.subarray(cursor, cursor + nameLen));
      cursor += nameLen + 4; // skip 4 zero bytes
      const offset = indexBuf.readUInt32LE(cursor);
      const size = indexBuf.readUInt32LE(cursor + 4);
      cursor += 8;
      if (offset + size > st.size) return invalid;
      const name = normalizePfsEntryPath(rawName);
      if (name) {
        const encrypted = isEncryptedVersion && !PFS_UNENCRYPTED_EXT_RE.test(name);
        entries.push({ name, rawName, offset, size, encrypted });
      }
    }

    const xorKey = isEncryptedVersion
      ? crypto.createHash('sha1').update(indexBuf).digest()
      : null;

    return {
      valid: true,
      version,
      indexSize,
      entries,
      xorKey,
    };
  } catch {
    return invalid;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Applies XOR encryption/decryption using a 20-byte SHA-1 key in-place on a copy.
 */
export function xorPfsPayload(data: Buffer, key: Buffer): Buffer {
  const out = Buffer.allocUnsafe(data.length);
  const kLen = key.length;
  for (let i = 0; i < data.length; i++) {
    out[i] = data[i] ^ key[i % kLen];
  }
  return out;
}

/**
 * Extracts and decrypts a single file entry from a `.pfs` archive on disk without
 * loading the entire archive into memory.
 */
export function extractPfsEntryBytes(
  filePath: string,
  entry: PfsEntry,
  xorKey: Buffer | null,
): Buffer | null {
  if (entry.size === 0) return Buffer.alloc(0);
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(entry.size);
    const n = fs.readSync(fd, buf, 0, entry.size, entry.offset);
    if (n !== entry.size) return null;
    if (entry.encrypted && xorKey && xorKey.length > 0) {
      return xorPfsPayload(buf, xorKey);
    }
    return buf;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Builds a merged virtual filesystem across ordered Artemis `.pfs` / `.pfs.NNN` archives.
 * Higher-priority archives (e.g. `root.pfs.002`) overwrite lower-priority entries (`root.pfs`).
 */
export function buildMergedArtemisPfsMap(
  pfsFiles: string[],
): {
  merged: Map<string, MergedPfsEntry>;
  detectedVersion: 'pf8' | 'pf6';
  validArchives: string[];
  archiveVersions: PfsVersion[];
  topExtensions: Array<{ ext: string; count: number }>;
} {
  const sorted = sortArtemisPfsFiles(pfsFiles);
  const merged = new Map<string, MergedPfsEntry>();
  const validArchives: string[] = [];
  const versionSet = new Set<PfsVersion>();
  let hasEncrypted = false;
  let hasPf6 = false;

  for (const fp of sorted) {
    const info = inspectPfsArchive(fp);
    if (!info.valid || !info.version) continue;
    validArchives.push(fp);
    versionSet.add(info.version);
    if (PFS_ENCRYPTED_VERSIONS.has(info.version)) hasEncrypted = true;
    if (info.version === 'pf6') hasPf6 = true;
    for (const entry of info.entries) {
      merged.set(entry.name.toLowerCase(), {
        archivePath: fp,
        entry,
        xorKey: info.xorKey,
        version: info.version,
      });
    }
  }

  const extCounts = new Map<string, number>();
  for (const item of merged.values()) {
    const ext = path.extname(item.entry.name).toLowerCase() || '(無副檔名)';
    extCounts.set(ext, (extCounts.get(ext) || 0) + 1);
  }
  const topExtensions = Array.from(extCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 8)
    .map(([ext, count]) => ({ ext, count }));

  return {
    merged,
    detectedVersion: hasEncrypted || !hasPf6 ? 'pf8' : 'pf6',
    validArchives,
    archiveVersions: Array.from(versionSet),
    topExtensions,
  };
}

/**
 * Builds a spec-compliant Artemis `pf8` or `pf6` archive buffer, complete with the
 * trailing filesize offset table expected by the Artemis Engine C++ loader and SHA-1 XOR
 * payload encryption for `pf8`.
 */
export function buildPfsArchiveBuffer(
  files: PfsWriteFile[],
  version: 'pf8' | 'pf6' = 'pf8',
): Buffer {
  // Deduplicate by lowercase archive path (last wins) and sort deterministically
  const dedup = new Map<string, { pf8Path: string; nameBytes: Buffer; data: Buffer }>();
  for (const f of files) {
    const pf8Path = toPfsArchiveBackslashPath(f.name);
    if (!pf8Path) continue;
    dedup.set(pf8Path.toLowerCase(), {
      pf8Path,
      nameBytes: Buffer.from(pf8Path, 'utf8'),
      data: f.data,
    });
  }

  const ordered = Array.from(dedup.values()).sort((a, b) =>
    a.pf8Path.localeCompare(b.pf8Path, 'en'),
  );
  const count = ordered.length;

  let entriesByteLen = 0;
  for (const item of ordered) {
    entriesByteLen += 4 + item.nameBytes.length + 4 + 4 + 4;
  }

  // index_size covers everything starting at 0x07:
  //   index_count (4) + entries + filesize_count (4) + (count + 1) * 8 + filesize_count_offset (4)
  const indexSize = 4 + entriesByteLen + 4 + (count + 1) * 8 + 4;
  const headerTotalLen = 7 + indexSize;
  const header = Buffer.alloc(headerTotalLen);

  // Magic ("pf8" or "pf6") + index_size + index_count
  header.write(version, 0, 'ascii');
  header.writeUInt32LE(indexSize, 3);
  header.writeUInt32LE(count, 7);

  let cursor = 11;
  let dataOffset = headerTotalLen;
  const filesizeOffsets: bigint[] = [];

  for (const item of ordered) {
    header.writeUInt32LE(item.nameBytes.length, cursor);
    cursor += 4;
    item.nameBytes.copy(header, cursor);
    cursor += item.nameBytes.length;
    header.writeUInt32LE(0, cursor); // reserved 4 zero bytes
    cursor += 4;
    header.writeUInt32LE(dataOffset, cursor);
    cursor += 4;
    header.writeUInt32LE(item.data.length, cursor);
    // Offset of this entry's size field relative to 0x0F (verified against pf8-0.1.6/src/writer.rs)
    filesizeOffsets.push(BigInt(cursor - 0x0f));
    cursor += 4;
    dataOffset += item.data.length;
  }

  // Trailing filesize offset table
  const filesizeCountOffset = cursor - 7; // offset from 0x07
  header.writeUInt32LE(count + 1, cursor);
  cursor += 4;
  for (const off of filesizeOffsets) {
    header.writeBigUInt64LE(off, cursor);
    cursor += 8;
  }
  header.writeBigUInt64LE(0n, cursor); // 8-byte zero end marker
  cursor += 8;
  header.writeUInt32LE(filesizeCountOffset, cursor);
  cursor += 4;

  const xorKey =
    version === 'pf8'
      ? crypto.createHash('sha1').update(header.subarray(7, 7 + indexSize)).digest()
      : null;

  const chunks: Buffer[] = [header];
  for (const item of ordered) {
    if (
      version === 'pf8' &&
      xorKey &&
      item.data.length > 0 &&
      !PFS_UNENCRYPTED_EXT_RE.test(item.pf8Path)
    ) {
      chunks.push(xorPfsPayload(item.data, xorKey));
    } else {
      chunks.push(item.data);
    }
  }

  return Buffer.concat(chunks);
}

/**
 * Atomically writes a spec-compliant Artemis `.pfs` patch archive to disk.
 */
export function writePfsArchive(
  outPath: string,
  files: PfsWriteFile[],
  version: 'pf8' | 'pf6' = 'pf8',
): void {
  const buf = buildPfsArchiveBuffer(files, version);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmp = `${outPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, outPath);
}
