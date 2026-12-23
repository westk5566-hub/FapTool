/**
 * WOLF RPG Editor (v2.0 – v3.5+ & WolfPro v1/v2/v3.5) Binary Container Codec:
 * - Pure-TypeScript spec-compliant LZ4 raw block decompressor & compressor
 *   (used by WOLF v3.1/v3.3/v3.5 `Map*.mps`, `CommonEvent.dat`, and `*DataBase.dat`).
 * - Pure-TypeScript WolfPro & legacy `.dat` decryption (`v2.0`, `ProV1/v3.1`,
 *   `ProV2/v3.3`, and `ProV3/v3.5` custom SHA-512 + AES-128-CTR) so protected
 *   `BasicData/*.dat` files can be inspected, extracted, and patched cleanly even
 *   if external `UberWolfCli -u` skipped in-place unprotection.
 * - Safe `Game.dat` internal file-size & offset updater on string length changes.
 */

import crypto from 'node:crypto';

export type WolfBinaryFileKind = 'map' | 'common_event' | 'database' | 'game_dat';

export interface DecodedWolfContainer {
  /** Unencrypted, LZ4-decompressed WOLF binary buffer (including standard WOLF header) */
  buf: Buffer;
  /** True when file header explicitly carries WOLF v3 UTF-8 magic flag (0x55 'U') or ProV3 UTF-8 */
  isUtf8Header: boolean;
  /** True when payload was LZ4-compressed on disk and must be LZ4-recompressed on write */
  wasLz4Compressed: boolean;
  /** Uncompressed header prefix length before the `[uint32 decSize][uint32 encSize][lz4]` block */
  lz4HeaderLen: number;
  /** True when the on-disk `.dat` file had legacy/WolfPro header encryption */
  wasEncrypted: boolean;
  /** Version byte or uint32 detected in header (`map`: uint32 at 20; `dat`: byte at 10) */
  formatVersion: number;
  /** True when command stream uses WOLF v3.5 trailing `v35Unknown` command metadata */
  isV35CommandFormat: boolean;
}

// ---------------------------------------------------------------------------
// 1. Pure-TypeScript LZ4 Raw Block Decompressor & Compressor
// ---------------------------------------------------------------------------

const LZ4_MAX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024; // 128 MB sanity cap

export function lz4DecompressBlock(src: Buffer, uncompressedSize: number): Buffer {
  if (uncompressedSize < 0 || uncompressedSize > LZ4_MAX_UNCOMPRESSED_BYTES) {
    throw new Error(`Invalid LZ4 uncompressed size: ${uncompressedSize}`);
  }
  if (uncompressedSize === 0) return Buffer.alloc(0);

  const dst = Buffer.allocUnsafe(uncompressedSize);
  let ip = 0;
  let op = 0;

  while (ip < src.length) {
    const token = src[ip++];
    let litLen = token >>> 4;
    if (litLen === 15) {
      while (true) {
        if (ip >= src.length) throw new Error('Truncated LZ4 literal length');
        const s = src[ip++];
        litLen += s;
        if (s !== 255) break;
      }
    }

    if (ip + litLen > src.length || op + litLen > uncompressedSize) {
      throw new Error('LZ4 literal run exceeds buffer bounds');
    }
    if (litLen > 0) {
      src.copy(dst, op, ip, ip + litLen);
      ip += litLen;
      op += litLen;
    }

    // Standard LZ4 block ends right after the final literal sequence
    if (ip >= src.length) break;

    if (ip + 2 > src.length) throw new Error('Truncated LZ4 match offset');
    const offset = src[ip] | (src[ip + 1] << 8);
    ip += 2;
    if (offset <= 0 || offset > op) {
      throw new Error(`Invalid LZ4 match offset: ${offset} at op=${op}`);
    }

    let matchLen = (token & 0x0f) + 4;
    if ((token & 0x0f) === 15) {
      while (true) {
        if (ip >= src.length) throw new Error('Truncated LZ4 match length');
        const s = src[ip++];
        matchLen += s;
        if (s !== 255) break;
      }
    }

    if (op + matchLen > uncompressedSize) {
      throw new Error('LZ4 match run exceeds output bounds');
    }

    let ref = op - offset;
    if (offset >= matchLen) {
      dst.copy(dst, op, ref, ref + matchLen);
      op += matchLen;
    } else {
      // Overlapping RLE match — copy byte-by-byte
      for (let k = 0; k < matchLen; k++) {
        dst[op++] = dst[ref++];
      }
    }
  }

  if (op !== uncompressedSize) {
    throw new Error(`LZ4 decoded length mismatch: expected ${uncompressedSize}, got ${op}`);
  }
  return dst;
}

/**
 * Compresses `src` into a spec-compliant LZ4 raw block compatible with C `LZ4_decompress_safe`
 * (`MINMATCH = 4`, `LASTLITERALS = 5`, `MFLIMIT = 12`, max offset `65535`).
 */
