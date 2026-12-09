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
      return cand;
    }
  }

  const target = path.join(cacheDir, 'NotoSansTC-Regular.otf');
  let lastErr: unknown = null;
  for (const url of [NOTO_SANS_TC_FALLBACK_URL, NOTO_SANS_TC_URL]) {
    try {
      const resp = await fetch(url, { redirect: 'follow' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const buf = Buffer.from(await resp.arrayBuffer());
      fs.writeFileSync(target, buf);
      return target;
    } catch (err) {
      lastErr = err;
    }
  }

  throw new Error(
    `自動下載思源黑體失敗 (${String(lastErr)})。請手動下載繁體 .ttf/.otf 字型並於設定中指定路徑。`,
  );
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

  const targets = new Set<string>([path.join(fontsDir, 'mplus-1m-regular.ttf')]);
  for (const name of fs.readdirSync(fontsDir)) {
    const lower = name.toLowerCase();
    if ((lower.endsWith('.ttf') || lower.endsWith('.otf')) && !lower.endsWith('.bak')) {
      targets.add(path.join(fontsDir, name));
    }
  }

  for (const target of targets) {
    const bak = `${target}.bak`;
    if (fs.existsSync(target) && !fs.existsSync(bak)) {
      fs.copyFileSync(target, bak);
    }
    fs.copyFileSync(tcFontPath, target);
    replaced.push(path.basename(target));
  }

  const sysJson = path.join(dataDir, 'System.json');
  if (fs.existsSync(sysJson)) {
    try {
      const sysData = JSON.parse(fs.readFileSync(sysJson, 'utf8').replace(/^\uFEFF/, ''));
      const mzFontName = sysData?.advanced?.mainFontFilename;
      if (typeof mzFontName === 'string' && mzFontName) {
        const mzTarget = path.join(fontsDir, mzFontName);
        const mzBak = `${mzTarget}.bak`;
        if (fs.existsSync(mzTarget) && !fs.existsSync(mzBak)) {
          fs.copyFileSync(mzTarget, mzBak);
        }
        fs.copyFileSync(tcFontPath, mzTarget);
        if (!replaced.includes(mzFontName)) replaced.push(mzFontName);
      }
    } catch {
      // ignore
    }
  }

  return { fonts_dir: fontsDir, replaced_files: replaced };
}

export function restoreTcFont(gameRoot: string): number {
  const fontsDir = findFontsDir(gameRoot);
  let restored = 0;
  for (const name of fs.readdirSync(fontsDir)) {
    if (name.endsWith('.bak')) {
      fs.copyFileSync(path.join(fontsDir, name), path.join(fontsDir, name.slice(0, -4)));
      restored++;
    }
  }
  return restored;
}
