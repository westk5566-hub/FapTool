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

const NOTO_SANS_TC_TTF_URL =
  'https://github.com/google/fonts/raw/main/ofl/notosanstc/NotoSansTC%5Bwght%5D.ttf';

/**
 * Resolves a Traditional Chinese `.ttf` / `.otf` font file for ADV engines (Artemis bundled font
 * replacement). Prefers a genuine TrueType `.ttf` when available (for maximum compatibility with
 * 2015–2018 Windows Artemis TrueType loaders), then falls back cleanly to cached Noto Sans TC or
 * Windows Traditional Chinese TrueType fonts (`kaiu.ttf`).
 */
export async function resolveTcFontForAdv(
  assetsDir: string,
  customFontPath = '',
): Promise<string | undefined> {
  if (customFontPath.trim()) {
    const p = path.resolve(customFontPath.trim());
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }

  const cacheDir = path.join(assetsDir, 'fonts');
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
  } catch {
    // ignore
  }

  // 1. Prefer cached or system TrueType `.ttf` first (avoids stuffing CFF `OTTO` into `.ttf` slots)
  const cachedTtf = path.join(cacheDir, 'NotoSansTC-Regular.ttf');
  if (fs.existsSync(cachedTtf) && fs.statSync(cachedTtf).size > 100_000) {
    try {
      const fd = fs.openSync(cachedTtf, 'r');
      const head = Buffer.alloc(16);
      fs.readSync(fd, head, 0, 16, 0);
      fs.closeSync(fd);
      if (detectFontBufferKind(head) === 'ttf') return cachedTtf;
    } catch {
      // ignore
    }
  }

  const winRoot = process.env.WINDIR || 'C:\\Windows';
  const localTtfCandidates = [
    path.join(winRoot, 'Fonts', 'NotoSansTC-Regular.ttf'),
    '/usr/share/fonts/truetype/noto/NotoSansTC-Regular.ttf',
  ];
  for (const cand of localTtfCandidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile() && fs.statSync(cand).size > 100_000) {
        return cand;
      }
    } catch {
      // try next
    }
  }

  // Try fetching genuine TrueType Noto Sans TC once (fast timeout)
  try {
    const resp = await fetch(NOTO_SANS_TC_TTF_URL, { redirect: 'follow', signal: AbortSignal.timeout(20_000) });
    if (resp.ok) {
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length > 100_000 && detectFontBufferKind(buf) === 'ttf') {
        const tmp = `${cachedTtf}.tmp.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, cachedTtf);
        return cachedTtf;
      }
    }
  } catch {
    // fall through to existing OTF or system TTF
  }

  // Offline / fallback: Windows built-in Traditional Chinese TrueType (`kaiu.ttf`) before OTF
  const kaiuPath = path.join(winRoot, 'Fonts', 'kaiu.ttf');
  try {
    if (fs.existsSync(kaiuPath) && fs.statSync(kaiuPath).isFile() && fs.statSync(kaiuPath).size > 100_000) {
      return kaiuPath;
    }
  } catch {
    // ignore
  }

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
          return cand;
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