export function lz4CompressBlock(src: Buffer): Buffer {
  const len = src.length;
  if (len === 0) return Buffer.alloc(0);

  const maxOut = len + Math.trunc(len / 255) + 64;
  const out = Buffer.allocUnsafe(maxOut);
  let op = 0;

  const writeExtraLen = (extra: number) => {
    let rem = extra;
    while (rem >= 255) {
      out[op++] = 255;
      rem -= 255;
    }
    out[op++] = rem;
  };

  if (len < 13) {
    out[op++] = Math.min(len, 15) << 4;
    if (len >= 15) writeExtraLen(len - 15);
    src.copy(out, op, 0, len);
    op += len;
    return Buffer.from(out.subarray(0, op));
  }

  const hashTable = new Int32Array(65536).fill(-1);
  const hash4 = (pos: number) => (Math.imul(src.readUInt32LE(pos), 2654435761) >>> 16) & 0xffff;

  const mfLimit = len - 12;
  const matchLimit = len - 5;
  let anchor = 0;
  hashTable[hash4(0)] = 0;
  let ip = 1;

  while (ip <= mfLimit) {
    const seq = src.readUInt32LE(ip);
    const h = (Math.imul(seq, 2654435761) >>> 16) & 0xffff;
    const ref = hashTable[h];
    hashTable[h] = ip;

    if (ref < 0 || ip - ref > 65535 || src.readUInt32LE(ref) !== seq) {
      ip += 1 + ((ip - anchor) >> 6);
      continue;
    }

    let mIp = ip;
    let mRef = ref;
    while (mIp > anchor && mRef > 0 && src[mIp - 1] === src[mRef - 1]) {
      mIp--;
      mRef--;
    }

    let matchLen = 4;
    while (mIp + matchLen < matchLimit && src[mRef + matchLen] === src[mIp + matchLen]) {
      matchLen++;
    }

    const litLen = mIp - anchor;
    const matchCode = matchLen - 4;
    out[op++] = (Math.min(litLen, 15) << 4) | Math.min(matchCode, 15);
    if (litLen >= 15) writeExtraLen(litLen - 15);
    if (litLen > 0) {
      src.copy(out, op, anchor, mIp);
      op += litLen;
    }

    const offset = mIp - mRef;
    out[op++] = offset & 0xff;
    out[op++] = (offset >>> 8) & 0xff;
    if (matchCode >= 15) writeExtraLen(matchCode - 15);

    ip = mIp + matchLen;
    anchor = ip;
    if (ip <= mfLimit && ip >= 2) {
      hashTable[hash4(ip - 2)] = ip - 2;
    }
  }

  const lastLitLen = len - anchor;
  out[op++] = Math.min(lastLitLen, 15) << 4;
  if (lastLitLen >= 15) writeExtraLen(lastLitLen - 15);
  if (lastLitLen > 0) {
    src.copy(out, op, anchor, len);
    op += lastLitLen;
  }

  return Buffer.from(out.subarray(0, op));
}

// ---------------------------------------------------------------------------
// 2. WOLF Magic Header Predicates
// ---------------------------------------------------------------------------

export function isWolfMapHeader(buf: Buffer): boolean {
  if (buf.length < 25) return false;
  return (
    buf[10] === 0x57 && // W
    buf[11] === 0x4f && // O
    buf[12] === 0x4c && // L
    buf[13] === 0x46 && // F
    buf[14] === 0x4d && // M
    buf[15] === 0x00 &&
    (buf[16] === 0x00 || buf[16] === 0x55)
  );
}

export function isWolfDbMagic(buf: Buffer): boolean {
  return (
    buf.length >= 11 &&
    buf[0] === 0x00 &&
    buf[1] === 0x57 &&
    buf[2] === 0x00 &&
    buf[3] === 0x00 &&
    buf[4] === 0x4f &&
    buf[5] === 0x4c &&
    (buf[6] === 0x00 || buf[6] === 0x55) &&
    buf[7] === 0x46 &&
    buf[8] === 0x4d &&
    buf[9] === 0x00
  );
}

export function isWolfCommonMagic(buf: Buffer): boolean {
  return (
    buf.length >= 11 &&
    buf[0] === 0x00 &&
    buf[1] === 0x57 &&
    buf[2] === 0x00 &&
    buf[3] === 0x00 &&
    buf[4] === 0x4f &&
    buf[5] === 0x4c &&
    (buf[6] === 0x00 || buf[6] === 0x55) &&
    buf[7] === 0x46 &&
    buf[8] === 0x43 &&
    buf[9] === 0x00
  );
}

export function isWolfGameDatMagic(buf: Buffer): boolean {
  return (
    buf.length >= 16 &&
    buf[0] === 0x00 &&
    buf[1] === 0x57 &&
    buf[2] === 0x00 &&
    buf[3] === 0x00 &&
    buf[4] === 0x4f &&
    buf[5] === 0x4c &&
    (buf[6] === 0x00 || buf[6] === 0x55) &&
    buf[7] === 0x46 &&
    (buf[8] === 0x4d || buf[8] === 0x47) &&
    (buf[9] === 0x00 || buf[9] === 0x55)
  );
}

