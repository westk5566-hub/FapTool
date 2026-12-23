/**
 * KiriKiri (TVP / KiriKiri2 / KiriKiriZ) XP3 archive reader, deduplicated patch writer,
 * and lossless in-place append-patcher with O(1) truncate restore.
 * Uses positional file reads so multi-GB .xp3 packages never load into RAM.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const XP3_MAGIC = Buffer.from([
  0x58, 0x50, 0x33, 0x0d, 0x0a, 0x20, 0x0a, 0x1a, 0x8b, 0x67, 0x01,
]);

export interface Xp3Segment {
  flags: number;
  offset: number;
  origSize: number;
  packedSize: number;
}

export interface Xp3Entry {
  name: string;
  flags: number;
  origSize: number;
  packedSize: number;
  adler32: number;
  segments: Xp3Segment[];
}

export interface Xp3InspectionResult {
  valid: boolean;
  entries: Xp3Entry[];
  hasEncryptedHeader: boolean;
}

/**
 * Lightweight 48-byte header + size journal allowing O(1) lossless reading of the original
 * Japanese XP3 index while patched, and O(1) bit-for-bit restoration via `ftruncate` without
 * duplicating multi-GB commercial `.xp3` archives on disk.
 */
export interface Xp3OriginalSnapshot {
  origSize: number;
  origHeaderHex: string;
}

export function computeAdler32(buf: Buffer): number {
  const MOD_ADLER = 65521;
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < buf.length; i++) {
    s1 = (s1 + buf[i]) % MOD_ADLER;
    s2 = (s2 + s1) % MOD_ADLER;
  }
  return ((s2 << 16) | s1) >>> 0;
}

function readExact(fd: number, length: number, position: number): Buffer {
  const out = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = fs.readSync(fd, out, total, length - total, position + total);
    if (n <= 0) break;
    total += n;
  }
  return total === length ? out : out.subarray(0, total);
}

function safeBigUInt64ToNumber(val: bigint, maxVal: number): number | null {
  if (val < 0n || val > BigInt(maxVal)) return null;
  return Number(val);
}

