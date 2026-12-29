/**
 * RPG Maker MV/MZ Traditional Chinese font (Noto Sans TC) auto-replacer & restorer.
 */

import fs from 'node:fs';
import path from 'node:path';
import { findDataDir } from './rpgmParser';

const NOTO_SANS_TC_FALLBACK_URL =
  'https://raw.githubusercontent.com/notofonts/noto-cjk/main/Sans/SubsetOTF/TC/NotoSansTC-Regular.otf';
const NOTO_SANS_TC_URL =
  'https://github.com/googlefonts/noto-cjk/raw/main/Sans/OTF/TraditionalChinese/NotoSansCJKtc-Regular.otf';

export function findFontsDir(gameRoot: string): string {
  const dataDir = findDataDir(gameRoot);
  const base = path.dirname(dataDir);
  const fontsDir = path.join(base, 'fonts');
  fs.mkdirSync(fontsDir, { recursive: true });
  return fontsDir;
}

const SKIP_NON_TEXT_FONT_RE =
  /(?:fontawesome|icomoon|icon|symbol|emoji|material|number|digit|damage|wingding|webding)/i;

function isValidFontBuffer(buf: Buffer): boolean {
  if (!buf || buf.length < 10_000) return false;
  const tag = buf.subarray(0, 4).toString('ascii');
  // TrueType (\0\1\0\0 or 'true'), OpenType ('OTTO'), TTC ('ttcf'), WOFF ('wOFF'), WOFF2 ('wOF2')
  const isTtf = buf[0] === 0x00 && buf[1] === 0x01 && buf[2] === 0x00 && buf[3] === 0x00;
  return isTtf || tag === 'OTTO' || tag === 'true' || tag === 'ttcf' || tag === 'wOFF' || tag === 'wOF2';
}

export async function ensureNotoSansTc(
  assetsDir: string,
  customFontPath = '',
): Promise<string> {
  if (customFontPath.trim()) {
    const p = path.resolve(customFontPath.trim());
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    throw new Error(`找不到指定的字型檔：${p}`);
  }

  const cacheDir = path.join(assetsDir, 'fonts');
  fs.mkdirSync(cacheDir, { recursive: true });
  for (const name of [
    'NotoSansTC-Regular.otf',
    'NotoSansTC-Regular.ttf',
    'NotoSansCJKtc-Regular.otf',
  ]) {
    const cand = path.join(cacheDir, name);
    if (fs.existsSync(cand) && fs.statSync(cand).size > 100_000) {
      try {
        const fd = fs.openSync(cand, 'r');
        const head = Buffer.alloc(16);
        fs.readSync(fd, head, 0, 16, 0);
        fs.closeSync(fd);
        const tag = head.subarray(0, 4).toString('ascii');
        const isTtf = head[0] === 0x00 && head[1] === 0x01 && head[2] === 0x00 && head[3] === 0x00;
        if (isTtf || tag === 'OTTO' || tag === 'true' || tag === 'ttcf' || tag === 'wOFF' || tag === 'wOF2') {
          return cand;
        }
      } catch {
        // Re-download if corrupt
      }
    }
  }

  const target = path.join(cacheDir, 'NotoSansTC-Regular.otf');
  let lastErr: unknown = null;
  for (const url of [NOTO_SANS_TC_FALLBACK_URL, NOTO_SANS_TC_URL]) {
    try {
      const resp = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30_000) });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length < 100_000 || !isValidFontBuffer(buf)) {
        throw new Error('下載的字型檔案不完整或格式無效');
      }
      const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, target);
      return target;
    } catch (err) {
      lastErr = err;
    }
  }

  throw new Error(
    `自動下載思源黑體失敗 (${String(lastErr)})。請手動下載繁體 .ttf/.otf 字型並於設定中指定路徑。`,
  );
}

export function detectFontBufferKind(buf: Buffer): 'ttf' | 'otf' | 'ttc' | 'woff' | 'unknown' {
  if (!buf || buf.length < 4) return 'unknown';
  if (buf[0] === 0x00 && buf[1] === 0x01 && buf[2] === 0x00 && buf[3] === 0x00) return 'ttf';
  const tag = buf.subarray(0, 4).toString('ascii');
  if (tag === 'true') return 'ttf';
  if (tag === 'OTTO') return 'otf';
  if (tag === 'ttcf') return 'ttc';
  if (tag === 'wOFF' || tag === 'wOF2') return 'woff';
  return 'unknown';
}