export function isWolfProtectedDatHeader(buf: Buffer, kind: WolfBinaryFileKind): boolean {
  if (kind === 'map' || buf.length < 20) return false;
  if (buf[1] === 0x50) {
    if (kind === 'database' && buf[5] < 0x55) {
      return buf[5] === 0x54 && buf[7] === 0x4b;
    }
    return true;
  }
  if (kind !== 'database' && buf[0] !== 0x00 && !isWolfCommonMagic(buf) && !isWolfGameDatMagic(buf)) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 3. Pure-TypeScript WolfPro & WOLF v2.0 `.dat` Decryption Engine
// ---------------------------------------------------------------------------

function createMsvcRng(seed: number) {
  let state = seed >>> 0;
  return {
    seed(s: number) {
      state = s >>> 0;
    },
    next(): number {
      state = (Math.imul(state, 214013) + 2531011) >>> 0;
      return (state >>> 16) & 0x7fff;
    },
  };
}

function decryptWolfDatV2_0InPlace(data: Buffer, seeds: [number, number, number]): void {
  const intervals = [1, 2, 5];
  const rng = createMsvcRng(0);
  for (let i = 0; i < 3; i++) {
    rng.seed(seeds[i]);
    const step = intervals[i];
    for (let j = 0; j < data.length; j += step) {
      data[j] = (data[j] ^ (rng.next() >>> 12)) & 0xff;
    }
  }
}

function wolfXorshift32(seed: number): number {
  let state = seed >>> 0;
  state = (state ^ (state << 11)) >>> 0;
  state = (state ^ (state >>> 19)) >>> 0;
  state = (state ^ (state << 7)) >>> 0;
  return state;
}

function genMtSeed(seeds: [number, number, number]): number {
  const x = (((seeds[0] & 0xff) << 16) | ((seeds[1] & 0xff) << 8) | (seeds[2] & 0xff)) >>> 0;
  const y = ((x << 13) ^ x) >>> 0;
  const z = ((y >>> 17) ^ y) >>> 0;
  return (z ^ (z << 5)) >>> 0;
}

function mt19937First128(seed: number): Uint32Array {
  const mt = new Uint32Array(624);
  mt[0] = seed >>> 0;
  for (let i = 1; i < 624; i++) {
    mt[i] = (Math.imul(1812433253, mt[i - 1] ^ (mt[i - 1] >>> 30)) + i) >>> 0;
  }
  for (let i = 0; i < 624; i++) {
    const y = ((mt[i] & 0x80000000) | (mt[(i + 1) % 624] & 0x7fffffff)) >>> 0;
    mt[i] = (mt[(i + 397) % 624] ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0)) >>> 0;
  }
  const out = new Uint32Array(128);
  for (let i = 0; i < 128; i++) {
    let y = mt[i];
    y = (y ^ (y >>> 11)) >>> 0;
    y = (y ^ ((y << 7) & 0x9d2c5680)) >>> 0;
    y = (y ^ ((y << 15) & 0xefc60000)) >>> 0;
    y = (y ^ (y >>> 18)) >>> 0;
    out[i] = y;
  }
  return out;
}

interface WolfRngChainState {
  seed1: number;
  seed2: number;
  counter: number;
  data: Uint32Array[]; // 32 x 256
}

function customRng1(rd: WolfRngChainState): number {
  const seed1 = rd.seed1 >>> 0;
  const seedP1 = (seed1 ^ (((seed1 << 11) ^ seed1) >>> 8)) >>> 0;
  const seed = ((seed1 << 11) ^ seedP1) >>> 0;
  let state = (Math.imul(1664525, seed) + 1013904223) >>> 0;
  const cond = ((Math.imul(13, seedP1) + 95) >>> 0) & 1;
  const stateMod = cond === 0 ? state >>> 3 : (state << 2) >>> 0;
  state = (state ^ stateMod) >>> 0;
  let stateMod2: number;
  if ((state & 0x400) !== 0) {
    state = (state ^ (state << 21)) >>> 0;
    stateMod2 = state >>> 9;
  } else {
    state = (state ^ (state << 2)) >>> 0;
    stateMod2 = state >>> 22;
  }
  state = (state ^ stateMod2) >>> 0;
  if ((state & 0xfffff) === 0) {
    state = (state + 256) >>> 0;
  }
  rd.seed1 = state;
  return state;
}

function customRng2(rd: WolfRngChainState): number {
  const seed = rd.seed1 >>> 0;
  let state = (Math.imul(1664525, seed) + 1013904223) >>> 0;
  const stateMod = (seed & 7) + 1;
  const rem = state % 3;
  if (rem !== 0) {
    if (rem === 1) {
      state = (state ^ (state >>> stateMod)) >>> 0;
    } else {
      state = ((~state >>> 0) + ((state << stateMod) >>> 0)) >>> 0;
    }
  } else {
    state = (state ^ (state << stateMod)) >>> 0;
  }
  if (state !== 0) {
    if ((state & 0xffff) === 0) {
      state = (state ^ 0x55aa55aa) >>> 0;
    }
  } else {
    state = 0x173bef;
  }
  rd.seed1 = state;
  return state;
}

function customRng3(rd: WolfRngChainState): number {
  const seed = rd.seed2 >>> 0;
  let state = (Math.imul(1566083941, seed) ^ Math.imul(292331520, seed)) >>> 0;
  const t = (state ^ (state >>> 17)) >>> 0;
  state = (state ^ ((state >>> 17) ^ ((t << 5) >>> 0))) >>> 0;
  state = Math.imul(69069, (state ^ ((state ^ (state >>> 11)) & 0x3fffffff)) >>> 0) >>> 0;
  if (state !== 0) {
    if ((state & 0xffff) === 0) {
      state = (state ^ 0x59a6f141) >>> 0;
    }
    if ((state & 0xfffff) === 0) {
      state = (state + 256) >>> 0;
    }
  } else {
    state = 1566083941;
  }
  rd.seed2 = state;
  return state;
}