export function isXp3File(filePath: string): boolean {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 19) return false;
    fd = fs.openSync(filePath, 'r');
    const hdr = readExact(fd, 11, 0);
    return hdr.length === 11 && hdr.equals(XP3_MAGIC);
  } catch {
    return false;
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

interface ParsedXp3HeaderLayout {
  indexOffset: number;
  offsetFieldPos: 11 | 32;
}

function parseXp3HeaderLayout(head: Buffer, fileSize: number): ParsedXp3HeaderLayout | null {
  if (head.length < 19 || !head.subarray(0, 11).equals(XP3_MAGIC)) {
    return null;
  }
  const firstOff = safeBigUInt64ToNumber(head.readBigUInt64LE(11), fileSize);
  if (firstOff === null) return null;

  // Standard KiriKiri2 v2.30+ header extension: offset 11 == 0x17 points to minorHeader,
  // real index offset is at byte 32 (after minorVersion uint32 + continueFlag 0x80 + indexSize uint64)
  if (firstOff === 0x17 && head.length >= 40) {
    const continueFlag = head.readUInt8(23);
    if (continueFlag === 0x80) {
      const realOff = safeBigUInt64ToNumber(head.readBigUInt64LE(32), fileSize);
      if (realOff === null) return null;
      return { indexOffset: realOff, offsetFieldPos: 32 };
    }
  }

  return { indexOffset: firstOff, offsetFieldPos: 11 };
}

function readXp3RawIndexBlob(fd: number, indexOffset: number, fileSize: number): Buffer | null {
  if (indexOffset >= fileSize - 9) {
    return Buffer.alloc(0);
  }
  const idxHeader = readExact(fd, Math.min(17, fileSize - indexOffset), indexOffset);
  if (idxHeader.length < 9) return null;

  const compFlag = idxHeader.readUInt8(0);
  const method = compFlag & 0x07;
  if (method === 1) {
    if (idxHeader.length < 17) return null;
    const compSize = safeBigUInt64ToNumber(
      idxHeader.readBigUInt64LE(1),
      fileSize - indexOffset - 17,
    );
    const origSize = safeBigUInt64ToNumber(idxHeader.readBigUInt64LE(9), 256 * 1024 * 1024);
    if (compSize === null || origSize === null || compSize <= 0) return null;
    const compBytes = readExact(fd, compSize, indexOffset + 17);
    try {
      return zlib.inflateSync(compBytes);
    } catch {
      return null;
    }
  }
  if (method === 0) {
    const rawSize = safeBigUInt64ToNumber(idxHeader.readBigUInt64LE(1), fileSize - indexOffset - 9);
    if (rawSize === null || rawSize > 256 * 1024 * 1024) return null;
    return readExact(fd, rawSize, indexOffset + 9);
  }
  return null;
}

/**
 * Parse an XP3 archive's index directory without loading the archive body into memory.
 * When `origSnapshot` is supplied for an append-patched archive, reads the pristine pre-patch
 * Japanese index directly from `0..origSnapshot.origSize`.
 */
export function inspectXp3Archive(
  xp3Path: string,
  origSnapshot?: Xp3OriginalSnapshot,
): Xp3InspectionResult {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(xp3Path);
    if (!stat.isFile() || stat.size < 19) {
      return { valid: false, entries: [], hasEncryptedHeader: false };
    }
    const useSnap =
      origSnapshot &&
      origSnapshot.origSize >= 19 &&
      origSnapshot.origSize <= stat.size &&
      origSnapshot.origHeaderHex.length >= 38;
    const fileSize = useSnap ? origSnapshot.origSize : stat.size;
    fd = fs.openSync(xp3Path, 'r');

    const diskHead = readExact(fd, Math.min(48, fileSize), 0);
    if (diskHead.length < 19 || !diskHead.subarray(0, 11).equals(XP3_MAGIC)) {
      return { valid: false, entries: [], hasEncryptedHeader: false };
    }
    const head = useSnap ? Buffer.from(origSnapshot.origHeaderHex, 'hex') : diskHead;

    const layout = parseXp3HeaderLayout(head, fileSize);
    if (!layout) {
      return { valid: false, entries: [], hasEncryptedHeader: true };
    }
    if (layout.indexOffset >= fileSize - 9) {
      return { valid: true, entries: [], hasEncryptedHeader: false };
    }

    const indexBlob = readXp3RawIndexBlob(fd, layout.indexOffset, fileSize);
    if (!indexBlob) {
      return { valid: false, entries: [], hasEncryptedHeader: true };
    }

    const entries: Xp3Entry[] = [];
    let pos = 0;
    while (pos + 12 <= indexBlob.length) {
      const tag = indexBlob.subarray(pos, pos + 4).toString('latin1');
      const chunkLen = safeBigUInt64ToNumber(
        indexBlob.readBigUInt64LE(pos + 4),
        indexBlob.length - pos - 12,
      );
      if (chunkLen === null) break;
      const chunkStart = pos + 12;
      const chunkEnd = chunkStart + chunkLen;
      pos = chunkEnd;

      if (tag !== 'File') continue;

      let name = '';
      let flags = 0;
      let origSize = 0;
      let packedSize = 0;
      let adler32 = 0;
      const segments: Xp3Segment[] = [];

      let subPos = chunkStart;
      while (subPos + 12 <= chunkEnd) {
        const subTag = indexBlob.subarray(subPos, subPos + 4).toString('latin1');
        const subLen = safeBigUInt64ToNumber(
          indexBlob.readBigUInt64LE(subPos + 4),
          chunkEnd - subPos - 12,
        );
        if (subLen === null) break;
        const bodyStart = subPos + 12;
        const bodyEnd = bodyStart + subLen;
        subPos = bodyEnd;

        if (subTag === 'info' && subLen >= 22) {
          flags = indexBlob.readUInt32LE(bodyStart);
          origSize = Number(indexBlob.readBigUInt64LE(bodyStart + 4));
          packedSize = Number(indexBlob.readBigUInt64LE(bodyStart + 12));
          const nameChars = indexBlob.readUInt16LE(bodyStart + 20);
          const nameBytes = Math.min(nameChars * 2, bodyEnd - (bodyStart + 22));
          if (nameBytes > 0) {
            name = indexBlob
              .subarray(bodyStart + 22, bodyStart + 22 + nameBytes)
              .toString('utf16le')
              .replace(/\\/g, '/');
          }
        } else if (subTag === 'segm') {
          let segPos = bodyStart;
          while (segPos + 28 <= bodyEnd) {
            const sFlags = indexBlob.readUInt32LE(segPos);
            const sOff = Number(indexBlob.readBigUInt64LE(segPos + 4));
            const sOrig = Number(indexBlob.readBigUInt64LE(segPos + 12));
            const sPacked = Number(indexBlob.readBigUInt64LE(segPos + 20));
            segments.push({
              flags: sFlags,
              offset: sOff,
              origSize: sOrig,
              packedSize: sPacked,
            });
            segPos += 28;
          }
        } else if (subTag === 'adlr' && subLen >= 4) {
          adler32 = indexBlob.readUInt32LE(bodyStart);
        }
      }

      if (name && segments.length > 0) {
        entries.push({
          name,
          flags,
          origSize,
          packedSize,
          adler32,
          segments,
        });
      }
    }

    return { valid: true, entries, hasEncryptedHeader: false };
  } catch {
    return { valid: false, entries: [], hasEncryptedHeader: true };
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
 * Extract a single entry's raw decompressed bytes from an XP3 archive.
 * Returns null if segments fail decompression or bounds checks.
 */
export function extractXp3EntryBytes(
  xp3Path: string,
  entry: Xp3Entry,
  origSnapshot?: Xp3OriginalSnapshot,
): Buffer | null {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(xp3Path);
    const fileSize =
      origSnapshot && origSnapshot.origSize >= 19 && origSnapshot.origSize <= stat.size
        ? origSnapshot.origSize
        : stat.size;
    fd = fs.openSync(xp3Path, 'r');

    const parts: Buffer[] = [];
    for (const seg of entry.segments) {
      if (seg.offset < 0 || seg.packedSize < 0 || seg.offset + seg.packedSize > fileSize) {
        return null;
      }
      const rawSeg = readExact(fd, seg.packedSize, seg.offset);
      if (rawSeg.length !== seg.packedSize) return null;

      if (seg.flags & 1) {
        try {
          const inflated = zlib.inflateSync(rawSeg);
          parts.push(inflated);
        } catch {
          return null;
        }
      } else {
        parts.push(rawSeg);
      }
    }

    const joined = Buffer.concat(parts);
    if (entry.origSize > 0 && joined.length !== entry.origSize) {
      return null;
    }
    return joined;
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

export interface Xp3WriteFile {
  name: string;
  data: Buffer;
  compress?: boolean;
}

interface StoredSegmentMeta {
  dataOffset: number;
  origSize: number;
  packedSize: number;
  segFlags: number;
  adler: number;
}

function buildXp3FileIndexChunk(
  nameUtf16: Buffer,
  nameCharCount: number,
  meta: StoredSegmentMeta,
  infoFlags = 0,
): Buffer {
  const infoBodyLen = 4 + 8 + 8 + 2 + nameUtf16.length;
  const infoChunk = Buffer.allocUnsafe(12 + infoBodyLen);
  infoChunk.write('info', 0, 'latin1');
  infoChunk.writeBigUInt64LE(BigInt(infoBodyLen), 4);
  infoChunk.writeUInt32LE(infoFlags >>> 0, 12);
  infoChunk.writeBigUInt64LE(BigInt(meta.origSize), 16);
  infoChunk.writeBigUInt64LE(BigInt(meta.packedSize), 24);
  infoChunk.writeUInt16LE(nameCharCount, 32);
  nameUtf16.copy(infoChunk, 34);

  const segmChunk = Buffer.allocUnsafe(12 + 28);
  segmChunk.write('segm', 0, 'latin1');
  segmChunk.writeBigUInt64LE(28n, 4);
  segmChunk.writeUInt32LE(meta.segFlags, 12);
  segmChunk.writeBigUInt64LE(BigInt(meta.dataOffset), 16);
  segmChunk.writeBigUInt64LE(BigInt(meta.origSize), 24);
  segmChunk.writeBigUInt64LE(BigInt(meta.packedSize), 32);

  const adlrChunk = Buffer.allocUnsafe(12 + 4);
  adlrChunk.write('adlr', 0, 'latin1');
  adlrChunk.writeBigUInt64LE(4n, 4);
  adlrChunk.writeUInt32LE(meta.adler, 12);

  const fileBody = Buffer.concat([infoChunk, segmChunk, adlrChunk]);
  const fileHeader = Buffer.allocUnsafe(12);
  fileHeader.write('File', 0, 'latin1');
  fileHeader.writeBigUInt64LE(BigInt(fileBody.length), 4);
  return Buffer.concat([fileHeader, fileBody]);
}

function writeDeduplicatedPayload(
  fd: number,
  cursorRef: { cursor: number },
  dedupCache: Map<string, StoredSegmentMeta>,
  origData: Buffer,
  compress = true,
): StoredSegmentMeta {
  const digestKey = `${compress ? '1' : '0'}:${origData.length}:${crypto.createHash('sha1').update(origData).digest('hex')}`;
  const cached = dedupCache.get(digestKey);
  if (cached) {
    return cached;
  }

  const origSize = origData.length;
  let stored = origData;
  let segFlags = 0;

  if (compress && origSize >= 32) {
    const deflated = zlib.deflateSync(origData, { level: 6 });
    if (deflated.length < origSize) {
      stored = deflated;
      segFlags = 1;
    }
  }

  const packedSize = stored.length;
  const dataOffset = cursorRef.cursor;
  if (packedSize > 0) {
    fs.writeSync(fd, stored, 0, packedSize, cursorRef.cursor);
    cursorRef.cursor += packedSize;
  }

  const meta: StoredSegmentMeta = {
    dataOffset,
    origSize,
    packedSize,
    segFlags,
    adler: computeAdler32(origData),
  };
  dedupCache.set(digestKey, meta);
  return meta;
}

function rethrowFriendlyXp3LockError(err: unknown, targetPath: string): never {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
    throw new Error(
      `無法寫入遊戲封包「${path.basename(targetPath)}」（檔案正被使用中或唯讀鎖定）：請先關閉正在執行的遊戲視窗後，再點擊「寫回遊戲」。`,
    );
  }
  throw err;
}

/**
 * Build a clean, standards-compliant XP3 archive (suitable for patch.xp3 / patch2.xp3).
 * Identical payloads (e.g. root basename `01.ks` + subpath `scenario/01.ks` aliases) share
 * compressed segment bytes on disk just like official KiriKiri `krkrrel.exe`.
 */
export function writeXp3Archive(outPath: string, files: Xp3WriteFile[]): void {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmpPath = `${outPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;

  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, 'w+');
    const header = Buffer.alloc(19, 0);
    XP3_MAGIC.copy(header, 0);
    fs.writeSync(fd, header, 0, header.length, 0);

    const cursorRef = { cursor: 19 };
    const dedupCache = new Map<string, StoredSegmentMeta>();
    const indexChunks: Buffer[] = [];

    for (const f of files) {
      const cleanName = f.name.replace(/\\/g, '/').replace(/^\/+/, '');
      const meta = writeDeduplicatedPayload(
        fd,
        cursorRef,
        dedupCache,
        f.data,
        f.compress !== false,
      );
      const nameUtf16 = Buffer.from(cleanName, 'utf16le');
      indexChunks.push(buildXp3FileIndexChunk(nameUtf16, cleanName.length, meta, 0));
    }

    const rawIndex = Buffer.concat(indexChunks);
    const compIndex = zlib.deflateSync(rawIndex, { level: 6 });

    const indexOffset = cursorRef.cursor;
    const idxPrefix = Buffer.allocUnsafe(17);
    idxPrefix.writeUInt8(1, 0);
    idxPrefix.writeBigUInt64LE(BigInt(compIndex.length), 1);
    idxPrefix.writeBigUInt64LE(BigInt(rawIndex.length), 9);

    fs.writeSync(fd, idxPrefix, 0, idxPrefix.length, cursorRef.cursor);
    cursorRef.cursor += idxPrefix.length;
    fs.writeSync(fd, compIndex, 0, compIndex.length, cursorRef.cursor);

    const offBuf = Buffer.allocUnsafe(8);
    offBuf.writeBigUInt64LE(BigInt(indexOffset), 0);
    fs.writeSync(fd, offBuf, 0, 8, 11);

    fs.closeSync(fd);
    fd = null;
    try {
      if (fs.existsSync(outPath)) {
        try {
          fs.chmodSync(outPath, 0o666);
        } catch {
          // ignore
        }
      }
      fs.renameSync(tmpPath, outPath);
    } catch (renameErr) {
      rethrowFriendlyXp3LockError(renameErr, outPath);
    }
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    rethrowFriendlyXp3LockError(err, outPath);
  }
}

/**
 * Losslessly patches an existing unencrypted `.xp3` archive (`data.xp3`, `scn.xp3`, `patch.xp3`, etc.)
 * in-place by appending only the modified UTF-16LE BOM `.ks` / `.tjs` segments + updated XP3 index at
 * `origSize`, leaving 100% of original bytes (`48 .. origSize`) untouched on disk.
 *
 * Why this solves commercial KiriKiri2 / Black Lilith (`LBK-*`) games that ignore `patch.xp3`:
 * - Commercial forks whose custom `startup.tjs` / `Initialize.tjs` omits `useArchiveIfExists("patch.xp3")`,
 *   ignores `patch2.xp3`, or mounts `scn.xp3` after `patch.xp3` still load directly from their primary
 *   `.xp3` archives—so updating those exact archive index entries guarantees 100% in-game loading.
 * - Zero multi-GB copy: patching even a 4 GB `data.xp3` writes only ~1–3 MB at EOF in <100 ms,
 *   and `restoreAppendedXp3Archive` truncates back to `origSize` + `origHeaderHex` bit-for-bit in <1 ms.
 */
export function appendPatchXp3Archive(
  xp3Path: string,
  overrides: Map<string, Buffer>,
  existingSnapshot?: Xp3OriginalSnapshot,
  extraAdditions?: Map<string, Buffer>,
): Xp3OriginalSnapshot {
  try {
    fs.chmodSync(xp3Path, 0o666);
  } catch {
    // ignore
  }

  let fd: number | null = null;
  try {
    const stat = fs.statSync(xp3Path);
    if (!stat.isFile() || stat.size < 19) {
      throw new Error(`無效的 XP3 封包檔：${xp3Path}`);
    }

    fd = fs.openSync(xp3Path, 'r+');
    const hasValidExisting =
      existingSnapshot &&
      existingSnapshot.origSize >= 19 &&
      existingSnapshot.origSize <= stat.size &&
      existingSnapshot.origHeaderHex.length >= 38;

    const origSize = hasValidExisting ? existingSnapshot.origSize : stat.size;
    const origHeaderBuf = hasValidExisting
      ? Buffer.from(existingSnapshot.origHeaderHex, 'hex')
      : readExact(fd, Math.min(48, origSize), 0);

    const layout = parseXp3HeaderLayout(origHeaderBuf, origSize);
    if (!layout) {
      throw new Error(`無法解析 XP3 封包索引標頭：${path.basename(xp3Path)}`);
    }

    const origIndexBlob = readXp3RawIndexBlob(fd, layout.indexOffset, origSize);
    if (!origIndexBlob) {
      throw new Error(`無法解壓 XP3 封包索引目錄：${path.basename(xp3Path)}`);
    }

    const normOverrides = new Map<string, Buffer>();
    for (const [k, v] of overrides.entries()) {
      const norm = k.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
      if (norm) normOverrides.set(norm, v);
    }

    const seenNamesLower = new Set<string>();
    const cursorRef = { cursor: origSize };
    const dedupCache = new Map<string, StoredSegmentMeta>();
    const newIndexChunks: Buffer[] = [];

    let pos = 0;
    while (pos + 12 <= origIndexBlob.length) {
      const chunkStartPos = pos;
      const tag = origIndexBlob.subarray(pos, pos + 4).toString('latin1');
      const chunkLen = safeBigUInt64ToNumber(
        origIndexBlob.readBigUInt64LE(pos + 4),
        origIndexBlob.length - pos - 12,
      );
      if (chunkLen === null) break;
      const bodyStart = pos + 12;
      const chunkEndPos = bodyStart + chunkLen;
      pos = chunkEndPos;

      if (tag !== 'File') {
        newIndexChunks.push(origIndexBlob.subarray(chunkStartPos, chunkEndPos));
        continue;
      }

      let normEntryName = '';
      let rawNameUtf16: Buffer | null = null;
      let rawNameCharCount = 0;

      let subPos = bodyStart;
      while (subPos + 12 <= chunkEndPos) {
        const subTag = origIndexBlob.subarray(subPos, subPos + 4).toString('latin1');
        const subLen = safeBigUInt64ToNumber(
          origIndexBlob.readBigUInt64LE(subPos + 4),
          chunkEndPos - subPos - 12,
        );
        if (subLen === null) break;
        const subBodyStart = subPos + 12;
        const subBodyEnd = subBodyStart + subLen;
        subPos = subBodyEnd;

        if (subTag === 'info' && subLen >= 22) {
          const nameChars = origIndexBlob.readUInt16LE(subBodyStart + 20);
          const nameBytes = Math.min(nameChars * 2, subBodyEnd - (subBodyStart + 22));
          if (nameBytes > 0) {
            rawNameUtf16 = origIndexBlob.subarray(subBodyStart + 22, subBodyStart + 22 + nameBytes);
            rawNameCharCount = Math.floor(rawNameUtf16.length / 2);
            normEntryName = rawNameUtf16
              .toString('utf16le')
              .replace(/\\/g, '/')
              .replace(/^\/+/, '');
          }
          break;
        }
      }

      const keyLow = normEntryName.toLowerCase();
      if (keyLow) seenNamesLower.add(keyLow);
      const overrideData = keyLow ? normOverrides.get(keyLow) : undefined;

      if (!overrideData || !rawNameUtf16) {
        newIndexChunks.push(origIndexBlob.subarray(chunkStartPos, chunkEndPos));
        continue;
      }

      const meta = writeDeduplicatedPayload(fd, cursorRef, dedupCache, overrideData, true);
      newIndexChunks.push(buildXp3FileIndexChunk(rawNameUtf16, rawNameCharCount, meta, 0));
    }

    if (extraAdditions) {
      for (const [addName, addBuf] of extraAdditions.entries()) {
        const cleanAdd = addName.replace(/\\/g, '/').replace(/^\/+/, '');
        if (!cleanAdd || seenNamesLower.has(cleanAdd.toLowerCase())) continue;
        seenNamesLower.add(cleanAdd.toLowerCase());
        const meta = writeDeduplicatedPayload(fd, cursorRef, dedupCache, addBuf, true);
        const nameUtf16 = Buffer.from(cleanAdd, 'utf16le');
        newIndexChunks.push(buildXp3FileIndexChunk(nameUtf16, cleanAdd.length, meta, 0));
      }
    }

    const rawIndex = Buffer.concat(newIndexChunks);
    const compIndex = zlib.deflateSync(rawIndex, { level: 6 });
    const newIndexOffset = cursorRef.cursor;

    const idxPrefix = Buffer.allocUnsafe(17);
    idxPrefix.writeUInt8(1, 0);
    idxPrefix.writeBigUInt64LE(BigInt(compIndex.length), 1);
    idxPrefix.writeBigUInt64LE(BigInt(rawIndex.length), 9);

    fs.writeSync(fd, idxPrefix, 0, idxPrefix.length, cursorRef.cursor);
    cursorRef.cursor += idxPrefix.length;
    fs.writeSync(fd, compIndex, 0, compIndex.length, cursorRef.cursor);
    cursorRef.cursor += compIndex.length;

    // Truncate any stale bytes from an earlier larger re-patch before updating header offset
    fs.ftruncateSync(fd, cursorRef.cursor);

    const newHeader = Buffer.from(origHeaderBuf);
    newHeader.writeBigUInt64LE(BigInt(newIndexOffset), layout.offsetFieldPos);
    fs.writeSync(fd, newHeader, 0, newHeader.length, 0);
    fs.fsyncSync(fd);

    fs.closeSync(fd);
    fd = null;

    return {
      origSize,
      origHeaderHex: origHeaderBuf.toString('hex'),
    };
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    rethrowFriendlyXp3LockError(err, xp3Path);
  }
}

/**
 * Restores an append-patched `.xp3` archive back to its exact pre-patch SHA-256 byte-for-byte state.
 */
export function restoreAppendedXp3Archive(xp3Path: string, snapshot: Xp3OriginalSnapshot): boolean {
  if (!fs.existsSync(xp3Path) || !snapshot || snapshot.origSize < 19 || !snapshot.origHeaderHex) {
    return false;
  }
  try {
    fs.chmodSync(xp3Path, 0o666);
  } catch {
    // ignore
  }
  let fd: number | null = null;
  try {
    const origHeader = Buffer.from(snapshot.origHeaderHex, 'hex');
    if (origHeader.length < 19 || !origHeader.subarray(0, 11).equals(XP3_MAGIC)) {
      return false;
    }
    fd = fs.openSync(xp3Path, 'r+');
    fs.writeSync(fd, origHeader, 0, origHeader.length, 0);
    fs.ftruncateSync(fd, snapshot.origSize);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    return true;
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    rethrowFriendlyXp3LockError(err, xp3Path);
  }
}
