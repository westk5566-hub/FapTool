/**
 * ADV Script-to-Novel Structurer & Traditional Chinese PDF Generator.
 *
 * Reconstructs translated ADV scripts (KiriKiri .ks / .xp3, TyranoScript .ks, Ren'Py .rpy,
 * Artemis .ast — plus fallback chaptered dialogue export for RPG Maker / WOLF RPG) into a
 * clean, book-formatted Traditional Chinese novel PDF saved directly inside the game folder.
 *
 * Bundling & Offline Design:
 * - Uses 100% pure JS `pdf-lib` + `@pdf-lib/fontkit` (zero native addons, zero __dirname asset
 *   lookups, bundles cleanly into single-file `release-build/app/server.cjs` via esbuild).
 * - Built-in pure-TS `.ttc` -> `.ttf` unpacker (`extractTtfFromTtc`) so Windows `msjh.ttc`
 *   (Microsoft JhengHei) and macOS `PingFang.ttc` work offline immediately without downloads,
 *   alongside cached/downloaded `NotoSansTC-Regular.otf` (`ensureNotoSansTc`).
 */

import fs from 'node:fs';
import path from 'node:path';
import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import {
  collectAdvScripts,
  decodeScriptBuffer,
  inspectAdvGame,
  readAdvGameTitle,
  splitKsTextLine,
  type AdvCollectedScript,
  type AdvEngine,
} from './advParser';
import { isArtemisAsbBuffer, parseArtemisAsbToNovelBlocks } from './artemisAsb';
import { ensureNotoSansTc } from './fontManager';
import type { TextEntry } from './rpgmParser';

export type NovelBlock =
  | { kind: 'heading'; title: string }
  | { kind: 'dialogue'; speaker?: string; text: string }
  | { kind: 'narration'; text: string }
  | { kind: 'choice'; options: string[] }
  | { kind: 'scene_break' };

export interface NovelChapter {
  id: string;
  index: number;
  title: string;
  sourceFile: string;
  blocks: NovelBlock[];
  translatedLineCount: number;
  totalLineCount: number;
  charCount: number;
}

export interface GenerateNovelPdfOptions {
  gameDir: string;
  translations: Record<string, string>;
  glossary?: Record<string, string>;
  assetsDir: string;
  customFontPath?: string;
  targetLang?: string;
  styleName?: string;
  gameTitle?: string;
  productCode?: string;
  fallbackEntries?: TextEntry[];
}

export interface GenerateNovelPdfResult {
  pdfPath: string;
  fileName: string;
  gameTitle: string;
  engine: string;
  chapterCount: number;
  lineCount: number;
  translatedLineCount: number;
  charCount: number;
  pageCount: number;
  bytesWritten: number;
}

const HAS_CJK_OR_ALPHA_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaffA-Za-z0-9]/;
const HAS_CJK_HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const HAS_JP_KANA_RE = /[\u3041-\u3096\u30a1-\u30fa]/;
const ASSET_LIKE_RE =
  /^[A-Za-z0-9_./\\-]+(?:\.(?:png|jpg|jpeg|webp|bmp|gif|ogg|wav|mp3|m4a|flac|mp4|webm|avi|wmv|ks|tjs|xp3|rpy|rpyc|ast|ttf|otf))$/i;

const NON_STORY_SCRIPT_BASENAME_RE =
  /^(?:first|macro\w*|macros\w*|config\w*|override\w*|afterinit\d*|default\w*|init\w*|initialize\w*|system\w*|kag\w*|tjs\w*|title\w*|cgmode\w*|cg_mode\w*|cg\d*|gallery\w*|replay\w*|recollection\w*|backlog\w*|saveload\w*|save\w*|load\w*|history\w*|rmenu\w*|menu\w*|hud\w*|ui_?\w*|button\w*|layer\w*|plugin\w*|plugins\w*|voice\w*|sound\w*|bgm\w*|se_?\w*|movie\w*|anim\w*|effect\w*|cutin\w*|quake\w*|charadef\w*|startup\w*|boot\w*|preload\w*|debug\w*|test\w*|staff\w*|credit\w*|screens|gui|options|define\w*|variables\w*|func\w*|sub_?\w*|util\w*|common_macro\w*|envinit\w*)\.(?:ks|rpy|ast)$/i;

const NON_STORY_DIR_PREFIX_RE = /^(?:system|plugin|plugins|kag3?|tyrano|macro|macros|ui|gui|anim|effect|movie)\//i;

const KAG_CODE_ARTIFACT_RE =
  /(?:\b(?:exp|storage|layer|page|time|left|top|visible|opacity|cond|target|macro|endmacro|eval|if|elsif|endif|iscript|endscript)\s*=|\b(?:sf|tf|f|mp|kag)\.[A-Za-z_]|\[\s*(?:if|elsif|else|endif|eval|macro|endmacro|image|freeimage|layopt|trans|wt|playse|playbgm|fadeout|wait|jump|call|return)\b)/i;

// KAG / KiriKiri speaker command macros: @nm t="雪風", [name text="雪風"], [chara_ptext name="雪風"], [talk name="雪風"], etc.
const KS_SPEAKER_CMD_RE =
  /^(?:@|\[)\s*(?:nm|name|chara_ptext|talk|speaker|cn|dispname|charaname|cname|chname|setname)\b([^\]]*?)(?:\]|\s*$)/i;