function rngChainFill(rd: WolfRngChainState, arr: Uint32Array): void {
  for (let i = 0; i < 256; i++) {
    const rn = customRng2(rd);
    let d = (rn ^ customRng3(rd)) >>> 0;
    rd.counter = (rd.counter + 1) >>> 0;
    const c = rd.counter;
    if ((c & 1) === 0) d = (d + customRng3(rd)) >>> 0;
    if (c % 3 === 0) d = (d ^ ((customRng1(rd) + 3) >>> 0)) >>> 0;
    if (c % 7 === 0) d = (d + customRng3(rd) + 1) >>> 0;
    if ((c & 7) === 0) d = Math.imul(d, customRng1(rd)) >>> 0;
    if (((i + rd.seed1) >>> 0) % 5 === 0) d = (d ^ customRng1(rd)) >>> 0;
    if (c % 9 === 0) d = (d + customRng2(rd) + 4) >>> 0;
    if (c % 0x18 === 0) d = (d + customRng2(rd) + 7) >>> 0;
    if (c % 0x1f === 0) d = (d + Math.imul(3, customRng3(rd))) >>> 0;
    if (c % 0x3d === 0) d = (d + customRng3(rd) + 1) >>> 0;
    if (c % 0xa1 === 0) d = (d + customRng2(rd)) >>> 0;
    if ((rn & 0xffff) === 256) d = (d + Math.imul(3, customRng3(rd))) >>> 0;
    arr[i] = d;
  }
}

function deriveProV33AesKeyAndIvExact(seed1: number, seed2: number, seedBytes: Uint8Array): { key: Buffer; iv: Buffer } {
  const rd: WolfRngChainState = {
    seed1: seed1 >>> 0,
    seed2: seed2 >>> 0,
    counter: 0,
    data: Array.from({ length: 32 }, () => new Uint32Array(256)),
  };
  for (let i = 0; i < 32; i++) rngChainFill(rd, rd.data[i]);

  rd.seed1 = seedBytes[0] >>> 0;
  rd.seed2 = seedBytes[1] >>> 0;
  rd.counter = 0;
  for (let i = 0; i < 32; i++) rngChainFill(rd, rd.data[i]);

  const cryptData = new Uint8Array(0x30);
  for (let idx = 0; idx < 0x30; idx++) {
    let a2 = (idx + seedBytes[3]) >>> 0;
    let a3 = (seedBytes[2] - idx) >>> 0;
    let itrs = 20;
    for (let i = 0; i < itrs; i++) {
      const idx1 = ((a2 ^ customRng1(rd)) >>> 0) & 0x1f;
      const idx2 = ((a3 ^ customRng2(rd)) >>> 0) & 0xff;
      a3 = rd.data[idx1][idx2];
      switch (((a2 + rd.counter) >>> 0) % 0x14) {
        case 1:
          rngChainFill(rd, rd.data[(a2 + 5) & 0x1f]);
          break;
        case 2:
          a3 = (a3 ^ customRng1(rd)) >>> 0;
          break;
        case 5:
          if ((a2 & 0xfffff) === 0) cryptData[idx] ^= customRng3(rd) & 0xff;
          break;
        case 9:
        case 0x0e: {
          const target = customRng2(rd) % 0x30;
          cryptData[target] = (cryptData[target] + a3) & 0xff;
          break;
        }
        case 0x0b:
          cryptData[idx] ^= customRng1(rd) & 0xff;
          break;
        case 0x11:
          itrs++;
          break;
        case 0x13:
          if ((a2 & 0xffff) === 0) cryptData[idx] ^= customRng2(rd) & 0xff;
          break;
        default:
          break;
      }
      a2 = (a2 + customRng3(rd)) >>> 0;
      if (itrs > 50) itrs = 50;
    }
    cryptData[idx] = (cryptData[idx] + a3) & 0xff;
  }

  const indexes = new Uint8Array(0x30);
  for (let i = 0; i < 0x30; i++) indexes[i] = i;
  const rng = createMsvcRng(seedBytes[1] ^ seedBytes[2]);
  for (let i = 0; i < 0x30; i++) {
    const rn = rng.next() % 0x30;
    const old = indexes[i];
    indexes[i] = indexes[rn];
    indexes[rn] = old;
  }
  const resData = Buffer.allocUnsafe(0x30);
  for (let i = 0; i < 0x30; i++) resData[i] = cryptData[indexes[i]];
  return {
    key: resData.subarray(0, 16),
    iv: resData.subarray(16, 32),
  };
}

