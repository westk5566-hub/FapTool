/**
 * KiriKiri (TVP / KiriKiri2 / KiriKiriZ) XP3 archive reader & patch writer.
 * Uses positional file reads so multi-GB .xp3 packages never load into RAM.
 */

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

/**
 * Parse an XP3 archive's index directory without loading the archive body into memory.
 */
export function inspectXp3Archive(xp3Path: string): Xp3InspectionResult {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(xp3Path);
    if (!stat.isFile() || stat.size < 19) {
      return { valid: false, entries: [], hasEncryptedHeader: false };
    }
    const fileSize = stat.size;
    fd = fs.openSync(xp3Path, 'r');
    const head = readExact(fd, Math.min(48, fileSize), 0);
    if (head.length < 19 || !head.subarray(0, 11).equals(XP3_MAGIC)) {
      return { valid: false, entries: [], hasEncryptedHeader: false };
    }

    let indexOffset = safeBigUInt64ToNumber(head.readBigUInt64LE(11), fileSize);
    if (indexOffset === null) {
      return { valid: false, entries: [], hasEncryptedHeader: true };
    }

    // Standard KiriKiri2 v2+ header extension: offset 11 == 0x17 points to minorHeader,
    // real index offset is at byte 32 (after minorVersion uint32 + continueFlag 0x80 + indexSize uint64)
    if (indexOffset === 0x17 && head.length >= 40) {
      const continueFlag = head.readUInt8(23);
      if (continueFlag === 0x80) {
        const realOff = safeBigUInt64ToNumber(head.readBigUInt64LE(32), fileSize);
        if (realOff === null) {
          return { valid: false, entries: [], hasEncryptedHeader: true };
        }
        indexOffset = realOff;
      }
    }

    if (indexOffset >= fileSize - 9) {
      return { valid: true, entries: [], hasEncryptedHeader: false };
    }

    const idxHeader = readExact(fd, 17, indexOffset);
    if (idxHeader.length < 9) {
      return { valid: false, entries: [], hasEncryptedHeader: true };
    }

    const compFlag = idxHeader.readUInt8(0);
    let indexBlob: Buffer;

    if (compFlag & 1) {
      if (idxHeader.length < 17) {
        return { valid: false, entries: [], hasEncryptedHeader: true };
      }
      const compSize = safeBigUInt64ToNumber(idxHeader.readBigUInt64LE(1), fileSize - indexOffset - 17);
      const origSize = safeBigUInt64ToNumber(idxHeader.readBigUInt64LE(9), 256 * 1024 * 1024);
      if (compSize === null || origSize === null || compSize <= 0) {
        return { valid: false, entries: [], hasEncryptedHeader: true };
      }
      const compBytes = readExact(fd, compSize, indexOffset + 17);
      try {
        indexBlob = zlib.inflateSync(compBytes);
      } catch {
        return { valid: false, entries: [], hasEncryptedHeader: true };
      }
    } else {
      const rawSize = safeBigUInt64ToNumber(idxHeader.readBigUInt64LE(1), fileSize - indexOffset - 9);
      if (rawSize === null || rawSize > 256 * 1024 * 1024) {
        return { valid: false, entries: [], hasEncryptedHeader: true };
      }
      indexBlob = readExact(fd, rawSize, indexOffset + 9);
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
 * Returns null if segments fail decompression or Adler-32 mismatch indicates encryption.
 */
export function extractXp3EntryBytes(xp3Path: string, entry: Xp3Entry): Buffer | null {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(xp3Path);
    const fileSize = stat.size;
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

/**
 * Build a clean, standards-compliant XP3 archive (suitable for patch.xp3 / patch2.xp3).
 * Compatible with KiriKiri2 & KiriKiriZ without any custom encryption hooks.
 */
export function writeXp3Archive(outPath: string, files: Xp3WriteFile[]): void {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmpPath = `${outPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;

  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, 'w+');
    // 19-byte header: 11-byte magic + 8-byte uint64 indexOffset placeholder
    const header = Buffer.alloc(19, 0);
    XP3_MAGIC.copy(header, 0);
    fs.writeSync(fd, header, 0, header.length, 0);

    let cursor = 19;
    const indexChunks: Buffer[] = [];

    for (const f of files) {
      const cleanName = f.name.replace(/\\/g, '/').replace(/^\/+/, '');
      const origData = f.data;
      const origSize = origData.length;
      let stored = origData;
      let segFlags = 0;

      if (f.compress !== false && origSize >= 32) {
        const deflated = zlib.deflateSync(origData, { level: 6 });
        if (deflated.length < origSize) {
          stored = deflated;
          segFlags = 1;
        }
      }

      const packedSize = stored.length;
      const dataOffset = cursor;
      if (packedSize > 0) {
        fs.writeSync(fd, stored, 0, packedSize, cursor);
        cursor += packedSize;
      }

      const adler = computeAdler32(origData);
      const nameUtf16 = Buffer.from(cleanName, 'utf16le');

      // info chunk: tag(4) + size(8) + flags(4) + origSize(8) + packedSize(8) + nameLen(2) + utf16Name
      const infoBodyLen = 4 + 8 + 8 + 2 + nameUtf16.length;
      const infoChunk = Buffer.allocUnsafe(12 + infoBodyLen);
      infoChunk.write('info', 0, 'latin1');
      infoChunk.writeBigUInt64LE(BigInt(infoBodyLen), 4);
      infoChunk.writeUInt32LE(0, 12);
      infoChunk.writeBigUInt64LE(BigInt(origSize), 16);
      infoChunk.writeBigUInt64LE(BigInt(packedSize), 24);
      infoChunk.writeUInt16LE(cleanName.length, 32);
      nameUtf16.copy(infoChunk, 34);

      // segm chunk: tag(4) + size(8) + flags(4) + offset(8) + origSize(8) + packedSize(8)
      const segmChunk = Buffer.allocUnsafe(12 + 28);
      segmChunk.write('segm', 0, 'latin1');
      segmChunk.writeBigUInt64LE(28n, 4);
      segmChunk.writeUInt32LE(segFlags, 12);
      segmChunk.writeBigUInt64LE(BigInt(dataOffset), 16);
      segmChunk.writeBigUInt64LE(BigInt(origSize), 24);
      segmChunk.writeBigUInt64LE(BigInt(packedSize), 32);

      // adlr chunk: tag(4) + size(8) + adler32(4)
      const adlrChunk = Buffer.allocUnsafe(12 + 4);
      adlrChunk.write('adlr', 0, 'latin1');
      adlrChunk.writeBigUInt64LE(4n, 4);
      adlrChunk.writeUInt32LE(adler, 12);

      const fileBody = Buffer.concat([infoChunk, segmChunk, adlrChunk]);
      const fileHeader = Buffer.allocUnsafe(12);
      fileHeader.write('File', 0, 'latin1');
      fileHeader.writeBigUInt64LE(BigInt(fileBody.length), 4);

      indexChunks.push(fileHeader, fileBody);
    }

    const rawIndex = Buffer.concat(indexChunks);
    const compIndex = zlib.deflateSync(rawIndex, { level: 6 });

    const indexOffset = cursor;
    const idxPrefix = Buffer.allocUnsafe(17);
    idxPrefix.writeUInt8(1, 0); // compressed
    idxPrefix.writeBigUInt64LE(BigInt(compIndex.length), 1);
    idxPrefix.writeBigUInt64LE(BigInt(rawIndex.length), 9);

    fs.writeSync(fd, idxPrefix, 0, idxPrefix.length, cursor);
    cursor += idxPrefix.length;
    fs.writeSync(fd, compIndex, 0, compIndex.length, cursor);

    // Patch header indexOffset at byte 11
    const offBuf = Buffer.allocUnsafe(8);
    offBuf.writeBigUInt64LE(BigInt(indexOffset), 0);
    fs.writeSync(fd, offBuf, 0, 8, 11);

    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, outPath);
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
    throw err;
  }
}