/**
 * Returns true if an SFNT (`.ttf` / `.otf`) font buffer is an OpenType Variable Font
 * (contains an `fvar` table). Legacy 2015–2018 FreeType/GDI game engines (such as Artemis Engine)
 * can crash when rasterizing variable font glyphs on first dialogue render, so ADV font replacement
 * must strictly use static (non-variable) fonts.
 */
export function isVariableFontBuffer(buf: Buffer): boolean {
  if (!buf || buf.length < 12) return false;
  const kind = detectFontBufferKind(buf);
  if (kind !== 'ttf' && kind !== 'otf') return false;
  const numTables = buf.readUInt16BE(4);
  if (numTables === 0 || numTables > 256) return false;
  const tableDirEnd = 12 + numTables * 16;
  if (tableDirEnd > buf.length) return false;
  for (let i = 0; i < numTables; i++) {
    const recOff = 12 + i * 16;
    if (
      buf[recOff] === 0x66 && // 'f'
      buf[recOff + 1] === 0x76 && // 'v'
      buf[recOff + 2] === 0x61 && // 'a'
      buf[recOff + 3] === 0x72 // 'r'
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Unpacks a standalone static `.ttf` buffer from a TrueType Collection (`.ttc` / `'ttcf'`),
 * allowing Windows built-in `msjh.ttc` (Microsoft JhengHei) to be used directly offline.
 */
export function extractStandaloneTtfFromTtc(buf: Buffer, fontIndex = 0): Buffer | null {
  if (!buf || buf.length < 16 || buf.subarray(0, 4).toString('ascii') !== 'ttcf') return null;
  const numFonts = buf.readUInt32BE(8);
  if (numFonts === 0) return null;
  const idx = Math.min(Math.max(0, fontIndex), numFonts - 1);
  const offsetPos = 12 + idx * 4;
  if (offsetPos + 4 > buf.length) return null;
  const fontOffset = buf.readUInt32BE(offsetPos);
  if (fontOffset + 12 > buf.length) return null;
  const numTables = buf.readUInt16BE(fontOffset + 4);
  if (numTables === 0 || numTables > 256 || fontOffset + 12 + numTables * 16 > buf.length) return null;

  const tables: Array<{ tag: Buffer; checkSum: number; origOffset: number; length: number; paddedLength: number }> = [];
  let totalDataBytes = 0;
  for (let i = 0; i < numTables; i++) {
    const recPos = fontOffset + 12 + i * 16;
    const tag = buf.subarray(recPos, recPos + 4);
    const checkSum = buf.readUInt32BE(recPos + 4);
    const origOffset = buf.readUInt32BE(recPos + 8);
    const length = buf.readUInt32BE(recPos + 12);
    if (origOffset + length > buf.length) return null;
    const paddedLength = (length + 3) & ~3;
    tables.push({ tag, checkSum, origOffset, length, paddedLength });
    totalDataBytes += paddedLength;
  }

  const headerSize = 12 + numTables * 16;
  const out = Buffer.alloc(headerSize + totalDataBytes);
  buf.copy(out, 0, fontOffset, fontOffset + 12);
  let writeCursor = headerSize;
  for (let i = 0; i < tables.length; i++) {
    const t = tables[i];
    const recOut = 12 + i * 16;
    t.tag.copy(out, recOut);
    out.writeUInt32BE(t.checkSum, recOut + 4);
    out.writeUInt32BE(writeCursor, recOut + 8);
    out.writeUInt32BE(t.length, recOut + 12);
    if (t.length > 0) buf.copy(out, writeCursor, t.origOffset, t.origOffset + t.length);
    writeCursor += t.paddedLength;
  }
  return out;
}

// MUST point to the STATIC TrueType Regular build — NEVER `NotoSansTC[wght].ttf` (Variable Font)!
const NOTO_SANS_TC_STATIC_TTF_URL =
  'https://github.com/google/fonts/raw/main/ofl/notosanstc/static/NotoSansTC-Regular.ttf';

function isStaticTtfFile(filePath: string): boolean {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return false;
    if (fs.statSync(filePath).size < 100_000) return false;
    const buf = fs.readFileSync(filePath);
    return detectFontBufferKind(buf) === 'ttf' && !isVariableFontBuffer(buf);
  } catch {
    return false;
  }
}

/**
 * Resolves a STATIC (non-variable) Traditional Chinese `.ttf` / `.otf` font file for ADV engines
 * (Artemis bundled font replacement). Strictly rejects OpenType Variable Fonts (`fvar`) which crash
 * legacy 2015–2018 Windows Artemis FreeType font rasterizers upon entering ADV dialogue mode.
 */
export async function resolveTcFontForAdv(
  assetsDir: string,
  customFontPath = '',
): Promise<string | undefined> {
  if (customFontPath.trim()) {
    const p = path.resolve(customFontPath.trim());
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        const buf = fs.readFileSync(p);
        const kind = detectFontBufferKind(buf);
        if ((kind === 'ttf' || kind === 'otf') && !isVariableFontBuffer(buf)) {
          return p;
        }
      }
    } catch {
      // fall through
    }
  }

  const cacheDir = path.join(assetsDir, 'fonts');
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
  } catch {
    // ignore
  }

  // 1. Prefer cached STATIC TrueType `.ttf` — auto-evict any stale variable font downloaded by v3.0.11!
  const cachedTtf = path.join(cacheDir, 'NotoSansTC-Regular.ttf');
  if (fs.existsSync(cachedTtf)) {
    if (isStaticTtfFile(cachedTtf)) {
      return cachedTtf;
    }
    try {
      fs.unlinkSync(cachedTtf);
    } catch {
      // ignore eviction error
    }
  }

  // 2. Offline native Windows Microsoft JhengHei (`msjh.ttc`) unpacked to static `.ttf`
  const cachedMsjh = path.join(cacheDir, 'msjh-static.ttf');
  if (isStaticTtfFile(cachedMsjh)) {
    return cachedMsjh;
  }

  const winRoot = process.env.WINDIR || 'C:\\Windows';
  const msjhTtcPath = path.join(winRoot, 'Fonts', 'msjh.ttc');
  try {
    if (fs.existsSync(msjhTtcPath) && fs.statSync(msjhTtcPath).isFile()) {
      const ttcBuf = fs.readFileSync(msjhTtcPath);
      const unpacked = extractStandaloneTtfFromTtc(ttcBuf, 0);
      if (unpacked && unpacked.length > 100_000 && detectFontBufferKind(unpacked) === 'ttf' && !isVariableFontBuffer(unpacked)) {
        const tmp = `${cachedMsjh}.tmp.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmp, unpacked);
        fs.renameSync(tmp, cachedMsjh);
        return cachedMsjh;
      }
    }
  } catch {
    // fall through
  }

  const localTtfCandidates = [
    path.join(winRoot, 'Fonts', 'NotoSansTC-Regular.ttf'),
    '/usr/share/fonts/truetype/noto/NotoSansTC-Regular.ttf',
  ];
  for (const cand of localTtfCandidates) {
    if (isStaticTtfFile(cand)) return cand;
  }

  // 3. Fetch genuine STATIC TrueType Noto Sans TC once (fast timeout, strictly non-variable)
  try {
    const resp = await fetch(NOTO_SANS_TC_STATIC_TTF_URL, { redirect: 'follow', signal: AbortSignal.timeout(20_000) });
    if (resp.ok) {
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length > 100_000 && detectFontBufferKind(buf) === 'ttf' && !isVariableFontBuffer(buf)) {
        const tmp = `${cachedTtf}.tmp.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, cachedTtf);
        return cachedTtf;
      }
    }
  } catch {
    // fall through to offline static TTF or OTF
  }

  // 4. Offline Windows built-in static Traditional Chinese TrueType (`kaiu.ttf`)
  const kaiuPath = path.join(winRoot, 'Fonts', 'kaiu.ttf');
  if (isStaticTtfFile(kaiuPath)) {
    return kaiuPath;
  }

  // 5. Fallback to static OpenType `.otf` (used ONLY for `.otf` slots, never stuffed into `.ttf`)
  try {
    return await ensureNotoSansTc(assetsDir, customFontPath);
  } catch {
    const otfCandidates = [
      path.join(winRoot, 'Fonts', 'NotoSansTC-Regular.otf'),
      '/usr/share/fonts/opentype/noto/NotoSansTC-Regular.otf',
    ];
    for (const cand of otfCandidates) {
      try {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile() && fs.statSync(cand).size > 100_000) {
          const buf = fs.readFileSync(cand);
          if (detectFontBufferKind(buf) === 'otf' && !isVariableFontBuffer(buf)) return cand;
        }
      } catch {
        // try next
      }
    }
    return undefined;
  }
}