// Custom Wolf v3.5 SHA-512 variant (WolfSha512.hpp)
const MASK64 = 0xffffffffffffffffn;
const WOLF_SHA512_H_PRIME: bigint[] = [
  0x123456789abcdef0n, 0xfedcba9876543210n, 0x0f1e2d3c4b5a6978n, 0x89abcdef01234567n,
  0x13579bdf02468acen, 0xf0e1d2c3b4a59687n, 0x5a6b7c8d9e0f1a2bn, 0x1a2b3c4d5e6f7890n,
];
const SHA512_K: bigint[] = [
  0x428a2f98d728ae22n, 0x7137449123ef65cdn, 0xb5c0fbcfec4d3b2fn, 0xe9b5dba58189dbbcn, 0x3956c25bf348b538n,
  0x59f111f1b605d019n, 0x923f82a4af194f9bn, 0xab1c5ed5da6d8118n, 0xd807aa98a3030242n, 0x12835b0145706fben,
  0x243185be4ee4b28cn, 0x550c7dc3d5ffb4e2n, 0x72be5d74f27b896fn, 0x80deb1fe3b1696b1n, 0x9bdc06a725c71235n,
  0xc19bf174cf692694n, 0xe49b69c19ef14ad2n, 0xefbe4786384f25e3n, 0x0fc19dc68b8cd5b5n, 0x240ca1cc77ac9c65n,
  0x2de92c6f592b0275n, 0x4a7484aa6ea6e483n, 0x5cb0a9dcbd41fbd4n, 0x76f988da831153b5n, 0x983e5152ee66dfabn,
  0xa831c66d2db43210n, 0xb00327c898fb213fn, 0xbf597fc7beef0ee4n, 0xc6e00bf33da88fc2n, 0xd5a79147930aa725n,
  0x06ca6351e003826fn, 0x142929670a0e6e70n, 0x27b70a8546d22ffcn, 0x2e1b21385c26c926n, 0x4d2c6dfc5ac42aedn,
  0x53380d139d95b3dfn, 0x650a73548baf63den, 0x766a0abb3c77b2a8n, 0x81c2c92e47edaee6n, 0x92722c851482353bn,
  0xa2bfe8a14cf10364n, 0xa81a664bbc423001n, 0xc24b8b70d0f89791n, 0xc76c51a30654be30n, 0xd192e819d6ef5218n,
  0xd69906245565a910n, 0xf40e35855771202an, 0x106aa07032bbd1b8n, 0x19a4c116b8d2d0c8n, 0x1e376c085141ab53n,
  0x2748774cdf8eeb99n, 0x34b0bcb5e19b48a8n, 0x391c0cb3c5c95a63n, 0x4ed8aa4ae3418acbn, 0x5b9cca4f7763e373n,
  0x682e6ff3d6b2b8a3n, 0x748f82ee5defb2fcn, 0x78a5636f43172f60n, 0x84c87814a1f0ab72n, 0x8cc702081a6439ecn,
  0x90befffa23631e28n, 0xa4506cebde82bde9n, 0xbef9a3f7b2c67915n, 0xc67178f2e372532bn, 0xca273eceea26619cn,
  0xd186b8c721c0c207n, 0xeada7dd6cde0eb1en, 0xf57d4f7fee6ed178n, 0x06f067aa72176fban, 0x0a637dc5a2c898a6n,
  0x113f9804bef90daen, 0x1b710b35131c471bn, 0x28db77f523047d84n, 0x32caab7b40c72493n, 0x3c9ebe0a15c9bebcn,
  0x431d67c49c100d4cn, 0x4cc5d4becb3e42b6n, 0x597f299cfc657e2an, 0x5fcb6fab3ad6faecn, 0x6c44198c4a475817n,
];

function rotr64(x: bigint, n: bigint): bigint {
  return ((x >> n) | ((x << (64n - n)) & MASK64)) & MASK64;
}

export function wolfSha512Hex(pwdBytes: Buffer): string {
  const len = pwdBytes.length;
  const bitLen = BigInt(len) * 8n;
  const rem = ((895n - bitLen) % 1024n + 1024n) % 1024n;
  const nBlocks = Number((rem + bitLen + 129n) / 1024n);
  const words = new Array<bigint>(nBlocks * 16).fill(0n);

  let index = 0;
  for (let i = 0; i < nBlocks * 16; i++) {
    let chunk = 0n;
    for (let j = 0; j < 8; j++) {
      chunk = (chunk << 8n) & MASK64;
      if (index < len) chunk |= BigInt(pwdBytes[index]);
      else if (index === len) chunk |= 0x80n;
      index++;
    }
    words[i] = chunk;
  }
  words[words.length - 2] = 0n;
  words[words.length - 1] = bitLen;

  const h = [...WOLF_SHA512_H_PRIME];
  const w = new Array<bigint>(80).fill(0n);

  for (let b = 0; b < nBlocks; b++) {
    for (let j = 0; j < 16; j++) w[j] = words[b * 16 + j];
    for (let j = 16; j < 80; j++) {
      const s0 = rotr64(w[j - 15], 1n) ^ rotr64(w[j - 15], 8n) ^ (w[j - 15] >> 7n);
      const s1 = rotr64(w[j - 2], 19n) ^ rotr64(w[j - 2], 61n) ^ (w[j - 2] >> 6n);
      w[j] = (w[j - 16] + s0 + w[j - 7] + s1) & MASK64;
    }

    let [s0, s1, s2, s3, s4, s5, s6, s7] = h;
    for (let j = 0; j < 80; j++) {
      const bigSig1 = rotr64(s4, 14n) ^ rotr64(s4, 18n) ^ rotr64(s4, 41n);
      const ch = (s4 & s5) ^ ((~s4 & MASK64) & s6);
      const temp1 = (s7 + bigSig1 + ((s4 >> 3n) ^ ch) + SHA512_K[j] + w[j]) & MASK64;
      const bigSig0 = rotr64(s0, 28n) ^ rotr64(s0, 34n) ^ rotr64(s0, 39n);
      const maj = (s0 & s1) ^ (s0 & s2) ^ (s1 & s2);
      const temp2 = (bigSig0 + maj) & MASK64;

      s7 = s6;
      s6 = s5;
      s5 = s4;
      s4 = (s3 + temp1) & MASK64;
      s3 = s2;
      s2 = s1;
      s1 = s0;
      s0 = (temp1 + temp2) & MASK64;
    }

    const nextS = [s0, s1, s2, s3, s4, s5, s6, s7];
    for (let i = 0; i < 8; i++) {
      h[i] = (h[i] + (nextS[i] ^ 0x123456789abcdef0n)) & MASK64;
    }
  }

  return h.map((v) => v.toString(16).padStart(16, '0')).join('');
}

function getProV35Spec(kind: Exclude<WolfBinaryFileKind, 'map'>): {
  staticSalt: string;
  magic: Buffer;
  seedIndices: [number, number, number];
} {
  switch (kind) {
    case 'game_dat':
      return {
        staticSalt: 'basicD1',
        magic: Buffer.from([0x00, 0x57, 0x00, 0x00, 0x4f, 0x4c, 0x00, 0x46, 0x4d, 0x55]),
        seedIndices: [0, 8, 6],
      };
    case 'common_event':
      return {
        staticSalt: 'Commo2',
        magic: Buffer.from([0x00, 0x57, 0x00, 0x00, 0x4f, 0x4c, 0x55, 0x46, 0x43, 0x00]),
        seedIndices: [0, 3, 9],
      };
    case 'database':
      return {
        staticSalt: 'DBase4',
        magic: Buffer.from([0x00, 0x57, 0x00, 0x00, 0x4f, 0x4c, 0x55, 0x46, 0x4d, 0x00]),
        seedIndices: [0, 3, 9],
      };
  }
}