const KS_SPEAKER_CLEAR_CMD_RE =
  /^(?:@|\[)\s*(?:nm_hide|erasename|hidename|clearname|noname|narration)\b/i;
const KS_ATTR_PAIR_RE = /\b(t|text|name|n|chara|val|disp)\s*=\s*(?:(["'])((?:\\.|(?!\2).)*)\2|([^\s\]]+))/gi;

const KS_GLINK_LINE_RE = /^\s*(?:@glink\b|\[glink\b)([^\r\n]*)/i;
const KS_GLINK_TEXT_RE = /\btext\s*=\s*(["'])((?:\\.|(?!\1).)*)\1/i;

const KS_PAGE_BREAK_CMD_RE = /^(?:@|\[)\s*(?:p|cm|ct|er|np|plc|pcm)\b/i;
const KS_SCENE_CHANGE_CMD_RE = /^(?:@|\[)\s*(?:bg|fadeout|blackout|whiteout|mask|scene|daychange)\b/i;

const KINSOKU_NO_START = new Set(
  Array.from('，。、！？；：）」』】》〉〕〗〙〛…—～〜・·,.!?;:)]}”’％%°'),
);
const KINSOKU_NO_END = new Set(Array.from('（「『【《〈〔〖〘〚([{“‘'));

/**
 * Unpacks a single standalone TrueType (.ttf) font buffer from a TrueType Collection (.ttc / 'ttcf').
 * Allows `@pdf-lib/fontkit` and `pdf-lib` to embed Windows `msjh.ttc` / `mingliu.ttc` and macOS
 * `PingFang.ttc` directly offline without external conversion tools.
 */
export function extractTtfFromTtc(buf: Buffer, fontIndex = 0): Buffer {
  if (buf.length < 16 || buf.subarray(0, 4).toString('ascii') !== 'ttcf') {
    return buf;
  }
  const numFonts = buf.readUInt32BE(8);
  if (numFonts === 0) {
    throw new Error('無效的 TTC 字型集合檔（字型數為 0）');
  }
  const idx = Math.min(Math.max(0, fontIndex), numFonts - 1);
  const offsetTablePos = 12 + idx * 4;
  if (offsetTablePos + 4 > buf.length) {
    throw new Error('TTC 字型偏移索引超出檔案範圍');
  }
  const fontOffset = buf.readUInt32BE(offsetTablePos);
  if (fontOffset + 12 > buf.length) {
    throw new Error('TTC 子字型標頭超出檔案範圍');
  }

  const numTables = buf.readUInt16BE(fontOffset + 4);
  const recordsEnd = fontOffset + 12 + numTables * 16;
  if (numTables === 0 || recordsEnd > buf.length) {
    throw new Error('TTC 子字型資料表目錄無效');
  }

  interface TableSlice {
    tag: Buffer;
    checkSum: number;
    origOffset: number;
    length: number;
    paddedLength: number;
  }

  const tables: TableSlice[] = [];
  let totalDataBytes = 0;
  for (let i = 0; i < numTables; i++) {
    const recPos = fontOffset + 12 + i * 16;
    const tag = buf.subarray(recPos, recPos + 4);
    const checkSum = buf.readUInt32BE(recPos + 4);
    const origOffset = buf.readUInt32BE(recPos + 8);
    const length = buf.readUInt32BE(recPos + 12);
    if (origOffset + length > buf.length) {
      throw new Error(`TTC 資料表 ${tag.toString('ascii')} 超出檔案範圍`);
    }
    const paddedLength = (length + 3) & ~3;
    tables.push({ tag, checkSum, origOffset, length, paddedLength });
    totalDataBytes += paddedLength;
  }

  const headerSize = 12 + numTables * 16;
  const out = Buffer.alloc(headerSize + totalDataBytes);
  // Copy 12-byte OffsetTable (sfntVersion, numTables, searchRange, entrySelector, rangeShift)
  buf.copy(out, 0, fontOffset, fontOffset + 12);

  let writeCursor = headerSize;
  for (let i = 0; i < tables.length; i++) {
    const t = tables[i];
    const recOut = 12 + i * 16;
    t.tag.copy(out, recOut);
    out.writeUInt32BE(t.checkSum, recOut + 4);
    out.writeUInt32BE(writeCursor, recOut + 8);
    out.writeUInt32BE(t.length, recOut + 12);
    if (t.length > 0) {
      buf.copy(out, writeCursor, t.origOffset, t.origOffset + t.length);
    }
    writeCursor += t.paddedLength;
  }

  return out;
}

function prepareEmbeddableFontBytes(rawBuf: Buffer): Buffer {
  if (rawBuf.length >= 16 && rawBuf.subarray(0, 4).toString('ascii') === 'ttcf') {
    return extractTtfFromTtc(rawBuf, 0);
  }
  return rawBuf;
}

/**
 * Unpacks `.ttc` if needed and verifies via `@pdf-lib/fontkit` that the SFNT buffer uses
 * genuine TrueType (`glyf`) vector Bézier outlines for Traditional Chinese glyphs (`中`, `繁`).
 *
 * CRITICAL: `pdf-lib` + `@pdf-lib/fontkit` corrupts CID-keyed OpenType CFF (`.otf`) fonts
 * (producing garbled/mojibake CJK glyphs in both `subset: true` and `subset: false` modes).
 * Requiring `glyf` TrueType outlines ensures 100% accurate CJK rendering across all PDF viewers.
 */
export function prepareValidCjkFontBytes(
  rawBuf: Buffer,
  opts: { allowVariable?: boolean } = {},
): Buffer | null {
  if (!rawBuf || rawBuf.length < 4096) return null;
  const tag = rawBuf.subarray(0, 4).toString('ascii');
  const isTtf = rawBuf[0] === 0x00 && rawBuf[1] === 0x01 && rawBuf[2] === 0x00 && rawBuf[3] === 0x00;
  if (!isTtf && tag !== 'true' && tag !== 'ttcf') {
    return null;
  }
  try {
    const prepared = prepareEmbeddableFontBytes(rawBuf);
    const fkFont = fontkit.create(prepared) as unknown as {
      hasGlyphForCodePoint?: (cp: number) => boolean;
      glyphForCodePoint?: (cp: number) => { path?: { commands?: unknown[] } };
      directory?: { tables?: Record<string, unknown> };
    };
    const tables = fkFont?.directory?.tables || {};
    const hasGlyf = Boolean(tables['glyf']);
    if (!hasGlyf) {
      return null;
    }
    if (!opts.allowVariable && tables['fvar']) {
      return null;
    }
    if (typeof fkFont.hasGlyphForCodePoint === 'function') {
      if (!fkFont.hasGlyphForCodePoint(0x4e2d) || !fkFont.hasGlyphForCodePoint(0x7e41)) {
        return null;
      }
    }
    if (typeof fkFont.glyphForCodePoint === 'function') {
      const glyph = fkFont.glyphForCodePoint(0x7e41); // '繁'
      const cmds = glyph?.path?.commands;
      if (!Array.isArray(cmds) || cmds.length === 0) {
        return null;
      }
    }
    return prepared;
  } catch {
    return null;
  }
}

const NOVEL_TRUETYPE_FONT_URLS: Array<{ fileName: string; url: string; allowVariable?: boolean }> = [
  {
    fileName: 'LXGWWenKaiTC-Regular.ttf',
    url: 'https://cdn.jsdelivr.net/gh/lxgw/LxgwWenKaiTC@main/fonts/TTF/LXGWWenKaiTC-Regular.ttf',
  },
  {
    fileName: 'LXGWWenKaiTC-Regular.ttf',
    url: 'https://raw.githubusercontent.com/lxgw/LxgwWenKaiTC/main/fonts/TTF/LXGWWenKaiTC-Regular.ttf',
  },
  {
    fileName: 'NotoSansTC-Variable.ttf',
    url: 'https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/notosanstc/NotoSansTC%5Bwght%5D.ttf',
    allowVariable: true,
  },
  {
    fileName: 'NotoSansTC-Variable.ttf',
    url: 'https://raw.githubusercontent.com/google/fonts/main/ofl/notosanstc/NotoSansTC%5Bwght%5D.ttf',
    allowVariable: true,
  },
];

let cachedDefaultCjkFont: { fontBytes: Buffer; fontSource: string } | null = null;

/**
 * Resolves an embeddable TrueType (`glyf`) Traditional Chinese / CJK font buffer (.ttf / unpacked .ttc)
 * with offline OS font priority (Windows `msjh.ttc` / `kaiu.ttf`, macOS `PingFang.ttc`) and automatic
 * static TrueType `LXGWWenKaiTC-Regular.ttf` download fallback.
 */
export async function resolveNovelCjkFontBytes(
  assetsDir: string,
  customFontPath = '',
): Promise<{ fontBytes: Buffer; fontSource: string }> {
  // 1. Explicit user-configured custom TrueType font path
  if (customFontPath.trim()) {
    const resolved = path.resolve(customFontPath.trim());
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      const raw = fs.readFileSync(resolved);
      const valid =
        prepareValidCjkFontBytes(raw, { allowVariable: false }) ||
        prepareValidCjkFontBytes(raw, { allowVariable: true });
      if (valid) {
        return { fontBytes: valid, fontSource: path.basename(resolved) };
      }
    }
  } else if (cachedDefaultCjkFont) {
    return cachedDefaultCjkFont;
  }

  // 2. Cached static TrueType CJK font in <assetsDir>/fonts/ or workspace <cwd>/data/assets/fonts/
  const fontDirs = Array.from(
    new Set([path.join(assetsDir, 'fonts'), path.resolve(process.cwd(), 'data', 'assets', 'fonts')]),
  );
  for (const allowVariable of [false, true]) {
    for (const cacheDir of fontDirs) {
      for (const name of [
        'LXGWWenKaiTC-Regular.ttf',
        'NotoSansTC-Regular.ttf',
        'NotoSansCJKtc-Regular.ttf',
        'NotoSansTC-Variable.ttf',
      ]) {
        const cand = path.join(cacheDir, name);
        if (fs.existsSync(cand) && fs.statSync(cand).isFile() && fs.statSync(cand).size > 100_000) {
          const valid = prepareValidCjkFontBytes(fs.readFileSync(cand), { allowVariable });
          if (valid) {
            const result = { fontBytes: valid, fontSource: name };
            if (!customFontPath.trim()) cachedDefaultCjkFont = result;
            return result;
          }
        }
      }
    }
  }

  // 3. Offline local OS TrueType (`glyf`) CJK fonts (Windows / macOS / Linux)
  const winFontsDir = path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts');
  const systemCandidates = [
    path.join(winFontsDir, 'msjh.ttc'), // Microsoft JhengHei (微軟正黑體, TrueType glyf on Windows 10/11)
    path.join(winFontsDir, 'kaiu.ttf'), // DFKai-SB (標楷體, TrueType glyf)
    path.join(winFontsDir, 'mingliu.ttc'), // MingLiU / PMingLiU (新細明體, TrueType glyf)
    path.join(winFontsDir, 'msyh.ttc'), // Microsoft YaHei (TrueType glyf)
    path.join(winFontsDir, 'YuGothR.ttc'),
    path.join(winFontsDir, 'msgothic.ttc'),
    '/System/Library/Fonts/PingFang.ttc',
    '/System/Library/Fonts/STHeiti Medium.ttc',
    '/Library/Fonts/Arial Unicode.ttf',
    '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf',
    '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
    '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc',
  ];

  for (const sysPath of systemCandidates) {
    try {
      if (fs.existsSync(sysPath) && fs.statSync(sysPath).isFile() && fs.statSync(sysPath).size > 100_000) {
        const valid = prepareValidCjkFontBytes(fs.readFileSync(sysPath), { allowVariable: false });
        if (valid) {
          const result = { fontBytes: valid, fontSource: path.basename(sysPath) };
          if (!customFontPath.trim()) cachedDefaultCjkFont = result;
          return result;
        }
      }
    } catch {
      // Try next font candidate
    }
  }

  // 4. Download & cache a static TrueType (`glyf`) Traditional Chinese font (LXGW WenKai TC / Noto Sans TC TTF)
  const cacheDir = path.join(assetsDir, 'fonts');
  fs.mkdirSync(cacheDir, { recursive: true });
  let lastErr: unknown = null;
  for (const cand of NOVEL_TRUETYPE_FONT_URLS) {
    try {
      const resp = await fetch(cand.url, { redirect: 'follow', signal: AbortSignal.timeout(45_000) });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const buf = Buffer.from(await resp.arrayBuffer());
      const valid = prepareValidCjkFontBytes(buf, { allowVariable: Boolean(cand.allowVariable) });
      if (!valid) throw new Error('字型缺少 TrueType 繁體向量輪廓');
      const target = path.join(cacheDir, cand.fileName);
      const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, target);
      const result = { fontBytes: valid, fontSource: cand.fileName };
      if (!customFontPath.trim()) cachedDefaultCjkFont = result;
      return result;
    } catch (err) {
      lastErr = err;
    }
  }

  // Last-resort check if ensureNotoSansTc provides a TrueType file
  try {
    const fallbackPath = await ensureNotoSansTc(assetsDir, '');
    const valid = prepareValidCjkFontBytes(fs.readFileSync(fallbackPath), { allowVariable: true });
    if (valid) {
      const result = { fontBytes: valid, fontSource: path.basename(fallbackPath) };
      if (!customFontPath.trim()) cachedDefaultCjkFont = result;
      return result;
    }
  } catch {
    // ignore
  }

  throw new Error(
    `找不到可用的 TrueType (.ttf/.ttc) 繁體中文字型，且自動下載失敗 (${String(lastErr)})。請於設定中指定本機 TrueType 繁體字型（例如 C:\\Windows\\Fonts\\msjh.ttc 或 kaiu.ttf）。`,
  );
}

function applyGlossaryFallback(text: string, glossary?: Record<string, string>): string {
  if (!text || !glossary) return text;
  const entries = Object.entries(glossary).filter(([k, v]) => k && v && k !== v);
  if (entries.length === 0) return text;
  entries.sort((a, b) => b[0].length - a[0].length);
  let out = text;
  for (const [src, dst] of entries) {
    if (out.includes(src)) {
      out = out.split(src).join(dst);
    }
  }
  return out;
}

/**
 * Strips all KAG / TyranoScript / Ren'Py / WOLF / RPGM inline control tags for clean novel reading.
 */
export function cleanAdvTextForNovel(raw: string): string {
  if (!raw) return '';
  let s = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  // [ch text="♥"] -> ♥
  s = s.replace(/\[ch\b[^\]]*?\btext\s*=\s*(?:(["'])(.*?)\1|([^\s\]]+))[^\]]*\]/gi, (_m, _q, g1, g2) =>
    String(g1 ?? g2 ?? ''),
  );

  // WOLF / RPGM furigana: \r[漢字,かな] -> 漢字
  s = s.replace(/\\r\[([^,\]]+),[^\]]*\]/gi, '$1');

  // KAG line-break tags -> newline
  s = s.replace(/\[(?:r|lr)\]/gi, '\n');
  s = s.replace(/\{p(?:=[^}]*)?\}/gi, '\n');

  // Strip ALL KAG / TyranoScript command tags [tag ...] (preserving full-width 【...】 brackets)
  s = s.replace(/\[(?:\/?[A-Za-z_][A-Za-z0-9_:-]*(?:\s+[^\]]*)?)\]/g, '');

  // Strip Ren'Py inline text tags: {b}, {/b}, {color=#fff}, {w}, {nw}, {fast}, {cps=20}, etc.
  s = s.replace(
    /\{(?:\/?(?:b|i|u|s|plain|fast|nw|done|cps|color|size|alpha|font|outlinecolor|k|rb|rt|space|vspace|image|a)\b(?:=[^}]*)?|w(?:=[^}]*)?)\}/gi,
    '',
  );

  // Strip RPGM / WOLF control codes if fallback entries are passed
  s = s.replace(/\\[CNIVGcnivg]\[\d+\]/g, '');
  s = s.replace(/\\cself\[\d+\]|\\cdb\[[^\]]+\]|\\f\[[^\]]*\]|\\s\[\d+\]/gi, '');
  s = s.replace(/\\[.!|^><{}]/g, '');
  // Strip trailing KAG macro line-continuation backslash
  s = s.replace(/[ \t]*\\[ \t]*$/gm, '');

  // Collapse excessive blank lines & trim outer spaces per line while preserving internal spacing
  const cleanedLines = s
    .split('\n')
    .map((ln) => ln.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufeff]/g, '').trim())
    .filter((ln) => Boolean(ln) && !KAG_CODE_ARTIFACT_RE.test(ln));

  return cleanedLines.join('\n').trim();
}

const HIRAGANA_GLOBAL_RE = /[\u3041-\u3096]/g;

function normalizeNovelPunctuation(text: string): string {
  return text
    .replace(/「{2,}/g, '「')
    .replace(/」{2,}/g, '」')
    .replace(/『{2,}/g, '『')
    .replace(/』{2,}/g, '』')
    .replace(/\.{3,}/g, '……')
    .replace(/([，。！？；：、…]) +(?=[\u3000-\u9fff「『（【])/g, '$1');
}

/**
 * Joins single `\n` wraps (ADV textbox `[r]` wraps) smoothly into flowing prose
 * while preserving explicit blank-line paragraph breaks (`\n\n`).
 */
export function mergeSoftLineBreaks(text: string): string {
  if (!text) return '';
  const paragraphs = text.split(/\n{2,}/);
  const mergedParas: string[] = [];
  for (const para of paragraphs) {
    const subLines = para
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (subLines.length === 0) continue;
    let combined = subLines[0];
    for (let i = 1; i < subLines.length; i++) {
      const next = subLines[i];
      const needSpace = /[A-Za-z0-9]$/.test(combined) && /^[A-Za-z0-9]/.test(next);
      combined += needSpace ? ` ${next}` : next;
    }
    mergedParas.push(normalizeNovelPunctuation(combined));
  }
  return mergedParas.join('\n').trim();
}

function lookupTranslationValue(raw: string, transMap: Map<string, string>): string | undefined {
  if (!raw || transMap.size === 0) return undefined;
  const noRuby = raw.replace(/\[ruby\b[^\]]*\]/gi, '').replace(/\[endruby\]/gi, '');
  const noCont = raw.replace(/[ \t]*\\[ \t]*$/gm, '');
  const cleaned = cleanAdvTextForNovel(raw);
  const collapsed = cleaned.replace(/\s+/g, ' ').trim();
  const candidates = [raw, raw.trim(), noCont, noCont.trim(), noRuby, noRuby.trim(), cleaned, collapsed];
  for (const key of candidates) {
    if (!key) continue;
    const hit = transMap.get(key);
    if (hit && hit.trim()) {
      return hit;
    }
  }
  return undefined;
}