function safeOverwriteFile(src: string, dst: string): void {
  if (fs.existsSync(dst)) {
    try {
      fs.chmodSync(dst, 0o666);
    } catch {
      // ignore chmod failures on restricted filesystems
    }
  }
  try {
    fs.copyFileSync(src, dst);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') {
      throw err;
    }
  }
  // Fallback for Windows read-only / cross-drive / ACL copyfile EPERM errors
  const bytes = fs.readFileSync(src);
  try {
    fs.writeFileSync(dst, bytes);
    return;
  } catch {
    const tmp = `${dst}.faptool.${process.pid}.${Date.now()}`;
    try {
      fs.writeFileSync(tmp, bytes);
      try {
        if (fs.existsSync(dst)) fs.chmodSync(dst, 0o666);
      } catch {
        // ignore
      }
      fs.renameSync(tmp, dst);
    } catch (renameErr) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
      throw renameErr;
    }
  }
}

export function applyTcFont(
  gameRoot: string,
  tcFontPath: string,
): { fonts_dir: string; replaced_files: string[] } {
  if (!fs.existsSync(tcFontPath) || !fs.statSync(tcFontPath).isFile()) {
    throw new Error(`找不到繁體字型檔：${tcFontPath}`);
  }

  const dataDir = findDataDir(gameRoot);
  const fontsDir = findFontsDir(gameRoot);
  const replaced: string[] = [];
  let firstErr: unknown = null;

  const targets = new Set<string>([path.join(fontsDir, 'mplus-1m-regular.ttf')]);
  for (const name of fs.readdirSync(fontsDir)) {
    const lower = name.toLowerCase();
    if (SKIP_NON_TEXT_FONT_RE.test(lower)) continue;
    if ((lower.endsWith('.ttf') || lower.endsWith('.otf')) && !lower.endsWith('.bak')) {
      targets.add(path.join(fontsDir, name));
    }
  }

  const sysJson = path.join(dataDir, 'System.json');
  if (fs.existsSync(sysJson)) {
    try {
      const sysData = JSON.parse(fs.readFileSync(sysJson, 'utf8').replace(/^\uFEFF/, ''));
      const rawMzFontName = sysData?.advanced?.mainFontFilename;
      const mzFontName = typeof rawMzFontName === 'string' ? path.basename(rawMzFontName.trim()) : '';
      if (mzFontName && !SKIP_NON_TEXT_FONT_RE.test(mzFontName)) {
        targets.add(path.join(fontsDir, mzFontName));
      }
    } catch {
      // ignore
    }
  }

  for (const target of targets) {
    try {
      const bak = `${target}.bak`;
      if (fs.existsSync(target) && !fs.existsSync(bak)) {
        safeOverwriteFile(target, bak);
      }
      safeOverwriteFile(tcFontPath, target);
      const base = path.basename(target);
      if (!replaced.includes(base)) replaced.push(base);
    } catch (err) {
      if (!firstErr) firstErr = err;
    }
  }

  if (replaced.length === 0 && firstErr) {
    throw firstErr;
  }

  return { fonts_dir: fontsDir, replaced_files: replaced };
}

export function restoreTcFont(gameRoot: string): number {
  const fontsDir = findFontsDir(gameRoot);
  let restored = 0;
  for (const name of fs.readdirSync(fontsDir)) {
    if (name.endsWith('.bak')) {
      safeOverwriteFile(path.join(fontsDir, name), path.join(fontsDir, name.slice(0, -4)));
      restored++;
    }
  }
  return restored;
}