function updateGameDatInternalSizeOnUnprotect(buf: Buffer, oldFileSize: number): void {
  try {
    let offset = 10;
    const step = () => {
      if (offset + 4 > buf.length) return false;
      const len = buf.readUInt32LE(offset);
      if (len > buf.length || offset + 4 + len > buf.length) return false;
      offset += 4 + len;
      return true;
    };
    if (!step()) return; // unknown1 byte array
    if (offset + 4 > buf.length) return;
    offset += 4; // stringCount
    for (let k = 0; k < 4; k++) {
      if (!step()) return; // Title, 0000-0000, DecryptKey, Font
    }
    const expectedOld = (oldFileSize - 1) >>> 0;
    let safety = 0;
    while (offset + 4 <= buf.length && buf.readUInt32LE(offset) !== expectedOld && safety < 24) {
      if (!step()) return;
      safety++;
    }
    if (offset + 4 <= buf.length && buf.readUInt32LE(offset) === expectedOld) {
      buf.writeUInt32LE((buf.length - 1) >>> 0, offset);
    }
  } catch {
    // non-fatal
  }
}

function decryptWolfProtectedDat(
  raw: Buffer,
  kind: Exclude<WolfBinaryFileKind, 'map'>,
): Buffer | null {
  if (raw.length < 24) return null;
  const spec = getProV35Spec(kind);
  const seedIdx = spec.seedIndices;

  // WolfPro v3.1 / v3.3 / v3.5 protected header (`buf[1] === 0x50`)
  if (raw[1] === 0x50) {
    const cryptVer = raw[5];

    // 1. ProV1 / WOLF v3.1 (`cryptVer < 0x55`)
    if (cryptVer < 0x55) {
      if (kind === 'database' && (raw[5] !== 0x54 || raw[7] !== 0x4b)) return null;
      const body = Buffer.from(raw.subarray(10));
      decryptWolfDatV2_0InPlace(body, [raw[seedIdx[0]], raw[seedIdx[1]], raw[seedIdx[2]]]);
      if (body.length < 10) return null;
      const keyLen = body.readUInt32LE(5);
      if (9 + keyLen >= body.length) return null;
      const payload = body.subarray(9 + keyLen);
      const out = Buffer.concat([spec.magic, payload]);
      if (kind === 'game_dat') updateGameDatInternalSizeOnUnprotect(out, raw.length);
      return out;
    }

    // 2. ProV2 / WOLF v3.3 (`0x55 <= cryptVer < 0x57`)
    if (cryptVer < 0x57) {
      if (raw.length <= 143) return null;
      const data = Buffer.from(raw);
      const mtSeed = genMtSeed([data[seedIdx[0]], data[seedIdx[1]], data[seedIdx[2]]]);
      const rnds = mt19937First128(mtSeed);
      for (let i = 10; i < data.length; i++) {
        data[i] = (data[i] ^ (rnds[i % 128] & 0xff)) & 0xff;
      }
      const keyBytes = data.subarray(0x0b, 0x0f);
      const seedBytes = new Uint8Array(4);
      seedBytes[0] = (data[7] + 3 * keyBytes[0]) & 0xff;
      seedBytes[1] = (keyBytes[1] ^ keyBytes[2]) & 0xff;
      seedBytes[2] = (keyBytes[3] ^ data[7]) & 0xff;
      seedBytes[3] = (keyBytes[2] + data[7] - keyBytes[0]) & 0xff;
      const seed = (keyBytes[1] ^ keyBytes[2]) >>> 0;
      const { key, iv } = deriveProV33AesKeyAndIvExact(seed, seed, seedBytes);
      const aesSize = Math.min(data.length - 20, 326);
      if (aesSize > 0) {
        const cipher = crypto.createCipheriv('aes-128-ctr', key, iv);
        const dec = Buffer.concat([cipher.update(data.subarray(20, 20 + aesSize)), cipher.final()]);
        dec.copy(data, 20);
      }
      const out = Buffer.concat([spec.magic, data.subarray(143)]);
      if (kind === 'game_dat') updateGameDatInternalSizeOnUnprotect(out, raw.length);
      return out;
    }

    // 3. ProV3 / WOLF v3.5+ (`cryptVer >= 0x57`)
    if (raw.length < 144) return null;
    const data = Buffer.from(raw);
    const seed = (((0x0b << 24) | (data[seedIdx[0]] << 16) | (data[seedIdx[1]] << 8) | data[seedIdx[2]]) >>> 0);
    let rn = wolfXorshift32(seed) | 0;
    for (let i = 0x0a; i < data.length; i++) {
      const t = ((rn << 15) ^ rn) | 0;
      const v1 = ((t >> 21) ^ t) | 0;
      rn = ((v1 << 9) ^ v1) | 0;
      data[i] = (data[i] ^ (rn % 0xf9)) & 0xff;
    }

    const rng = createMsvcRng(data[12]);
    let aesSize = data.length - 20;
    const r1 = (rng.next() % 126) + 200;
    if (aesSize >= r1) {
      const newSize = (rng.next() % 126) + 200;
      if (aesSize > newSize) aesSize = newSize;
    }

    const d0 = data[7];
    const d1 = data[11];
    const d2 = data[13];
    const dynSalt = [
      ((d0 + 2 * d1) % 0xf6) & 0xff,
      (d2 ^ data[14]) & 0xff,
      (d0 ^ data[12]) & 0xff,
      (d0 + d2 - d1) & 0xff,
    ].map((c) => (c !== 0 ? c : 1));
    const saltedPwd = Buffer.concat([Buffer.from(dynSalt), Buffer.from(spec.staticSalt, 'ascii')]);
    const hashHex = wolfSha512Hex(saltedPwd);
    const aesKey = Buffer.from(hashHex.slice(12, 28), 'ascii');
    const aesIv = Buffer.from(hashHex.slice(73, 89), 'ascii');

    if (aesSize > 0) {
      const cipher = crypto.createCipheriv('aes-128-ctr', aesKey, aesIv);
      const dec = Buffer.concat([cipher.update(data.subarray(20, 20 + aesSize)), cipher.final()]);
      dec.copy(data, 20);
    }

    const out = Buffer.concat([spec.magic, data.subarray(143)]);
    if (kind === 'game_dat') updateGameDatInternalSizeOnUnprotect(out, raw.length);
    return out;
  }

  // 4. Legacy WOLF v2.0 `.dat` obfuscation (`raw[0] !== 0x00` for CommonEvent.dat / Game.dat)
  if (kind !== 'database' && raw[0] !== 0x00) {
    const body = Buffer.from(raw.subarray(10));
    decryptWolfDatV2_0InPlace(body, [raw[seedIdx[0]], raw[seedIdx[1]], raw[seedIdx[2]]]);
    if (kind === 'common_event' && isWolfCommonMagic(body)) return body;
    if (kind === 'game_dat' && isWolfGameDatMagic(body)) return body;
  }

  return null;
}