function looksLikeUntranslatedJpTranslation(src: string, dst: string): boolean {
  const sTrim = src.trim();
  const dTrim = dst.trim();
  if (!dTrim) return true;
  if (sTrim && dTrim === sTrim && HAS_JP_KANA_RE.test(dTrim)) return true;
  // Traditional Chinese novel translations should not contain multi-character Hiragana phrases/particles
  const hiraganaHits = dTrim.match(HIRAGANA_GLOBAL_RE);
  if (hiraganaHits && hiraganaHits.length >= 4) return true;
  return false;
}

function resolveLineTranslation(
  sourceCore: string,
  transMap: Map<string, string>,
  glossary?: Record<string, string>,
): { text: string; isTranslated: boolean } {
  const exact = lookupTranslationValue(sourceCore, transMap);
  if (exact && exact.trim()) {
    const cleaned = cleanAdvTextForNovel(exact);
    if (cleaned && !looksLikeUntranslatedJpTranslation(sourceCore, cleaned)) {
      return { text: mergeSoftLineBreaks(cleaned), isTranslated: true };
    }
    return { text: mergeSoftLineBreaks(cleaned || exact.trim()), isTranslated: false };
  }

  // Handle combined multi-line strings containing `[r]` / `\n` where lines were translated individually
  if (transMap.size > 0 && /\[(?:r|lr)\]|\n/i.test(sourceCore)) {
    const segs = sourceCore
      .replace(/\[(?:r|lr)\]/gi, '\n')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    if (segs.length > 1) {
      const resolvedSegs: string[] = [];
      let anyHit = false;
      for (const seg of segs) {
        const subHit = lookupTranslationValue(seg, transMap);
        if (subHit && subHit.trim()) {
          const cleanedSub = cleanAdvTextForNovel(subHit);
          if (cleanedSub && !looksLikeUntranslatedJpTranslation(seg, cleanedSub)) {
            resolvedSegs.push(cleanedSub);
            anyHit = true;
          }
        } else {
          const cleanedSrcSeg = cleanAdvTextForNovel(seg);
          const glossSeg = applyGlossaryFallback(cleanedSrcSeg, glossary);
          if (glossSeg && !HAS_JP_KANA_RE.test(glossSeg)) {
            resolvedSegs.push(glossSeg);
          }
        }
      }
      if (anyHit && resolvedSegs.length > 0) {
        return { text: mergeSoftLineBreaks(resolvedSegs.join('\n')), isTranslated: true };
      }
    }
  }

  const cleanedSrc = cleanAdvTextForNovel(sourceCore);
  if (!cleanedSrc) {
    return { text: '', isTranslated: false };
  }
  const glossed = applyGlossaryFallback(cleanedSrc, glossary);
  // Glossary substitution alone must NOT mark a sentence containing remaining Japanese Kana as translated
  const hasKana = HAS_JP_KANA_RE.test(glossed);
  const isTranslated = !hasKana && (glossed !== cleanedSrc || HAS_CJK_HAN_RE.test(glossed));
  return { text: mergeSoftLineBreaks(glossed), isTranslated };
}

function resolveSpeakerName(
  rawSpeaker: string,
  transMap: Map<string, string>,
  glossary?: Record<string, string>,
  requireTranslated = false,
): string {
  const noRuby = rawSpeaker.replace(/\[ruby\b[^\]]*\]/gi, '').replace(/\[endruby\]/gi, '');
  const trimmed = noRuby.replace(/^【|】$/g, '').trim();
  if (!trimmed) return '';
  if (glossary && glossary[trimmed]) {
    const gVal = glossary[trimmed].trim();
    if (gVal && (!requireTranslated || !HAS_JP_KANA_RE.test(gVal))) {
      return gVal;
    }
  }
  const direct =
    lookupTranslationValue(trimmed, transMap) ??
    lookupTranslationValue(`【${trimmed}】`, transMap);
  if (direct && direct.trim()) {
    const cleanDirect = cleanAdvTextForNovel(direct).replace(/^【|】$/g, '').trim();
    if (cleanDirect && !looksLikeUntranslatedJpTranslation(trimmed, cleanDirect)) {
      return cleanDirect;
    }
  }
  const fallback = cleanAdvTextForNovel(applyGlossaryFallback(trimmed, glossary))
    .replace(/^【|】$/g, '')
    .trim();
  if (requireTranslated && HAS_JP_KANA_RE.test(fallback)) {
    return '';
  }
  return fallback;
}

function extractKsCommandSpeaker(trimmedLine: string): { matched: true; speaker: string | null } | { matched: false } {
  if (KS_SPEAKER_CLEAR_CMD_RE.test(trimmedLine)) {
    return { matched: true, speaker: null };
  }
  const m = KS_SPEAKER_CMD_RE.exec(trimmedLine);
  if (!m) return { matched: false };
  const attrs = m[1] || '';
  if (!attrs.trim()) {
    return { matched: true, speaker: null };
  }
  KS_ATTR_PAIR_RE.lastIndex = 0;
  let pair: RegExpExecArray | null;
  while ((pair = KS_ATTR_PAIR_RE.exec(attrs)) !== null) {
    const val = (pair[3] ?? pair[4] ?? '').trim();
    if (!val || val === '""' || val === "''" || val.toLowerCase() === 'none' || val.toLowerCase() === 'null') {
      return { matched: true, speaker: null };
    }
    if (!ASSET_LIKE_RE.test(val)) {
      return { matched: true, speaker: val };
    }
  }
  return { matched: false };
}