// ---------------------------------------------------------------------------
// 4. Unified WOLF Container Decoder & Encoder (Decryption + LZ4 Framing)
// ---------------------------------------------------------------------------

export function decodeWolfContainer(rawBuf: Buffer, kind: WolfBinaryFileKind): DecodedWolfContainer {
  let working = rawBuf;
  let wasEncrypted = false;
  let encryptedIsProV3Utf8 = false;

  if (kind !== 'map' && isWolfProtectedDatHeader(rawBuf, kind)) {
    const dec = decryptWolfProtectedDat(rawBuf, kind);
    if (dec) {
      const validDec =
        (kind === 'common_event' && isWolfCommonMagic(dec)) ||
        (kind === 'database' && isWolfDbMagic(dec)) ||
        (kind === 'game_dat' && isWolfGameDatMagic(dec));
      if (validDec) {
        working = dec;
        wasEncrypted = true;
        encryptedIsProV3Utf8 = rawBuf[1] === 0x50;
      }
    }
  }

  if (kind === 'map') {
    if (isWolfMapHeader(working)) {
      const isUtf8Header = working[16] === 0x55;
      const mapVersion = working.readUInt32LE(20);
      const isV35CommandFormat = mapVersion >= 0x67;
      if (mapVersion >= 0x65 && working.length >= 33) {
        const decSize = working.readUInt32LE(25);
        const encSize = working.readUInt32LE(29);
        if (decSize > 0 && 33 + encSize <= working.length) {
          const payload = lz4DecompressBlock(working.subarray(33, 33 + encSize), decSize);
          return {
            buf: Buffer.concat([working.subarray(0, 25), payload]),
            isUtf8Header,
            wasLz4Compressed: true,
            lz4HeaderLen: 25,
            wasEncrypted: false,
            formatVersion: mapVersion,
            isV35CommandFormat,
          };
        }
      }
      return {
        buf: working,
        isUtf8Header,
        wasLz4Compressed: false,
        lz4HeaderLen: 0,
        wasEncrypted: false,
        formatVersion: mapVersion,
        isV35CommandFormat,
      };
    }
    return {
      buf: working,
      isUtf8Header: false,
      wasLz4Compressed: false,
      lz4HeaderLen: 0,
      wasEncrypted: false,
      formatVersion: 0,
      isV35CommandFormat: false,
    };
  }

  if (kind === 'common_event' && isWolfCommonMagic(working)) {
    const isUtf8Header = working[6] === 0x55 || encryptedIsProV3Utf8;
    const ceVersion = working[10];
    const isLz4 = ceVersion === 0x93 || ceVersion === 0xcc;
    if (isLz4 && working.length >= 19) {
      const decSize = working.readUInt32LE(11);
      const encSize = working.readUInt32LE(15);
      if (decSize > 0 && 19 + encSize <= working.length) {
        const payload = lz4DecompressBlock(working.subarray(19, 19 + encSize), decSize);
        return {
          buf: Buffer.concat([working.subarray(0, 11), payload]),
          isUtf8Header,
          wasLz4Compressed: true,
          lz4HeaderLen: 11,
          wasEncrypted,
          formatVersion: ceVersion,
          isV35CommandFormat: true,
        };
      }
    }
    return {
      buf: working,
      isUtf8Header,
      wasLz4Compressed: false,
      lz4HeaderLen: 0,
      wasEncrypted,
      formatVersion: ceVersion,
      isV35CommandFormat: isLz4,
    };
  }

  if (kind === 'database' && isWolfDbMagic(working)) {
    const isUtf8Header = working[6] === 0x55 || encryptedIsProV3Utf8;
    const dbVersion = working[10];
    if (dbVersion === 0xc4 && working.length >= 19) {
      const decSize = working.readUInt32LE(11);
      const encSize = working.readUInt32LE(15);
      if (decSize > 0 && 19 + encSize <= working.length) {
        const payload = lz4DecompressBlock(working.subarray(19, 19 + encSize), decSize);
        return {
          buf: Buffer.concat([working.subarray(0, 11), payload]),
          isUtf8Header,
          wasLz4Compressed: true,
          lz4HeaderLen: 11,
          wasEncrypted,
          formatVersion: dbVersion,
          isV35CommandFormat: false,
        };
      }
    }
    return {
      buf: working,
      isUtf8Header,
      wasLz4Compressed: false,
      lz4HeaderLen: 0,
      wasEncrypted,
      formatVersion: dbVersion,
      isV35CommandFormat: false,
    };
  }

  if (kind === 'game_dat' && isWolfGameDatMagic(working)) {
    const isUtf8Header = working[9] === 0x55 || working[6] === 0x55 || encryptedIsProV3Utf8;
    return {
      buf: working,
      isUtf8Header,
      wasLz4Compressed: false,
      lz4HeaderLen: 0,
      wasEncrypted,
      formatVersion: 0,
      isV35CommandFormat: false,
    };
  }

  return {
    buf: working,
    isUtf8Header: encryptedIsProV3Utf8,
    wasLz4Compressed: false,
    lz4HeaderLen: 0,
    wasEncrypted,
    formatVersion: 0,
    isV35CommandFormat: false,
  };
}

/**
 * Re-packs a patched WOLF buffer back into its on-disk format:
 * - Re-compresses LZ4 payload for WOLF v3.1/v3.3/v3.5 maps, CommonEvent.dat, and *DataBase.dat.
 * - Updates internal `m_fileSize` and `m_intOffset1`/`m_intOffset2` fields in standard `Game.dat`.
 */
export function encodeWolfContainer(
  patchedUncompressedBuf: Buffer,
  origMeta: DecodedWolfContainer,
  kind: WolfBinaryFileKind,
  origUncompressedLen?: number,
): Buffer {
  let buf = patchedUncompressedBuf;

  if (
    kind === 'game_dat' &&
    typeof origUncompressedLen === 'number' &&
    buf.length !== origUncompressedLen
  ) {
    buf = adjustPatchedGameDatOffsets(buf, buf.length - origUncompressedLen);
  }

  if (origMeta.wasLz4Compressed && origMeta.lz4HeaderLen > 0 && buf.length > origMeta.lz4HeaderLen) {
    const header = buf.subarray(0, origMeta.lz4HeaderLen);
    const body = buf.subarray(origMeta.lz4HeaderLen);
    const compressed = lz4CompressBlock(body);
    const sizes = Buffer.allocUnsafe(8);
    sizes.writeUInt32LE(body.length, 0);
    sizes.writeUInt32LE(compressed.length, 4);
    return Buffer.concat([header, sizes, compressed]);
  }

  return buf;
}

/**
 * Adjusts `m_fileSize`, `m_intOffset1`, and `m_intOffset2` inside an authentic WOLF `Game.dat`
 * (verified by the `"0000-0000"` magic string at string slot 1) when translated title strings
 * change total byte length. Leaves synthetic/custom buffers untouched if `"0000-0000"` is absent.
 */
function adjustPatchedGameDatOffsets(patched: Buffer, sizeDiff: number): Buffer {
  if (sizeDiff === 0 || !isWolfGameDatMagic(patched)) return patched;
  try {
    let pos = 10;
    const readChunk = (): Buffer | null => {
      if (pos + 4 > patched.length) return null;
      const len = patched.readUInt32LE(pos);
      if (len > patched.length || pos + 4 + len > patched.length) return null;
      const slice = patched.subarray(pos + 4, pos + 4 + len);
      pos += 4 + len;
      return slice;
    };

    if (!readChunk()) return patched; // m_unknown1
    if (pos + 4 > patched.length) return patched;
    const stringCount = patched.readUInt32LE(pos);
    pos += 4;
    if (stringCount < 8 || stringCount > 32) return patched;

    if (!readChunk()) return patched; // String 0: Title
    const magicStr = readChunk(); // String 1: "0000-0000\0"
    if (!magicStr || magicStr.toString('ascii').replace(/\0+$/, '') !== '0000-0000') {
      return patched;
    }

    // Remaining (stringCount - 2) length-prefixed chunks (DecryptKey + fonts + graphics + messages)
    const remainingStrings = stringCount <= 13 ? stringCount - 2 : 12;
    for (let i = 0; i < remainingStrings; i++) {
      if (!readChunk()) return patched;
    }

    // Next fields: uint32 m_fileSize, uint32 m_unknownSize, uint32 m_unknownWordSize, [wordSize*2], uint32 m_intOffset1, uint32 m_intOffset2
    if (pos + 12 > patched.length) return patched;
    const out = Buffer.from(patched);
    const oldStoredSize = out.readUInt32LE(pos);
    out.writeUInt32LE((oldStoredSize + sizeDiff) >>> 0, pos);
    pos += 8; // skip m_fileSize + m_unknownSize
    const wordCount = out.readUInt32LE(pos);
    pos += 4 + wordCount * 2;
    if (pos + 8 <= out.length) {
      const off1 = out.readUInt32LE(pos);
      const off2 = out.readUInt32LE(pos + 4);
      out.writeUInt32LE((off1 + sizeDiff) >>> 0, pos);
      out.writeUInt32LE((off2 + sizeDiff) >>> 0, pos + 4);
    }
    return out;
  } catch {
    return patched;
  }
}