function splitInlineSpeakerPrefix(
  lineText: string,
): { speaker: string; body: string } | null {
  // Pattern 1: 【雪風】「……」 or 【雪風】 ……
  const bracketed = /^【([^】\r\n]{1,18})】\s*(.+)$/s.exec(lineText);
  if (bracketed) {
    return { speaker: bracketed[1].trim(), body: bracketed[2].trim() };
  }
  // Pattern 2: 雪風「……」 or 雪風『……』 or 雪風（……） (short speaker token directly before quote)
  const quoted = /^([^\s「『（(【】、，。！？…―—:：;；]{1,12})\s*([「『（].+)$/s.exec(lineText);
  if (quoted) {
    const cand = quoted[1].trim();
    // Avoid misclassifying common sentence openings like すると「...」 / そして「...」 / しかし「...」 / 突然「...」 / 一方「...」
    if (
      !/^(?:すると|そして|しかし|だが|けれど|突然|一方|やがて|ちなみに|つまり|たとえば|なお|ただ|もし|なぜなら|それから|その後|しばらくして|突然、|此時|這時|突然間|然而|不過|接著|隨後|同時|另外|順帶一提)$/.test(
        cand,
      )
    ) {
      return { speaker: cand, body: quoted[2].trim() };
    }
  }
  return null;
}

function hasUnclosedCjkQuote(text: string): boolean {
  const pairs: Array<[string, string]> = [
    ['「', '」'],
    ['『', '』'],
  ];
  for (const [open, close] of pairs) {
    let depth = 0;
    for (const ch of text) {
      if (ch === open) depth++;
      else if (ch === close && depth > 0) depth--;
    }
    if (depth > 0) return true;
  }
  return false;
}

function formatChapterTitleFromPath(relPath: string, index: number, explicitHeading?: string): string {
  const base = path.posix.basename(relPath.replace(/\\/g, '/')).replace(/\.(?:ks|rpy|ast)$/i, '');
  const dir = path.posix.dirname(relPath.replace(/\\/g, '/'));
  const cleanHeading = explicitHeading ? cleanAdvTextForNovel(explicitHeading).replace(/[ \t\r\n]+/g, ' ').trim() : '';
  if (cleanHeading && cleanHeading.length <= 36) {
    return `第 ${String(index).padStart(2, '0')} 章　${cleanHeading}`;
  }
  const readableBase = base.replace(/^[_-]+|[_-]+$/g, '');
  if (HAS_JP_KANA_RE.test(readableBase)) {
    return `第 ${String(index).padStart(2, '0')} 章`;
  }
  if (dir && dir !== '.' && !/^(?:scenario|scn|script|scripts|game|data)$/i.test(dir)) {
    const lastDir = path.posix.basename(dir);
    if (!HAS_JP_KANA_RE.test(lastDir)) {
      return `第 ${String(index).padStart(2, '0')} 章　${lastDir} / ${readableBase}`;
    }
  }
  return `第 ${String(index).padStart(2, '0')} 章　${readableBase}`;
}

function computeScriptChapterSortRank(relPath: string): { group: number; key: string } {
  const norm = relPath.replace(/\\/g, '/').toLowerCase();
  const base = path.posix.basename(norm).replace(/\.(?:ks|rpy|ast)$/i, '');
  if (/^(?:00|op\b|opening|pro|prologue|intro|start)/.test(base)) {
    return { group: 0, key: norm };
  }
  if (/^(?:ed\b|ending|epi|epilogue|fin|finale|after)/.test(base)) {
    return { group: 2, key: norm };
  }
  if (/^(?:ex\b|extra|omake|bonus|special|free)/.test(base)) {
    return { group: 3, key: norm };
  }
  return { group: 1, key: norm };
}

/**
 * Deduplicates KiriKiri XP3 + patch.xp3 + loose scripts (keeping the highest-priority override)
 * and sorts story scripts into chronological novel reading order.
 */
export function collectNovelOrderedAdvScripts(
  rootDir: string,
  scripts: AdvCollectedScript[],
): Array<{ relPath: string; script: AdvCollectedScript }> {
  const rawItems: Array<{ rawRel: string; normRel: string; baseLow: string; script: AdvCollectedScript }> = [];
  for (const s of scripts) {
    const rawRel =
      s.kind === 'loose'
        ? path.relative(rootDir, s.filePath).replace(/\\/g, '/')
        : s.filePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const normRel = rawRel.replace(/^(?:data|unpacked|extract)\//i, '');
    const baseLow = path.posix.basename(normRel).toLowerCase();
    rawItems.push({ rawRel, normRel, baseLow, script: s });
  }

  // Count distinct folder locations per basename (ignoring `scenario/` or `scn/` wrapper) so `01_01.ks` in
  // `scn.xp3` and `scenario/01_01.ks` in `patch.xp3` / loose folder deduplicate cleanly into one chapter.
  const strippedPathsByBase = new Map<string, Set<string>>();
  for (const it of rawItems) {
    const subKey = it.normRel.replace(/^(?:scenario|scn)\//i, '').toLowerCase();
    let set = strippedPathsByBase.get(it.baseLow);
    if (!set) {
      set = new Set<string>();
      strippedPathsByBase.set(it.baseLow, set);
    }
    set.add(subKey);
  }

  const dedupMap = new Map<string, { relPath: string; script: AdvCollectedScript }>();
  for (const it of rawItems) {
    const distinctCount = strippedPathsByBase.get(it.baseLow)?.size ?? 1;
    const dedupKey =
      distinctCount === 1
        ? it.baseLow
        : it.normRel.replace(/^(?:scenario|scn)\//i, '').toLowerCase();
    // Later entries in `collectAdvScripts` have higher priority (patch2.xp3 > patch.xp3 > scn.xp3 > data.xp3, loose > xp3)
    const prev = dedupMap.get(dedupKey);
    const preferredRel = prev && prev.relPath.includes('/') && !it.normRel.includes('/') ? prev.relPath : it.normRel;
    dedupMap.set(dedupKey, { relPath: preferredRel, script: it.script });
  }

  const allUnique = Array.from(dedupMap.values());
  const storyOnly = allUnique.filter(({ relPath }) => {
    const norm = relPath.replace(/\\/g, '/');
    if (NON_STORY_DIR_PREFIX_RE.test(norm)) return false;
    const base = path.posix.basename(norm);
    if (NON_STORY_SCRIPT_BASENAME_RE.test(base)) return false;
    return true;
  });

  const targetList = storyOnly.length > 0 ? storyOnly : allUnique;
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  targetList.sort((a, b) => {
    const ra = computeScriptChapterSortRank(a.relPath);
    const rb = computeScriptChapterSortRank(b.relPath);
    if (ra.group !== rb.group) return ra.group - rb.group;
    return collator.compare(ra.key, rb.key);
  });

  return targetList;
}

function parseKsScriptToNovelBlocks(
  content: string,
  transMap: Map<string, string>,
  glossary?: Record<string, string>,
): {
  blocks: NovelBlock[];
  firstLabelHeading?: string;
  translatedLineCount: number;
  totalLineCount: number;
} {
  const lines = content.split(/\r?\n/);
  const blocks: NovelBlock[] = [];
  let inCodeBlock = false;
  let inMacroBlock = false;
  let activeSpeaker: string | null = null;
  let speakerPersistsAcrossPages = false;
  let pendingStandaloneSpeaker: string | null = null;
  let pendingChoices: string[] = [];
  let firstLabelHeading: string | undefined;
  let translatedLineCount = 0;
  let totalLineCount = 0;

  // Buffer for merging multi-line speech turns within the same KAG message page
  let openParagraph: { kind: 'dialogue' | 'narration'; speaker?: string; text: string } | null = null;

  const flushChoices = () => {
    if (pendingChoices.length > 0) {
      blocks.push({ kind: 'choice', options: [...pendingChoices] });
      pendingChoices = [];
    }
  };

  const flushParagraph = () => {
    if (openParagraph && openParagraph.text.trim()) {
      if (openParagraph.kind === 'dialogue') {
        blocks.push({
          kind: 'dialogue',
          speaker: openParagraph.speaker || undefined,
          text: openParagraph.text.trim(),
        });
      } else {
        blocks.push({ kind: 'narration', text: openParagraph.text.trim() });
      }
    }
    openParagraph = null;
  };

  const hasAnyTranslations = transMap.size > 0;
  const shouldDropUntranslated = (resolved: { text: string; isTranslated: boolean }): boolean =>
    hasAnyTranslations && !resolved.isTranslated && HAS_JP_KANA_RE.test(resolved.text);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const low = trimmed.toLowerCase();

    if (/^(?:\[iscript\b|@iscript\b|\[html\b|@html\b)/.test(low)) {
      inCodeBlock = true;
      continue;
    }
    if (/^(?:\[endscript\b|@endscript\b|\[endhtml\b|@endhtml\b)/.test(low)) {
      inCodeBlock = false;
      continue;
    }
    if (inCodeBlock) continue;

    // Skip KAG macro definitions ([macro ...] ... [endmacro]) so animation/effect scripts never leak into novel text
    if (/(?:^|[\s\]])(?:\[macro\b|@macro\b)/.test(low) && !/\[endmacro\b/.test(low)) {
      inMacroBlock = true;
      continue;
    }
    if (/\[endmacro\b|@endmacro\b/.test(low)) {
      inMacroBlock = /\[macro\b/.test(low) && low.lastIndexOf('[macro') > low.lastIndexOf('[endmacro');
      continue;
    }
    if (inMacroBlock) continue;

    // Comment lines
    if (trimmed.startsWith(';') || trimmed.startsWith('//')) {
      continue;
    }

    // KAG Label: *label|Save Title
    if (trimmed.startsWith('*')) {
      const pipeIdx = trimmed.indexOf('|');
      if (pipeIdx > 0) {
        const rawTitle = trimmed.slice(pipeIdx + 1).trim();
        if (rawTitle && !rawTitle.startsWith('&') && HAS_CJK_OR_ALPHA_RE.test(rawTitle)) {
          const resolvedTitle = resolveSpeakerName(rawTitle, transMap, glossary, hasAnyTranslations);
          if (resolvedTitle) {
            flushParagraph();
            flushChoices();
            if (!firstLabelHeading && blocks.length === 0) {
              firstLabelHeading = resolvedTitle;
            } else {
              blocks.push({ kind: 'heading', title: resolvedTitle });
            }
          }
        }
      }
      continue;
    }

    // TyranoScript empty `#` resets speaker to narration
    if (trimmed === '#') {
      flushParagraph();
      activeSpeaker = null;
      speakerPersistsAcrossPages = false;
      pendingStandaloneSpeaker = null;
      continue;
    }

    // Choice button: [glink ... text="..."] or @glink ... text="..."
    const gm = KS_GLINK_LINE_RE.exec(rawLine);
    if (gm) {
      const tm = KS_GLINK_TEXT_RE.exec(gm[1]);
      if (tm && tm[2] && HAS_CJK_OR_ALPHA_RE.test(tm[2])) {
        flushParagraph();
        totalLineCount++;
        const resolved = resolveLineTranslation(tm[2], transMap, glossary);
        if (resolved.isTranslated) translatedLineCount++;
        if (resolved.text && !shouldDropUntranslated(resolved)) {
          pendingChoices.push(resolved.text);
        }
      }
      continue;
    }

    // Check speaker command macros (@nm t="雪風", [name text="雪風"], etc.)
    const spCmd = extractKsCommandSpeaker(trimmed);
    if (spCmd.matched) {
      flushParagraph();
      flushChoices();
      activeSpeaker = spCmd.speaker
        ? resolveSpeakerName(spCmd.speaker, transMap, glossary, hasAnyTranslations) || null
        : null;
      speakerPersistsAcrossPages = false;
      pendingStandaloneSpeaker = null;
      continue;
    }

    // Check page-break or scene-transition command lines
    if (KS_PAGE_BREAK_CMD_RE.test(trimmed)) {
      flushParagraph();
      if (!speakerPersistsAcrossPages) {
        activeSpeaker = null;
      }
      pendingStandaloneSpeaker = null;
      continue;
    }
    if (KS_SCENE_CHANGE_CMD_RE.test(trimmed)) {
      flushParagraph();
      flushChoices();
      if (!speakerPersistsAcrossPages) {
        activeSpeaker = null;
      }
      pendingStandaloneSpeaker = null;
      if (blocks.length > 0 && blocks[blocks.length - 1].kind !== 'scene_break' && blocks[blocks.length - 1].kind !== 'heading') {
        blocks.push({ kind: 'scene_break' });
      }
      continue;
    }

    // Commercial KiriKiri custom character-name macro like `[雪風]` on its own line
    const cjkMacroMatch = /^\[([\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]{1,10})\]$/.exec(trimmed);
    if (cjkMacroMatch) {
      flushParagraph();
      activeSpeaker = resolveSpeakerName(cjkMacroMatch[1], transMap, glossary, hasAnyTranslations) || null;
      speakerPersistsAcrossPages = false;
      continue;
    }

    // Skip pure @-prefixed KAG command lines not handled above
    if (trimmed.startsWith('@')) continue;

    // Strip KAG trailing macro continuation backslash `\` and skip pure-tag lines (e.g. `[if exp="..."][image ...] \`)
    const lineNoCont = rawLine.replace(/[ \t]*\\[ \t]*$/, '');
    const strippedPreview = lineNoCont.replace(/\[(?:\/?[A-Za-z_][A-Za-z0-9_:-]*(?:\s+[^\]]*)?)\]/g, '').trim();
    if (!strippedPreview || !HAS_CJK_OR_ALPHA_RE.test(strippedPreview) || KAG_CODE_ARTIFACT_RE.test(strippedPreview)) {
      continue;
    }

    const parts = splitKsTextLine(lineNoCont);
    if (!parts) continue;

    // TyranoScript `#Speaker`
    if (parts.prefix.endsWith('#')) {
      flushParagraph();
      flushChoices();
      activeSpeaker = resolveSpeakerName(parts.core, transMap, glossary, hasAnyTranslations) || null;
      speakerPersistsAcrossPages = true;
      continue;
    }

    // `[link ...]` inline choice
    if (/\[link\b/i.test(parts.prefix)) {
      flushParagraph();
      const resolved = resolveLineTranslation(parts.core, transMap, glossary);
      if (resolved.text) {
        totalLineCount++;
        if (resolved.isTranslated) translatedLineCount++;
        if (!shouldDropUntranslated(resolved)) {
          pendingChoices.push(resolved.text);
        }
      }
      continue;
    }

    flushChoices();

    // Standalone bracketed speaker line like `【雪風】` followed by dialogue on next line
    const standaloneBracketSpeaker = /^【([^】\r\n]{1,16})】$/.exec(parts.core.trim());
    if (standaloneBracketSpeaker) {
      flushParagraph();
      pendingStandaloneSpeaker =
        resolveSpeakerName(standaloneBracketSpeaker[1], transMap, glossary, hasAnyTranslations) || null;
      continue;
    }

    const resolved = resolveLineTranslation(parts.core, transMap, glossary);
    let lineText = resolved.text;
    if (!lineText) continue;
    totalLineCount++;
    if (resolved.isTranslated) translatedLineCount++;
    if (shouldDropUntranslated(resolved)) {
      pendingStandaloneSpeaker = null;
      continue;
    }

    let lineSpeaker: string | undefined = pendingStandaloneSpeaker || activeSpeaker || undefined;
    pendingStandaloneSpeaker = null;

    const inlineSp = splitInlineSpeakerPrefix(lineText);
    if (inlineSp) {
      const spCandidate = resolveSpeakerName(inlineSp.speaker, transMap, glossary, hasAnyTranslations);
      if (spCandidate) {
        lineSpeaker = spCandidate;
      }
      lineText = inlineSp.body;
    }

    const isDialogue = Boolean(lineSpeaker) || /^[「『（]/.test(lineText);
    const hasLeadingPageClear = /\[(?:cm|ct|er|np)\b/i.test(parts.prefix);
    const hasTrailingPageBreak = /\[(?:p|cm|ct|er|np|plc|pcm)\b/i.test(parts.suffix);

    if (hasLeadingPageClear) {
      flushParagraph();
    }

    // Merge consecutive lines belonging to the same unclosed quote or same message page turn
    if (
      openParagraph &&
      openParagraph.kind === (isDialogue ? 'dialogue' : 'narration') &&
      (openParagraph.speaker || '') === (lineSpeaker || '') &&
      (hasUnclosedCjkQuote(openParagraph.text) || (!/[。！？…」』）]$/.test(openParagraph.text) && openParagraph.text.length < 120))
    ) {
      const joiner =
        /[A-Za-z0-9]$/.test(openParagraph.text) && /^[A-Za-z0-9]/.test(lineText) ? ' ' : '';
      openParagraph.text = normalizeNovelPunctuation(`${openParagraph.text}${joiner}${lineText}`);
    } else {
      flushParagraph();
      openParagraph = {
        kind: isDialogue ? 'dialogue' : 'narration',
        speaker: lineSpeaker,
        text: lineText,
      };
    }

    if (hasTrailingPageBreak) {
      flushParagraph();
      if (!speakerPersistsAcrossPages) {
        activeSpeaker = null;
      }
    }
  }

  flushParagraph();
  flushChoices();

  // Trim trailing scene_break
  while (blocks.length > 0 && blocks[blocks.length - 1].kind === 'scene_break') {
    blocks.pop();
  }

  return {
    blocks,
    firstLabelHeading,
    translatedLineCount,
    totalLineCount,
  };
}

const RENPY_CHAR_DEF_PARSE_RE =
  /^\s*(?:define|default)\s+([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*Character\s*\(\s*(?:_\(\s*)?(["'])((?:\\.|(?!\2).)+)\2/;
const RENPY_DLG_PARSE_RE =
  /^(\s*(?:([A-Za-z_][A-Za-z0-9_.]*)\s+)?)(["'])((?:\\.|(?!\3).)+)\3(.*)$/;
const RENPY_SKIP_KEYWORDS = new Set([
  'label',
  'jump',
  'call',
  'scene',
  'show',
  'hide',
  'play',
  'queue',
  'stop',
  'voice',
  'image',
  'define',
  'default',
  'screen',
  'style',
  'transform',
  'if',
  'elif',
  'else',
  'while',
  'for',
  'return',
  'pause',
  'with',
  'window',
  'nvl',
  'add',
  'use',
  'key',
  'timer',
  'action',
]);

function unescapeQuoted(raw: string, quote: string): string {
  return raw.replace(/\\(.)/g, (_m, ch: string) => {
    if (ch === 'n') return '\n';
    if (ch === 't') return '\t';
    if (ch === '\\') return '\\';
    if (ch === quote) return quote;
    return `\\${ch}`;
  });
}

function collectRenpyCharacterMap(
  scripts: Array<{ relPath: string; script: AdvCollectedScript }>,
  transMap: Map<string, string>,
  glossary?: Record<string, string>,
): Map<string, string> {
  const charMap = new Map<string, string>();
  for (const { script } of scripts) {
    const { text } = decodeScriptBuffer(script.buf);
    for (const line of text.split(/\r?\n/)) {
      const m = RENPY_CHAR_DEF_PARSE_RE.exec(line);
      if (m) {
        const varId = m[1].trim();
        const rawName = unescapeQuoted(m[3], m[2]);
        const resolved = resolveSpeakerName(rawName, transMap, glossary);
        if (varId && resolved) {
          charMap.set(varId, resolved);
        }
      }
    }
  }
  return charMap;
}

function parseRenpyScriptToNovelBlocks(
  content: string,
  charMap: Map<string, string>,
  transMap: Map<string, string>,
  glossary?: Record<string, string>,
): {
  blocks: NovelBlock[];
  translatedLineCount: number;
  totalLineCount: number;
} {
  const lines = content.split(/\r?\n/);
  const blocks: NovelBlock[] = [];
  let pythonBlockIndent: number | null = null;
  let screenBlockIndent: number | null = null;
  let inMenuIndent: number | null = null;
  let pendingChoices: string[] = [];
  let translatedLineCount = 0;
  let totalLineCount = 0;

  const flushChoices = () => {
    if (pendingChoices.length > 0) {
      blocks.push({ kind: 'choice', options: [...pendingChoices] });
      pendingChoices = [];
    }
  };

  const hasAnyTranslations = transMap.size > 0;
  for (const line of lines) {
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;

    if (pythonBlockIndent !== null) {
      if (trimmed && indent <= pythonBlockIndent && !trimmed.startsWith('#')) {
        pythonBlockIndent = null;
      } else {
        continue;
      }
    }
    if (screenBlockIndent !== null) {
      if (trimmed && indent <= screenBlockIndent && !trimmed.startsWith('#')) {
        screenBlockIndent = null;
      } else {
        continue;
      }
    }
    if (inMenuIndent !== null && trimmed && indent <= inMenuIndent && !trimmed.startsWith('#')) {
      flushChoices();
      inMenuIndent = null;
    }

    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('$')) continue;

    if (/^(?:init(?:\s+-?\d+)?\s+)?python(?:\s+[A-Za-z0-9_.]+)?\s*:$/.test(trimmed)) {
      pythonBlockIndent = indent;
      continue;
    }
    if (/^screen\s+[A-Za-z0-9_.]+\b.*:$/.test(trimmed)) {
      screenBlockIndent = indent;
      continue;
    }
    if (/^menu(?:\s+[A-Za-z0-9_.]+)?\s*:$/.test(trimmed)) {
      flushChoices();
      inMenuIndent = indent;
      continue;
    }

    if (/^scene\b/.test(trimmed)) {
      flushChoices();
      if (blocks.length > 0 && blocks[blocks.length - 1].kind !== 'scene_break') {
        blocks.push({ kind: 'scene_break' });
      }
      continue;
    }

    const firstWord = trimmed.split(/\s+/)[0].replace(/:$/, '');
    if (RENPY_SKIP_KEYWORDS.has(firstWord)) continue;

    const dlg = RENPY_DLG_PARSE_RE.exec(line);
    if (!dlg) continue;

    const speakerVar = (dlg[2] || '').trim();
    const rawVal = unescapeQuoted(dlg[4], dlg[3]);
    const tail = dlg[5] || '';
    if (!HAS_CJK_OR_ALPHA_RE.test(rawVal) || ASSET_LIKE_RE.test(rawVal.trim())) continue;

    const isMenuChoice = inMenuIndent !== null && tail.trim().endsWith(':');
    totalLineCount++;
    const resolved = resolveLineTranslation(rawVal, transMap, glossary);
    if (resolved.isTranslated) translatedLineCount++;
    if (!resolved.text) continue;
    if (hasAnyTranslations && !resolved.isTranslated && HAS_JP_KANA_RE.test(resolved.text)) continue;

    if (isMenuChoice) {
      pendingChoices.push(resolved.text);
      continue;
    }

    flushChoices();
    const rawSpeaker = speakerVar
      ? charMap.get(speakerVar) || (speakerVar === 'narrator' || speakerVar === 'centered' ? undefined : speakerVar)
      : undefined;
    const speaker = rawSpeaker ? resolveSpeakerName(rawSpeaker, transMap, glossary, hasAnyTranslations) || undefined : undefined;

    if (speaker || /^[「『（]/.test(resolved.text)) {
      blocks.push({ kind: 'dialogue', speaker, text: resolved.text });
    } else {
      blocks.push({ kind: 'narration', text: resolved.text });
    }
  }

  flushChoices();
  while (blocks.length > 0 && blocks[blocks.length - 1].kind === 'scene_break') {
    blocks.pop();
  }
  return { blocks, translatedLineCount, totalLineCount };
}

const AST_NON_TEXT_KEYS = new Set([
  'file',
  'path',
  'id',
  'mode',
  'time',
  'ease',
  'bg',
  'fg',
  'se',
  'bgm',
  'vo',
  'movie',
  'shader',
  'font',
  'face',
  'ch',
  'tag',
  'label',
  'next',
  'jump',
  'link',
]);
const AST_LINE_RE = /^\s*(?:([A-Za-z0-9_]+)\s*=\s*)?\{?\s*(["'])((?:\\.|(?!\2).)+)\2/;

const AST_INLINE_TAG_SKIP_SET = new Set([
  'rt2',
  'rt',
  'r',
  'n',
  'w',
  'wt',
  'p',
  'l',
  'cm',
  'er',
  'ruby',
  '/ruby',
  'endruby',
  'txruby',
  'excall',
  'ex',
  'vo',
  'voice',
  'se',
  'bgm',
  'bg',
  'fg',
  'cg',
  'ev',
  'evset',
  'cgset',
  'sceneset',
  'movieset',
  'bgmset',
  'movie',
  'quake',
  'flash',
  'fade',
  'wait',
]);

const AST_NOVEL_NAME_TABLE_RE =
  /^\s*(?:name\s*=\s*)?\{\s*(?:["']name["']\s*,\s*)?(["'])((?:\\.|(?!\1).)+)\1(?:\s*,\s*(["'])((?:\\.|(?!\3).)+)\3)?\s*,?\s*\}\s*,?\s*(?:--.*)?$/;

function parseArtemisScriptToNovelBlocks(
  content: string,
  transMap: Map<string, string>,
  glossary?: Record<string, string>,
): {
  blocks: NovelBlock[];
  firstLabelHeading?: string;
  translatedLineCount: number;
  totalLineCount: number;
} {
  const lines = content.split(/\r?\n/);
  const blocks: NovelBlock[] = [];
  let firstLabelHeading: string | undefined;
  let currentSection = '';
  let currentSpeaker: string | undefined;
  let pendingChoices: string[] = [];
  let translatedLineCount = 0;
  let totalLineCount = 0;

  const flushChoices = () => {
    if (pendingChoices.length > 0) {
      blocks.push({ kind: 'choice', options: [...pendingChoices] });
      pendingChoices = [];
    }
  };

  const hasAnyTranslations = transMap.size > 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('--')) continue;

    // 1. Dedicated speaker table: `name = { "エリザ", "表示名" }` or `name = { "エリザ" }`
    // Handle BEFORE updating currentSection so single-line `name = { ... }` does NOT clobber `ja`/`text`!
    if (/^(?:name\s*=\s*\{|\{\s*["']name["']\s*,)/i.test(trimmed)) {
      const nm = AST_NOVEL_NAME_TABLE_RE.exec(trimmed);
      if (nm) {
        const rawDisp = nm[4] !== undefined && nm[3] ? unescapeQuoted(nm[4], nm[3]) : unescapeQuoted(nm[2], nm[1]);
        if (rawDisp && HAS_CJK_OR_ALPHA_RE.test(rawDisp) && !ASSET_LIKE_RE.test(rawDisp)) {
          currentSpeaker = resolveSpeakerName(rawDisp, transMap, glossary, hasAnyTranslations) || undefined;
        }
        continue;
      }
    }

    // Only update currentSection for block-opening lines (ignore single-line closed tables like `savetitle = { ... }`)
    const sec = /^([A-Za-z0-9_]+)\s*=\s*\{/.exec(trimmed);
    if (sec && !trimmed.includes('}')) {
      currentSection = sec[1].toLowerCase();
    }

    // Strip inline Artemis command tables like `{"ruby", text="せんぱい"}`, `{"/ruby"}`, `{"rt2"}`, `{"vo", ...}`
    // so ruby furigana `text="..."` and tag names never pollute novel dialogue text.
    const lineForScan = line.replace(
      /\{\s*["']([^"']+)["'](?:\s*,[^}]*)?\}/g,
      (full, tagName: string) => {
        const lower = String(tagName || '').toLowerCase();
        if (AST_INLINE_TAG_SKIP_SET.has(lower) || /^\/[a-z0-9_]+$/i.test(lower)) {
          return ' ';
        }
        return full;
      },
    );

    // 2. Scan all quoted strings on the line (handles multi-segment `ja = { { "「台詞」", {"rt2"} } }`)
    const segs: Array<{ key: string; val: string }> = [];
    const strRe = /(?:([A-Za-z0-9_]+)\s*=\s*)?(\{\s*)?(["'])((?:\\.|(?!\3).)+)\3/g;
    let sm: RegExpExecArray | null;
    while ((sm = strRe.exec(lineForScan)) !== null) {
      const key = (sm[1] || '').toLowerCase();
      const afterBrace = Boolean(sm[2]);
      const val = unescapeQuoted(sm[4], sm[3]);
      if (AST_NON_TEXT_KEYS.has(key)) continue;
      if (afterBrace && AST_INLINE_TAG_SKIP_SET.has(val.toLowerCase())) continue;
      if (!HAS_CJK_OR_ALPHA_RE.test(val) || ASSET_LIKE_RE.test(val)) continue;
      if (afterBrace && /^[a-z0-9_/:.-]+$/i.test(val) && !HAS_JP_KANA_RE.test(val)) continue;
      segs.push({ key, val });
    }

    if (segs.length === 0) {
      const m = AST_LINE_RE.exec(lineForScan);
      if (!m) continue;
      const key = (m[1] || '').toLowerCase();
      if (AST_NON_TEXT_KEYS.has(key) || /^\{[^}]*\}$/.test(trimmed)) continue;
      const val = unescapeQuoted(m[3], m[2]);
      if (!HAS_CJK_OR_ALPHA_RE.test(val) || ASSET_LIKE_RE.test(val)) continue;
      segs.push({ key, val });
    }

    const joinedDialogueParts: string[] = [];
    for (const seg of segs) {
      const { key, val } = seg;
      if (key === 'savetitle') {
        const resolvedTitle = resolveLineTranslation(val, transMap, glossary);
        if (resolvedTitle.text && !firstLabelHeading) {
          firstLabelHeading = resolvedTitle.text;
        }
        continue;
      }
      if (key === 'name' || currentSection === 'name') {
        currentSpeaker = resolveSpeakerName(val, transMap, glossary, hasAnyTranslations) || undefined;
        continue;
      }
      if (currentSection === 'select' || key === 'select') {
        totalLineCount++;
        const resolved = resolveLineTranslation(val, transMap, glossary);
        if (resolved.isTranslated) translatedLineCount++;
        if (resolved.text && !(hasAnyTranslations && !resolved.isTranslated && HAS_JP_KANA_RE.test(resolved.text))) {
          pendingChoices.push(resolved.text);
        }
        continue;
      }

      const explicitlyText =
        key === 'ja' || key === 'text' || currentSection === 'ja' || currentSection === 'text';
      if (!explicitlyText && !HAS_JP_KANA_RE.test(val) && !transMap.has(val)) continue;

      flushChoices();
      totalLineCount++;
      const resolved = resolveLineTranslation(val, transMap, glossary);
      if (resolved.isTranslated) translatedLineCount++;
      if (!resolved.text) continue;
      if (hasAnyTranslations && !resolved.isTranslated && HAS_JP_KANA_RE.test(resolved.text)) {
        continue;
      }
      joinedDialogueParts.push(resolved.text);
    }

    if (joinedDialogueParts.length > 0) {
      const combinedText = joinedDialogueParts.join('');
      if (currentSpeaker || /^[「『（]/.test(combinedText)) {
        blocks.push({ kind: 'dialogue', speaker: currentSpeaker, text: combinedText });
        currentSpeaker = undefined;
      } else {
        blocks.push({ kind: 'narration', text: combinedText });
      }
    }
  }

  flushChoices();
  return { blocks, firstLabelHeading, translatedLineCount, totalLineCount };
}

/**
 * Builds structured, chronological novel chapters from an ADV game directory and its translation map.
 */
export function buildAdvNovelChapters(
  gameDir: string,
  translations: Record<string, string>,
  glossary?: Record<string, string>,
  fallbackEntries?: TextEntry[],
): { engine: AdvEngine | 'RPGM'; gameTitle: string; chapters: NovelChapter[] } {
  const transMap = new Map<string, string>(Object.entries(translations));
  const info = inspectAdvGame(gameDir);

  if (!info) {
    // Fallback for non-ADV games (RPG Maker / WOLF RPG) when manually triggered
    const title = path.basename(path.resolve(gameDir)) || '遊戲劇本';
    const storyEntries = (fallbackEntries || []).filter(
      (e) => (e.category === 'dialogue' || e.category === 'r18') && transMap.has(e.text),
    );
    const chapters: NovelChapter[] = [];
    const chunkSize = 200;
    for (let i = 0; i < storyEntries.length; i += chunkSize) {
      const slice = storyEntries.slice(i, i + chunkSize);
      const blocks: NovelBlock[] = [];
      let charCount = 0;
      for (const e of slice) {
        const tr = mergeSoftLineBreaks(cleanAdvTextForNovel(transMap.get(e.text) || ''));
        if (!tr) continue;
        charCount += tr.length;
        const sp = splitInlineSpeakerPrefix(tr);
        if (sp) {
          blocks.push({ kind: 'dialogue', speaker: sp.speaker, text: sp.body });
        } else if (/^[「『（]/.test(tr)) {
          blocks.push({ kind: 'dialogue', text: tr });
        } else {
          blocks.push({ kind: 'narration', text: tr });
        }
      }
      if (blocks.length > 0) {
        const chNum = chapters.length + 1;
        chapters.push({
          id: `ch_${chNum}`,
          index: chNum,
          title: `第 ${String(chNum).padStart(2, '0')} 章　劇情段落 ${chNum}`,
          sourceFile: `part_${chNum}`,
          blocks,
          translatedLineCount: blocks.length,
          totalLineCount: blocks.length,
          charCount,
        });
      }
    }
    return { engine: 'RPGM', gameTitle: title, chapters };
  }

  const rawTitle = readAdvGameTitle(gameDir);
  const resolvedTitle =
    (rawTitle && (transMap.get(rawTitle) || applyGlossaryFallback(rawTitle, glossary))) ||
    path.basename(info.rootDir);

  const orderedScripts = collectNovelOrderedAdvScripts(info.rootDir, collectAdvScripts(info));
  const renpyCharMap =
    info.engine === 'RenPy' ? collectRenpyCharacterMap(orderedScripts, transMap, glossary) : new Map<string, string>();

  const candidateChapters: Array<{
    relPath: string;
    heading?: string;
    blocks: NovelBlock[];
    translatedLineCount: number;
    totalLineCount: number;
    charCount: number;
  }> = [];

  let anyChapterHasTranslation = false;

  for (const { relPath, script } of orderedScripts) {
    const { text } = decodeScriptBuffer(script.buf);
    let parsed: {
      blocks: NovelBlock[];
      firstLabelHeading?: string;
      translatedLineCount: number;
      totalLineCount: number;
    };

    if (info.engine === 'KiriKiri' || info.engine === 'TyranoScript') {
      parsed = parseKsScriptToNovelBlocks(text, transMap, glossary);
    } else if (info.engine === 'RenPy') {
      parsed = parseRenpyScriptToNovelBlocks(text, renpyCharMap, transMap, glossary);
    } else if (script.artemisFormat === 'asb' || isArtemisAsbBuffer(script.buf)) {
      const asbParsed = parseArtemisAsbToNovelBlocks(script.buf, transMap, glossary);
      parsed = {
        blocks: asbParsed.blocks.map((b): NovelBlock => {
          if (b.kind === 'choice') return { kind: 'choice', options: b.options || [] };
          if (b.kind === 'dialogue') return { kind: 'dialogue', speaker: b.speaker, text: b.text || '' };
          return { kind: 'narration', text: b.text || '' };
        }),
        firstLabelHeading: asbParsed.firstLabelHeading,
        translatedLineCount: asbParsed.translatedLineCount,
        totalLineCount: asbParsed.totalLineCount,
      };
    } else if (script.artemisFormat === 'txt') {
      parsed = parseKsScriptToNovelBlocks(text, transMap, glossary);
    } else {
      parsed = parseArtemisScriptToNovelBlocks(text, transMap, glossary);
    }

    if (parsed.blocks.length === 0 || parsed.totalLineCount === 0) continue;
    if (parsed.translatedLineCount > 0) {
      anyChapterHasTranslation = true;
    }

    let charCount = 0;
    for (const b of parsed.blocks) {
      if (b.kind === 'dialogue') {
        charCount += (b.speaker ? b.speaker.length + 2 : 0) + b.text.length;
      } else if (b.kind === 'narration') {
        charCount += b.text.length;
      } else if (b.kind === 'choice') {
        charCount += b.options.reduce((acc, o) => acc + o.length, 0);
      } else if (b.kind === 'heading') {
        charCount += b.title.length;
      }
    }

    candidateChapters.push({
      relPath,
      heading: parsed.firstLabelHeading,
      blocks: parsed.blocks,
      translatedLineCount: parsed.translatedLineCount,
      totalLineCount: parsed.totalLineCount,
      charCount,
    });
  }

  // When translations exist, filter out completely untranslated debug/test scripts (0 translated lines)
  const filtered = anyChapterHasTranslation
    ? candidateChapters.filter((c) => c.translatedLineCount > 0)
    : candidateChapters;

  const chapters: NovelChapter[] = filtered.map((c, idx) => {
    const num = idx + 1;
    return {
      id: `ch_${num}`,
      index: num,
      title: formatChapterTitleFromPath(c.relPath, num, c.heading),
      sourceFile: c.relPath,
      blocks: c.blocks,
      translatedLineCount: c.translatedLineCount,
      totalLineCount: c.totalLineCount,
      charCount: c.charCount,
    };
  });

  return {
    engine: info.engine,
    gameTitle: resolvedTitle,
    chapters,
  };
}

export function sanitizeNovelPdfFilename(gameTitle: string, targetLang = '繁體中文'): string {
  const cleanTitle = String(gameTitle || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 48);
  const slug = cleanTitle || 'ADV劇本';
  const suffix = /繁體|正體|zh-tw|zh-hant/i.test(targetLang) ? '繁體小說' : '翻譯小說';
  return `${slug}_${suffix}.pdf`;
}

// ---------------------------------------------------------------------------
// Fast CJK Glyph Sanitizer, Kinsoku Line Wrapper & Book PDF Layout Engine
// ---------------------------------------------------------------------------

const GLYPH_FALLBACK_MAP: Record<string, string> = {
  '▸': '◆',
  '▶': '◆',
  '►': '◆',
  '·': '・',
  '♥': '♡',
  '❤': '♡',
  '💕': '♡',
  '💗': '♡',
  '💓': '♡',
  '💖': '♡',
  '💘': '♡',
  '♪': '～',
  '♫': '～',
  '♬': '～',
  '〜': '～',
  '−': '－',
  '―': '—',
  '─': '—',
  '･': '・',
  '•': '・',
  '\u00a0': ' ',
  '\u200b': '',
  '\ufeff': '',
};

function createFontHelper(font: PDFFont) {
  const supported = new Set<number>(font.getCharacterSet());
  const widthCache = new Map<string, number>();

  const sanitizeText = (input: string): string => {
    let out = '';
    for (const ch of input) {
      if (ch === '\n') {
        out += '\n';
        continue;
      }
      const cp = ch.codePointAt(0) ?? 0;
      if (cp < 0x20 || (cp >= 0xfe00 && cp <= 0xfe0f)) continue;
      if (supported.has(cp)) {
        out += ch;
        continue;
      }
      const mapped = GLYPH_FALLBACK_MAP[ch];
      if (mapped !== undefined) {
        if (!mapped) continue;
        const mcp = mapped.codePointAt(0) ?? 0;
        if (supported.has(mcp)) {
          out += mapped;
          continue;
        }
      }
      // Fallback full-width space or dot if glyph missing in font
      if (cp === 0x3000 && supported.has(0x20)) {
        out += '  ';
      } else if (supported.has(0x30fb)) {
        out += '・';
      } else if (supported.has(0x20)) {
        out += ' ';
      }
    }
    return out;
  };

  const charWidth = (ch: string, size: number): number => {
    const key = `${size}:${ch}`;
    const hit = widthCache.get(key);
    if (hit !== undefined) return hit;
    let w = size;
    try {
      w = font.widthOfTextAtSize(ch, size);
    } catch {
      w = ch.charCodeAt(0) < 128 ? size * 0.55 : size;
    }
    widthCache.set(key, w);
    return w;
  };

  const textWidth = (str: string, size: number): number => {
    let sum = 0;
    for (const ch of str) {
      sum += charWidth(ch, size);
    }
    return sum;
  };

  const wrapParagraph = (
    rawText: string,
    size: number,
    firstLineMaxWidth: number,
    nextLineMaxWidth: number,
  ): string[] => {
    const safe = sanitizeText(rawText);
    const logicalLines = safe.split('\n');
    const out: string[] = [];

    for (let li = 0; li < logicalLines.length; li++) {
      const para = logicalLines[li];
      if (!para) continue;
      const chars = Array.from(para);
      let cur = '';
      let curW = 0;
      let isFirstVisualLine = li === 0 && out.length === 0;
      let limit = isFirstVisualLine ? firstLineMaxWidth : nextLineMaxWidth;

      for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        const cw = charWidth(ch, size);

        if (cur.length > 0 && curW + cw > limit) {
          // Kinsoku 1: do not start next line with closing punctuation if it can squeeze onto current line
          if (KINSOKU_NO_START.has(ch) && curW + cw <= limit + size * 1.15) {
            cur += ch;
            curW += cw;
            continue;
          }
          // Kinsoku 2: do not leave an opening bracket orphaned at end of current line
          const curChars = Array.from(cur);
          const lastCh = curChars[curChars.length - 1];
          if (lastCh && KINSOKU_NO_END.has(lastCh) && curChars.length > 1) {
            const popped = curChars.pop()!;
            out.push(curChars.join(''));
            isFirstVisualLine = false;
            limit = nextLineMaxWidth;
            cur = popped + ch;
            curW = charWidth(popped, size) + cw;
            continue;
          }

          out.push(cur);
          isFirstVisualLine = false;
          limit = nextLineMaxWidth;
          cur = ch;
          curW = cw;
        } else {
          cur += ch;
          curW += cw;
        }
      }

      if (cur) {
        out.push(cur);
      }
    }

    return out;
  };

  return { sanitizeText, charWidth, textWidth, wrapParagraph };
}

interface PositionedDrawItem {
  kind: 'text' | 'rule';
  text?: string;
  x: number;
  y: number;
  size?: number;
  color?: 'ink' | 'muted' | 'speaker' | 'accent' | 'choice';
  x2?: number;
  thickness?: number;
}

interface VirtualBodyPage {
  chapterTitle: string;
  items: PositionedDrawItem[];
}

/**
 * Generates a complete, multi-page Traditional Chinese light-novel PDF and saves it into `gameDir`.
 */
export async function generateAdvNovelPdf(
  options: GenerateNovelPdfOptions,
): Promise<GenerateNovelPdfResult> {
  const gameDir = path.resolve(options.gameDir);
  if (!fs.existsSync(gameDir) || !fs.statSync(gameDir).isDirectory()) {
    throw new Error(`找不到遊戲目錄：${gameDir}`);
  }

  const targetLang = (options.targetLang || '繁體中文').trim();
  const structured = buildAdvNovelChapters(
    gameDir,
    options.translations,
    options.glossary,
    options.fallbackEntries,
  );

  if (structured.chapters.length === 0) {
    throw new Error('找不到可整理為小說的劇本段落（請確認遊戲已完成掃描與翻譯）');
  }

  const totalTranslatedLines = structured.chapters.reduce((acc, c) => acc + c.translatedLineCount, 0);
  const totalLines = structured.chapters.reduce((acc, c) => acc + c.totalLineCount, 0);
  const totalChars = structured.chapters.reduce((acc, c) => acc + c.charCount, 0);

  if (Object.keys(options.translations).length === 0 && totalTranslatedLines === 0) {
    throw new Error('本遊戲尚無已翻譯文本，請先完成翻譯後再輸出小說 PDF');
  }

  const rawBookTitle = (options.gameTitle || structured.gameTitle || path.basename(gameDir)).trim();
  const bookTitle = (
    options.translations[rawBookTitle]?.trim() ||
    applyGlossaryFallback(rawBookTitle, options.glossary) ||
    rawBookTitle
  ).trim();
  const { fontBytes } = await resolveNovelCjkFontBytes(options.assetsDir, options.customFontPath);

  const pdfDoc = await PDFDocument.create();
  pdfDoc.registerFontkit(fontkit);
  pdfDoc.setTitle(`${bookTitle} — ${targetLang}小說整理版`);
  pdfDoc.setAuthor('FapTool Novel Organizer');
  pdfDoc.setCreator('FapTool');
  pdfDoc.setCreationDate(new Date());

  // CRITICAL: Always embed TrueType (`glyf`) CJK fonts with `{ subset: false }`.
  // `@pdf-lib/fontkit` v1.1.1's TTFSubset renumbers glyph IDs inconsistently for large CJK fonts,
  // dropping ~70% of glyphs into tofu/garbled boxes when `subset: true` is used.
  const cjkFont: PDFFont = await pdfDoc.embedFont(fontBytes, { subset: false });
  const fh = createFontHelper(cjkFont);

  // JIS B5 Light-Novel Geometry (498.90 x 708.66 pt)
  const PAGE_W = 498.9;
  const PAGE_H = 708.66;
  const MARGIN_X = 52;
  const MARGIN_TOP = 60;
  const MARGIN_BOTTOM = 52;
  const CONTENT_W = PAGE_W - MARGIN_X * 2; // 394.9 pt (~34 CJK chars/line)
  const TOP_Y = PAGE_H - MARGIN_TOP;
  const MIN_Y = MARGIN_BOTTOM;

  const BODY_SIZE = 11.5;
  const BODY_LEADING = 20.5;
  const PARA_GAP = 7.5;

  // Palette: Warm Ivory Paper + Crisp Charcoal Ink + Plum Speaker Accent
  const COLOR_PAPER = rgb(0.988, 0.982, 0.968);
  const COLOR_INK = rgb(0.13, 0.13, 0.15);
  const COLOR_MUTED = rgb(0.47, 0.46, 0.49);
  const COLOR_SPEAKER = rgb(0.56, 0.15, 0.25);
  const COLOR_ACCENT = rgb(0.24, 0.21, 0.34);
  const COLOR_CHOICE = rgb(0.16, 0.33, 0.51);
  const COLOR_RULE = rgb(0.83, 0.8, 0.76);

  const truncateToWidth = (txt: string, size: number, maxW: number): string => {
    const safe = fh.sanitizeText(txt);
    if (fh.textWidth(safe, size) <= maxW) return safe;
    const ellW = fh.textWidth('…', size);
    const chars = Array.from(safe);
    let acc = '';
    let accW = 0;
    for (const ch of chars) {
      const cw = fh.charWidth(ch, size);
      if (accW + cw + ellW > maxW) break;
      acc += ch;
      accW += cw;
    }
    return `${acc}…`;
  };

  // Step 1: Lay out all body chapters into virtual pages first so TOC has exact page numbers
  const bodyPages: VirtualBodyPage[] = [];
  const chapterStartBodyIdx: number[] = [];

  let curPage: VirtualBodyPage | null = null;
  let cursorY = TOP_Y;

  const startNewBodyPage = (chapterTitle: string): VirtualBodyPage => {
    const p: VirtualBodyPage = { chapterTitle, items: [] };
    bodyPages.push(p);
    curPage = p;
    cursorY = TOP_Y;
    return p;
  };

  const ensureSpace = (neededHeight: number, chapterTitle: string): VirtualBodyPage => {
    if (!curPage || cursorY - neededHeight < MIN_Y) {
      return startNewBodyPage(chapterTitle);
    }
    return curPage;
  };

  for (let ci = 0; ci < structured.chapters.length; ci++) {
    const ch = structured.chapters[ci];
    const safeChTitle = fh.sanitizeText(ch.title);

    // Major chapters start on a fresh page; tiny micro-scenes share space when >52% remains
    const canSharePage =
      curPage !== null &&
      ch.blocks.length <= 4 &&
      cursorY - MIN_Y > (TOP_Y - MIN_Y) * 0.52;

    if (!canSharePage) {
      startNewBodyPage(safeChTitle);
    } else {
      cursorY -= 20;
      curPage!.chapterTitle = safeChTitle;
    }

    chapterStartBodyIdx.push(bodyPages.length - 1);

    // Clean Chapter Header Block (no internal .ks/.rpy file path clutter)
    const chTitleLines = fh.wrapParagraph(safeChTitle, 16, CONTENT_W, CONTENT_W);
    const headerBlockHeight = 16 + chTitleLines.length * 23 + 22;
    const pHead = ensureSpace(headerBlockHeight, safeChTitle);

    pHead.items.push({
      kind: 'text',
      text: fh.sanitizeText(`CHAPTER ${String(ch.index).padStart(2, '0')}`),
      x: MARGIN_X,
      y: cursorY - 8.5,
      size: 8.5,
      color: 'muted',
    });
    cursorY -= 17;

    for (const tl of chTitleLines) {
      pHead.items.push({
        kind: 'text',
        text: tl,
        x: MARGIN_X,
        y: cursorY - 16,
        size: 16,
        color: 'accent',
      });
      cursorY -= 23;
    }

    cursorY -= 4;
    pHead.items.push({
      kind: 'rule',
      x: MARGIN_X,
      x2: PAGE_W - MARGIN_X,
      y: cursorY,
      thickness: 0.7,
    });
    cursorY -= 18;

    let lastDisplayedSpeaker: string | null = null;

    // Chapter Body Blocks
    for (const blk of ch.blocks) {
      if (blk.kind === 'scene_break') {
        lastDisplayedSpeaker = null;
        const p = ensureSpace(BODY_LEADING * 1.6, safeChTitle);
        const divider = fh.sanitizeText('＊　　＊　　＊');
        const dw = fh.textWidth(divider, 10);
        cursorY -= 4;
        p.items.push({
          kind: 'text',
          text: divider,
          x: MARGIN_X + Math.max(0, (CONTENT_W - dw) / 2),
          y: cursorY - 12,
          size: 10,
          color: 'muted',
        });
        cursorY -= BODY_LEADING + PARA_GAP;
        continue;
      }

      if (blk.kind === 'heading') {
        lastDisplayedSpeaker = null;
        const subLines = fh.wrapParagraph(`◆ ${blk.title}`, 12.5, CONTENT_W, CONTENT_W);
        cursorY -= 6;
        for (const sl of subLines) {
          const p = ensureSpace(24, safeChTitle);
          p.items.push({
            kind: 'text',
            text: sl,
            x: MARGIN_X,
            y: cursorY - 12.5,
            size: 12.5,
            color: 'accent',
          });
          cursorY -= 21;
        }
        cursorY -= 5;
        continue;
      }

      if (blk.kind === 'choice') {
        lastDisplayedSpeaker = null;
        cursorY -= 3;
        for (const opt of blk.options) {
          const optLines = fh.wrapParagraph(`▸ 選項：${opt}`, 10.8, CONTENT_W - 22, CONTENT_W - 34);
          for (let li = 0; li < optLines.length; li++) {
            const p = ensureSpace(19, safeChTitle);
            p.items.push({
              kind: 'text',
              text: optLines[li],
              x: MARGIN_X + (li === 0 ? 12 : 24),
              y: cursorY - 11,
              size: 10.8,
              color: 'choice',
            });
            cursorY -= 18.5;
          }
        }
        cursorY -= PARA_GAP + 2;
        continue;
      }

      if (blk.kind === 'dialogue') {
        const cleanSp = blk.speaker ? fh.sanitizeText(blk.speaker).trim() : '';
        let speechBody = mergeSoftLineBreaks(blk.text.trim());
        // Add CJK quotation marks when speaker is explicit and line isn't already wrapped in quotes/parens
        if (cleanSp && !/^[「『（(“"]/.test(speechBody)) {
          speechBody = `「${speechBody}」`;
        }
        if (speechBody.startsWith('「') && !speechBody.includes('」')) {
          speechBody = `${speechBody}」`;
        }

        const hang = /^[「『（(“"]/.test(speechBody) ? BODY_SIZE : 0;
        const lines = fh.wrapParagraph(speechBody, BODY_SIZE, CONTENT_W, CONTENT_W - hang);
        const needSpeakerLabel = Boolean(cleanSp) && cleanSp !== lastDisplayedSpeaker;

        if (cleanSp) {
          if (needSpeakerLabel) {
            // Keep speaker label together with at least the first line of speech (no orphan speaker at page bottom)
            const spLabelHeight = 16;
            const pSp = ensureSpace(spLabelHeight + BODY_LEADING * 1.1, safeChTitle);
            cursorY -= 2;
            pSp.items.push({
              kind: 'text',
              text: fh.sanitizeText(`▸ ${cleanSp}`),
              x: MARGIN_X,
              y: cursorY - 9.8,
              size: 9.8,
              color: 'speaker',
            });
            cursorY -= 15.5;
          }
          lastDisplayedSpeaker = cleanSp;
        } else {
          lastDisplayedSpeaker = null;
        }

        for (let li = 0; li < lines.length; li++) {
          const p = ensureSpace(BODY_LEADING, safeChTitle);
          p.items.push({
            kind: 'text',
            text: lines[li],
            x: MARGIN_X + (li === 0 ? 0 : hang),
            y: cursorY - BODY_SIZE,
            size: BODY_SIZE,
            color: 'ink',
          });
          cursorY -= BODY_LEADING;
        }
        cursorY -= PARA_GAP;
        continue;
      }

      // Narration paragraph: traditional 2-ideograph indent (`　　`)
      lastDisplayedSpeaker = null;
      const narRaw = mergeSoftLineBreaks(blk.text.trim());
      const startsWithOpenBracket = /^[「『（]/.test(narRaw);
      const indented = startsWithOpenBracket || /^[\u3000\s]/.test(narRaw) ? narRaw : `\u3000\u3000${narRaw}`;
      const narHang = startsWithOpenBracket ? BODY_SIZE : 0;
      const lines = fh.wrapParagraph(indented, BODY_SIZE, CONTENT_W, CONTENT_W - narHang);
      for (let li = 0; li < lines.length; li++) {
        const p = ensureSpace(BODY_LEADING, safeChTitle);
        p.items.push({
          kind: 'text',
          text: lines[li],
          x: MARGIN_X + (li === 0 ? 0 : narHang),
          y: cursorY - BODY_SIZE,
          size: BODY_SIZE,
          color: 'ink',
        });
        cursorY -= BODY_LEADING;
      }
      cursorY -= PARA_GAP;
    }
  }

  // Step 2: Compute TOC page count so exact 1-based page numbers are known for every chapter
  const TOC_ROWS_PER_PAGE = 23;
  const tocPageCount = Math.max(1, Math.ceil(structured.chapters.length / TOC_ROWS_PER_PAGE));
  const frontMatterPages = 1 + tocPageCount; // Cover (1) + TOC (tocPageCount)
  const totalPdfPages = frontMatterPages + bodyPages.length;

  const paintPageBackground = (page: PDFPage) => {
    page.drawRectangle({
      x: 0,
      y: 0,
      width: PAGE_W,
      height: PAGE_H,
      color: COLOR_PAPER,
    });
  };

  // Step 3A: Draw Centered Editorial Cover / Title Page (Page 1)
  const coverPage = pdfDoc.addPage([PAGE_W, PAGE_H]);
  paintPageBackground(coverPage);

  // Refined double frame
  coverPage.drawRectangle({
    x: 28,
    y: 28,
    width: PAGE_W - 56,
    height: PAGE_H - 56,
    borderColor: COLOR_RULE,
    borderWidth: 1.0,
  });
  coverPage.drawRectangle({
    x: 33,
    y: 33,
    width: PAGE_W - 66,
    height: PAGE_H - 66,
    borderColor: COLOR_RULE,
    borderWidth: 0.45,
  });

  const kicker = fh.sanitizeText(`ADV 視覺小說劇本整理集 · ${targetLang}`);
  const kickerW = fh.textWidth(kicker, 10);
  coverPage.drawText(kicker, {
    x: (PAGE_W - kickerW) / 2,
    y: PAGE_H - 180,
    size: 10,
    font: cjkFont,
    color: COLOR_SPEAKER,
  });

  const titleLines = fh.wrapParagraph(bookTitle, 22, CONTENT_W - 24, CONTENT_W - 24);
  let titleY = PAGE_H - 228;
  for (const tl of titleLines.slice(0, 4)) {
    const tlw = fh.textWidth(tl, 22);
    coverPage.drawText(tl, {
      x: Math.max(MARGIN_X, (PAGE_W - tlw) / 2),
      y: titleY,
      size: 22,
      font: cjkFont,
      color: COLOR_INK,
    });
    titleY -= 32;
  }

  coverPage.drawLine({
    start: { x: PAGE_W / 2 - 42, y: titleY - 8 },
    end: { x: PAGE_W / 2 + 42, y: titleY - 8 },
    thickness: 1.0,
    color: COLOR_SPEAKER,
  });

  const nowStr = new Date().toISOString().slice(0, 10);
  const metaRows = [
    `遊戲引擎：${structured.engine}`,
    ...(options.productCode ? [`作品編號：${options.productCode}`] : []),
    ...(options.styleName ? [`翻譯風格：${options.styleName}`] : []),
    `收錄章節：共 ${structured.chapters.length} 章 · ${totalPdfPages} 頁`,
    `劇本統計：已收錄 ${totalTranslatedLines.toLocaleString()} 句 · 約 ${totalChars.toLocaleString()} 字`,
    `整理日期：${nowStr}`,
  ];

  let metaY = 186;
  for (const row of metaRows) {
    const safeRow = fh.sanitizeText(row);
    const rw = fh.textWidth(safeRow, 9.5);
    coverPage.drawText(safeRow, {
      x: Math.max(MARGIN_X, (PAGE_W - rw) / 2),
      y: metaY,
      size: 9.5,
      font: cjkFont,
      color: COLOR_MUTED,
    });
    metaY -= 18;
  }

  // Step 3B: Draw Table of Contents Pages with Dotted Leaders (no solid strikethrough bar)
  const dotChar = fh.sanitizeText('・');
  const dotGapW = fh.textWidth(`${dotChar} `, 9);

  for (let ti = 0; ti < tocPageCount; ti++) {
    const tocPage = pdfDoc.addPage([PAGE_W, PAGE_H]);
    paintPageBackground(tocPage);

    const tocHeading = fh.sanitizeText(ti === 0 ? '目　錄' : `目　錄（續 ${ti + 1}）`);
    tocPage.drawText(tocHeading, {
      x: MARGIN_X,
      y: TOP_Y - 14,
      size: 16.5,
      font: cjkFont,
      color: COLOR_ACCENT,
    });
    tocPage.drawLine({
      start: { x: MARGIN_X, y: TOP_Y - 25 },
      end: { x: PAGE_W - MARGIN_X, y: TOP_Y - 25 },
      thickness: 0.7,
      color: COLOR_RULE,
    });

    const slice = structured.chapters.slice(ti * TOC_ROWS_PER_PAGE, (ti + 1) * TOC_ROWS_PER_PAGE);
    let rowY = TOP_Y - 54;
    for (let si = 0; si < slice.length; si++) {
      const ch = slice[si];
      const chIdx = ti * TOC_ROWS_PER_PAGE + si;
      const targetPageNum = frontMatterPages + chapterStartBodyIdx[chIdx] + 1;
      const pageStr = fh.sanitizeText(`P. ${targetPageNum}`);
      const pageStrW = fh.textWidth(pageStr, 9.8);

      const maxLabelW = CONTENT_W - pageStrW - 28;
      const label = truncateToWidth(ch.title, 10.5, maxLabelW);

      tocPage.drawText(label, {
        x: MARGIN_X,
        y: rowY,
        size: 10.5,
        font: cjkFont,
        color: COLOR_INK,
      });

      const labelW = fh.textWidth(label, 10.5);
      const dotStart = MARGIN_X + labelW + 8;
      const dotEnd = PAGE_W - MARGIN_X - pageStrW - 8;
      if (dotEnd - dotStart > dotGapW * 2) {
        const count = Math.floor((dotEnd - dotStart) / Math.max(4, dotGapW));
        const leaderStr = Array.from({ length: count }, () => dotChar).join(' ');
        tocPage.drawText(leaderStr, {
          x: dotStart,
          y: rowY + 0.5,
          size: 9,
          font: cjkFont,
          color: COLOR_RULE,
        });
      }

      tocPage.drawText(pageStr, {
        x: PAGE_W - MARGIN_X - pageStrW,
        y: rowY,
        size: 9.8,
        font: cjkFont,
        color: COLOR_MUTED,
      });

      rowY -= 23.5;
    }

    const tocFooter = fh.sanitizeText(`— ${2 + ti} / ${totalPdfPages} —`);
    const tfw = fh.textWidth(tocFooter, 8.5);
    tocPage.drawText(tocFooter, {
      x: (PAGE_W - tfw) / 2,
      y: 26,
      size: 8.5,
      font: cjkFont,
      color: COLOR_MUTED,
    });
  }

  // Step 3C: Render All Body Pages
  const safeRunningBookTitle = truncateToWidth(bookTitle, 8, CONTENT_W * 0.46);

  const pickColor = (c?: PositionedDrawItem['color']) => {
    if (c === 'speaker') return COLOR_SPEAKER;
    if (c === 'muted') return COLOR_MUTED;
    if (c === 'accent') return COLOR_ACCENT;
    if (c === 'choice') return COLOR_CHOICE;
    return COLOR_INK;
  };

  for (let pi = 0; pi < bodyPages.length; pi++) {
    const vp = bodyPages[pi];
    const pdfPageNum = frontMatterPages + pi + 1;
    const page = pdfDoc.addPage([PAGE_W, PAGE_H]);
    paintPageBackground(page);

    // Clean non-overlapping Running Header
    page.drawText(safeRunningBookTitle, {
      x: MARGIN_X,
      y: PAGE_H - 32,
      size: 8,
      font: cjkFont,
      color: COLOR_MUTED,
    });
    const runCh = truncateToWidth(vp.chapterTitle, 8, CONTENT_W * 0.48);
    const runChW = fh.textWidth(runCh, 8);
    page.drawText(runCh, {
      x: PAGE_W - MARGIN_X - runChW,
      y: PAGE_H - 32,
      size: 8,
      font: cjkFont,
      color: COLOR_MUTED,
    });
    page.drawLine({
      start: { x: MARGIN_X, y: PAGE_H - 38 },
      end: { x: PAGE_W - MARGIN_X, y: PAGE_H - 38 },
      thickness: 0.35,
      color: COLOR_RULE,
    });

    // Page Content Items
    for (const item of vp.items) {
      if (item.kind === 'rule') {
        page.drawLine({
          start: { x: item.x, y: item.y },
          end: { x: item.x2 ?? PAGE_W - MARGIN_X, y: item.y },
          thickness: item.thickness ?? 0.6,
          color: COLOR_RULE,
        });
      } else if (item.text) {
        page.drawText(item.text, {
          x: item.x,
          y: item.y,
          size: item.size ?? BODY_SIZE,
          font: cjkFont,
          color: pickColor(item.color),
        });
      }
    }

    // Running Footer
    const footerStr = fh.sanitizeText(`— ${pdfPageNum} / ${totalPdfPages} —`);
    const fw = fh.textWidth(footerStr, 8.5);
    page.drawText(footerStr, {
      x: (PAGE_W - fw) / 2,
      y: 26,
      size: 8.5,
      font: cjkFont,
      color: COLOR_MUTED,
    });
  }

  const pdfBytes = Buffer.from(await pdfDoc.save({ useObjectStreams: false }));
  let fileName = sanitizeNovelPdfFilename(bookTitle, targetLang);
  let targetPath = path.join(gameDir, fileName);

  // Atomic write into gameDir (with fallback filename if existing PDF is currently locked open in a Windows PDF viewer)
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, pdfBytes);
    try {
      fs.renameSync(tmpPath, targetPath);
    } catch (renameErr: unknown) {
      const code = (renameErr as NodeJS.ErrnoException)?.code;
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
        // Target PDF is currently open in Edge / Adobe Reader on Windows: write under non-conflicting timestamped name
        const baseNoExt = fileName.replace(/\.pdf$/i, '');
        const stamp = new Date().toISOString().replace(/[:T-]/g, '').slice(0, 12);
        fileName = `${baseNoExt}_${stamp}.pdf`;
        targetPath = path.join(gameDir, fileName);
        fs.renameSync(tmpPath, targetPath);
      } else {
        throw renameErr;
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }

  return {
    pdfPath: targetPath,
    fileName,
    gameTitle: bookTitle,
    engine: structured.engine,
    chapterCount: structured.chapters.length,
    lineCount: totalLines,
    translatedLineCount: totalTranslatedLines,
    charCount: totalChars,
    pageCount: totalPdfPages,
    bytesWritten: pdfBytes.length,
  };
}
