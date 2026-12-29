/**
 * Artemis Engine binary script (`.asb` / `.iet`) parser, translator, CG-flag scanner,
 * Novel PDF extractor, and zero-drift binary rebuilder.
 *
 * Binary format verified against GARbro / VNTextPatch (`ArtemisAsbScript.cs`) and
 * `lifegpc/msg-tool` (`src/scripts/artemis/asb.rs`):
 *
 *   [0x00 .. 0x05)  magic: "ASB\0\0" (0x41 0x53 0x42 0x00 0x00)
 *   [0x05 .. 0x09)  uint32 LE numItems
 *   Repeat numItems times:
 *     uint32 LE type:
 *       0 => Command:
 *              string name       (uint32 LE byteLen, bytes[byteLen], 0x00)
 *              uint32 LE lineNumber
 *              uint32 LE attrCount
 *              Repeat attrCount times:
 *                string key
 *                string value
 *       1 => Label:
 *              string labelName
 *
 * CRITICAL ZERO-CRASH INVARIANT:
 *   Control-flow commands (`if`, `elseif`, `loop`, `\x0bgoto`) store absolute 0-based
 *   item indices in internal `\x0bindex` attributes. Therefore, our patcher NEVER inserts
 *   or deletes items from `items[]` — `items.length` stays 100% IDENTICAL, preserving
 *   every branch, loop, choice jump, and H-scene trigger byte-for-byte.
 */

import {
  decodeShiftJisLuaSafe,
  scanArtemisCgFlagsFromScripts,
  type ArtemisCgFlagSpec,
} from './localeFixer';

export interface AsbCommandItem {
  kind: 'command';
  name: string;
  lineNumber: number;
  /** Ordered key/value attribute pairs preserving original order and internal `\x0b*` keys. */
  attrs: Array<[string, string]>;
}

export interface AsbLabelItem {
  kind: 'label';
  name: string;
}

export type AsbItem = AsbCommandItem | AsbLabelItem;

export interface ParsedAsbFile {
  items: AsbItem[];
  encoding: 'utf8' | 'shift_jis';
  /** Optional trailing bytes after the last parsed item (preserved losslessly on rebuild). */
  trailingBytes?: Buffer;
}

export interface AsbNovelBlockLike {
  kind: 'dialogue' | 'narration' | 'choice';
  speaker?: string;
  text?: string;
  options?: string[];
}

const ASB_MAGIC = Buffer.from([0x41, 0x53, 0x42, 0x00, 0x00]); // "ASB\0\0"
const MAX_SANE_ASB_ITEMS = 500_000;
const MAX_SANE_ASB_ATTRS = 4096;
const MAX_SANE_ASB_STRLEN = 4 * 1024 * 1024;

const HAS_CJK_OR_ALPHA_RE = /[A-Za-z0-9\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/;
const HAS_JP_KANA_RE = /[\u3040-\u309f\u30a0-\u30ff]/;
const ASSET_LIKE_RE =
  /^(?:[a-zA-Z0-9_./\\-]+\.(?:png|jpg|jpeg|webp|bmp|tga|ogg|wav|mp3|opus|mp4|mpg|wmv|avi|ogv|lua|ast|asb|iet|txt|ttf|otf|json|csv|ini|dat|pfs)|#[0-9a-fA-F]{3,8}|[+-]?\d+(?:\.\d+)?)$/;

const ASB_LINEBREAK_CMDS = new Set(['rt', 'rt2', 'r', 'br', 'cr', 'nl']);
const ASB_INLINE_RUN_CMDS = new Set(['print', 'ruby', '/ruby', 'endruby', 'rt', 'rt2', 'r', 'br']);
const ASB_CHOICE_CMDS = new Set(['sel_text', 'select', 'sel', 'choice', 'link']);
const ASB_TITLE_CMDS = new Set(['savetitle', 'title', 'chapter', 'settitle']);
const ASB_TEXT_ATTR_CMDS = new Set(['text', 'mes', 'msg', 'caption', 'telop', 'log']);

function decodeAsbBytes(raw: Buffer, luaSafe = false): { text: string; isShiftJis: boolean } {
  if (raw.length === 0) return { text: '', isShiftJis: false };
  try {
    return {
      text: new TextDecoder('utf-8', { fatal: true }).decode(raw),
      isShiftJis: false,
    };
  } catch {
    try {
      return {
        text: luaSafe ? decodeShiftJisLuaSafe(raw) : new TextDecoder('shift_jis').decode(raw),
        isShiftJis: true,
      };
    } catch {
      return {
        text: raw.toString('utf8'),
        isShiftJis: false,
      };
    }
  }
}

export function isArtemisAsbBuffer(buf: Buffer): boolean {
  return buf.length >= 9 && buf.subarray(0, 5).equals(ASB_MAGIC);
}

/**
 * Parses an Artemis binary `.asb` / `.iet` buffer into structured items.
 * Returns `null` if the buffer is not a valid ASB binary stream.
 */
export function parseArtemisAsb(buf: Buffer): ParsedAsbFile | null {
  if (!isArtemisAsbBuffer(buf)) return null;

  let offset = 5;
  const numItems = buf.readUInt32LE(offset);
  offset += 4;
  if (numItems > MAX_SANE_ASB_ITEMS) return null;

  let sawShiftJis = false;

  const readString = (luaSafe = false): string | null => {
    if (offset + 4 > buf.length) return null;
    const len = buf.readUInt32LE(offset);
    offset += 4;
    if (len > MAX_SANE_ASB_STRLEN || offset + len + 1 > buf.length) return null;
    const raw = buf.subarray(offset, offset + len);
    const nul = buf[offset + len];
    if (nul !== 0) return null;
    offset += len + 1;
    const decoded = decodeAsbBytes(raw, luaSafe);
    if (decoded.isShiftJis) sawShiftJis = true;
    return decoded.text;
  };

  const items: AsbItem[] = [];
  for (let i = 0; i < numItems; i++) {
    if (offset + 4 > buf.length) return null;
    const type = buf.readUInt32LE(offset);
    offset += 4;

    if (type === 0) {
      const name = readString();
      if (name === null || offset + 8 > buf.length) return null;
      const lineNumber = buf.readUInt32LE(offset);
      offset += 4;
      const attrCount = buf.readUInt32LE(offset);
      offset += 4;
      if (attrCount > MAX_SANE_ASB_ATTRS) return null;
      const cmdLow = name.toLowerCase();
      const isLuaLikeCmd = cmdLow === 'lua' || cmdLow === 'eval';
      const attrs: Array<[string, string]> = [];
      for (let a = 0; a < attrCount; a++) {
        const key = readString();
        const isLuaAttr = isLuaLikeCmd && key !== null && (key === '0' || key.toLowerCase() === 'script' || key.toLowerCase() === 'exp');
        const val = readString(isLuaAttr);
        if (key === null || val === null) return null;
        attrs.push([key, val]);
      }
      items.push({ kind: 'command', name, lineNumber, attrs });
    } else if (type === 1) {
      const labelName = readString();
      if (labelName === null) return null;
      items.push({ kind: 'label', name: labelName });
    } else {
      return null;
    }
  }

  const trailingBytes = offset < buf.length ? Buffer.from(buf.subarray(offset)) : undefined;

  return {
    items,
    encoding: sawShiftJis ? 'shift_jis' : 'utf8',
    ...(trailingBytes && trailingBytes.length > 0 ? { trailingBytes } : {}),
  };
}

/**
 * Serializes a parsed Artemis `.asb` structure back into a valid binary `ASB\0\0` Buffer
 * encoded in UTF-8 (native encoding of Artemis Engine's C++/Lua runtime).
 */
export function buildArtemisAsbBuffer(items: AsbItem[], trailingBytes?: Buffer): Buffer {
  const chunks: Buffer[] = [];
  const pushU32 = (n: number) => {
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32LE(n >>> 0, 0);
    chunks.push(b);
  };
  const pushStr = (s: string) => {
    const raw = Buffer.from(s, 'utf8');
    pushU32(raw.length);
    chunks.push(raw);
    chunks.push(Buffer.from([0x00]));
  };

  chunks.push(ASB_MAGIC);
  pushU32(items.length);

  for (const item of items) {
    if (item.kind === 'command') {
      pushU32(0);
      pushStr(item.name);
      pushU32(item.lineNumber);
      pushU32(item.attrs.length);
      for (const [k, v] of item.attrs) {
        pushStr(k);
        pushStr(v);
      }
    } else {
      pushU32(1);
      pushStr(item.name);
    }
  }

  if (trailingBytes && trailingBytes.length > 0) {
    chunks.push(trailingBytes);
  }

  return Buffer.concat(chunks);
}

function getAttr(cmd: AsbCommandItem, key: string): string | undefined {
  for (const [k, v] of cmd.attrs) {
    if (k === key) return v;
  }
  return undefined;
}

function setAttr(cmd: AsbCommandItem, key: string, value: string): void {
  for (let i = 0; i < cmd.attrs.length; i++) {
    if (cmd.attrs[i][0] === key) {
      cmd.attrs[i] = [key, value];
      return;
    }
  }
  cmd.attrs.push([key, value]);
}

function isMeaningfulAsbText(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (!HAS_CJK_OR_ALPHA_RE.test(trimmed)) return false;
  if (ASSET_LIKE_RE.test(trimmed)) return false;
  if (/^[a-z0-9_/:.+-]+$/i.test(trimmed) && !HAS_JP_KANA_RE.test(trimmed)) return false;
  return true;
}

function enforceAsbGlossaryOnDialogue(
  origText: string,
  translated: string,
  glossary?: Record<string, string>,
): string {
  if (!glossary || !translated) return translated;
  const keys = Object.keys(glossary).filter((k) => k && glossary[k] && k !== glossary[k]);
  if (keys.length === 0) return translated;
  // If the original text starts with a bracketed speaker `【名前】...`, enforce glossary on the speaker prefix
  const origBracket = /^【([^【】\r\n]{1,20})】/.exec(origText.trim());
  if (origBracket) {
    const gVal = glossary[origBracket[1].trim()];
    if (gVal && gVal.trim()) {
      const trBracket = /^(\s*)【[^【】\r\n]{1,28}】/.exec(translated);
      if (trBracket) {
        return `${trBracket[1]}【${gVal.trim()}】${translated.slice(trBracket[0].length)}`;
      }
    }
  }
  // Also replace any remaining untranslated source glossary keys in translated output
  let out = translated;
  for (const k of keys.sort((a, b) => b.length - a.length)) {
    if (out.includes(k)) {
      out = out.split(k).join(glossary[k]);
    }
  }
  return out;
}

function resolveAsbSpeaker(
  origName: string,
  translations?: Record<string, string>,
  glossary?: Record<string, string>,
): string | null {
  const trimmed = origName.trim();
  if (!trimmed) return null;
  // 1. Strict glossary priority (beats stale AI translation cache)
  if (glossary) {
    const exact = glossary[trimmed] ?? glossary[origName];
    if (exact && exact.trim()) return exact.trim();
  }
  // 2. Direct translation lookup
  if (translations) {
    const tr = translations[origName] ?? translations[trimmed];
    if (tr && tr.trim()) {
      return enforceAsbGlossaryOnDialogue(origName, tr.trim(), glossary);
    }
  }
  return null;
}

function resolveAsbText(
  origText: string,
  translations?: Record<string, string>,
  glossary?: Record<string, string>,
): string | null {
  if (!translations) return null;
  const tr = translations[origText] ?? translations[origText.trim()];
  if (!tr || !tr.trim()) return null;
  return enforceAsbGlossaryOnDialogue(origText, tr, glossary);
}

/**
 * Resolves which attribute of an Artemis `[name ...]` command holds the display name.
 * Matches `msg-tool` (`asb.rs`):
 *   - 1 positional arg (`"0": "エリザ"`) -> display is `"0"` (when patched, keep `"0"` as ID and insert `"1"`!)
 *   - 2+ positional args (`"0": "エリザ", "1": "表示名"`) -> display is last numeric key (`"1"`), keeping `"0"` as ID.
 *   - Named attribute `text` / `disp` / `name` fallback if no numeric key exists.
 */
function inspectAsbNameCommand(cmd: AsbCommandItem): {
  origDisplay: string;
  idKey: string | null;
  displayKey: string;
  shouldInsertSecondArg: boolean;
} | null {
  const numericAttrs = cmd.attrs
    .filter(([k]) => /^\d+$/.test(k))
    .sort((a, b) => Number.parseInt(a[0], 10) - Number.parseInt(b[0], 10));

  if (numericAttrs.length >= 2) {
    const last = numericAttrs[numericAttrs.length - 1];
    if (isMeaningfulAsbText(last[1])) {
      return {
        origDisplay: last[1],
        idKey: numericAttrs[0][0],
        displayKey: last[0],
        shouldInsertSecondArg: false,
      };
    }
  }
  if (numericAttrs.length === 1) {
    const first = numericAttrs[0];
    if (isMeaningfulAsbText(first[1])) {
      return {
        origDisplay: first[1],
        idKey: first[0],
        displayKey: '1',
        shouldInsertSecondArg: true,
      };
    }
  }

  for (const candKey of ['disp', 'text', 'name']) {
    const val = getAttr(cmd, candKey);
    if (val && isMeaningfulAsbText(val)) {
      return {
        origDisplay: val,
        idKey: null,
        displayKey: candKey,
        shouldInsertSecondArg: false,
      };
    }
  }
  return null;
}

interface PrintRunSegment {
  printIndices: number[];
  rubyIndices: number[];
}

/**
 * Extracts translatable entries (with speaker names and choices) OR patches a parsed
 * Artemis `.asb` binary buffer in-place WITHOUT changing `items.length`.
 */
export function processArtemisAsbBuffer(
  buf: Buffer,
  mode: 'extract' | 'patch',
  translations?: Record<string, string>,
  glossary?: Record<string, string>,
): {
  valid: boolean;
  entries: Array<{ text: string; isSpeaker?: boolean; context?: string }>;
  speakers: string[];
  patchedBuffer: Buffer;
  replaced: number;
  detectedEncoding?: 'utf8' | 'shift_jis';
} {
  const parsed = parseArtemisAsb(buf);
  if (!parsed) {
    return { valid: false, entries: [], speakers: [], patchedBuffer: buf, replaced: 0 };
  }

  const items = parsed.items;
  const entries: Array<{ text: string; isSpeaker?: boolean; context?: string }> = [];
  const speakersSet = new Set<string>();
  let replaced = 0;

  let i = 0;
  while (i < items.length) {
    const item = items[i];
    if (item.kind !== 'command') {
      i++;
      continue;
    }

    const cmdLower = item.name.toLowerCase();

    // 1. Contiguous `print` / `ruby` / `/ruby` / `rt` dialogue run
    if (cmdLower === 'print' || cmdLower === 'ruby') {
      const segments: PrintRunSegment[] = [{ printIndices: [], rubyIndices: [] }];
      const lineParts: string[] = [''];
      let j = i;
      while (j < items.length) {
        const cur = items[j];
        if (cur.kind !== 'command') break;
        const curLower = cur.name.toLowerCase();
        if (!ASB_INLINE_RUN_CMDS.has(curLower)) break;

        if (curLower === 'print') {
          const data = getAttr(cur, 'data') ?? getAttr(cur, 'text') ?? getAttr(cur, '0') ?? '';
          segments[segments.length - 1].printIndices.push(j);
          lineParts[lineParts.length - 1] += data;
        } else if (curLower === 'ruby') {
          segments[segments.length - 1].rubyIndices.push(j);
        } else if (ASB_LINEBREAK_CMDS.has(curLower)) {
          segments.push({ printIndices: [], rubyIndices: [] });
          lineParts.push('');
        }
        j++;
      }

      const fullText = lineParts.join('\n').replace(/\n+$/g, '');
      const hasAnyPrint = segments.some((s) => s.printIndices.length > 0);
      if (hasAnyPrint && isMeaningfulAsbText(fullText)) {
        if (mode === 'extract') {
          entries.push({ text: fullText, context: 'dialogue' });
        } else {
          const tr = resolveAsbText(fullText, translations, glossary);
          if (tr !== null && tr !== fullText) {
            // Distribute translated lines across existing `rt`-separated print segments
            // WITHOUT adding or removing any item from `items[]`!
            const nonEmptySegs = segments.filter((s) => s.printIndices.length > 0);
            const trLines = tr.split(/\r?\n/);

            if (nonEmptySegs.length === 1) {
              const seg = nonEmptySegs[0];
              const primaryCmd = items[seg.printIndices[0]] as AsbCommandItem;
              const targetKey =
                getAttr(primaryCmd, 'data') !== undefined
                  ? 'data'
                  : getAttr(primaryCmd, 'text') !== undefined
                    ? 'text'
                    : '0';
              // Artemis `[print]` expects single-line strings (line breaks are `[rt]` commands)
              setAttr(primaryCmd, targetKey, tr.replace(/\r?\n+/g, ''));
              for (let k = 1; k < seg.printIndices.length; k++) {
                const extraCmd = items[seg.printIndices[k]] as AsbCommandItem;
                const extraKey =
                  getAttr(extraCmd, 'data') !== undefined
                    ? 'data'
                    : getAttr(extraCmd, 'text') !== undefined
                      ? 'text'
                      : '0';
                setAttr(extraCmd, extraKey, '');
              }
              for (const rIdx of seg.rubyIndices) {
                const rubyCmd = items[rIdx] as AsbCommandItem;
                if (getAttr(rubyCmd, 'text') !== undefined) {
                  setAttr(rubyCmd, 'text', '');
                }
              }
            } else {
              for (let sIdx = 0; sIdx < nonEmptySegs.length; sIdx++) {
                const seg = nonEmptySegs[sIdx];
                const isLast = sIdx === nonEmptySegs.length - 1;
                const assigned = (
                  isLast ? trLines.slice(sIdx).join('') : (trLines[sIdx] ?? '')
                ).replace(/\r?\n+/g, '');
                const primaryCmd = items[seg.printIndices[0]] as AsbCommandItem;
                const targetKey =
                  getAttr(primaryCmd, 'data') !== undefined
                    ? 'data'
                    : getAttr(primaryCmd, 'text') !== undefined
                      ? 'text'
                      : '0';
                setAttr(primaryCmd, targetKey, assigned);
                for (let k = 1; k < seg.printIndices.length; k++) {
                  const extraCmd = items[seg.printIndices[k]] as AsbCommandItem;
                  const extraKey =
                    getAttr(extraCmd, 'data') !== undefined
                      ? 'data'
                      : getAttr(extraCmd, 'text') !== undefined
                        ? 'text'
                        : '0';
                  setAttr(extraCmd, extraKey, '');
                }
                for (const rIdx of seg.rubyIndices) {
                  const rubyCmd = items[rIdx] as AsbCommandItem;
                  if (getAttr(rubyCmd, 'text') !== undefined) {
                    setAttr(rubyCmd, 'text', '');
                  }
                }
              }
            }
            replaced++;
          }
        }
      }

      i = j;
      continue;
    }

    // 2. Speaker name command: `[name エリザ]` or `[name エリザ 表示名]`
    if (cmdLower === 'name') {
      const info = inspectAsbNameCommand(item);
      if (info) {
        speakersSet.add(info.origDisplay.trim());
        if (mode === 'extract') {
          entries.push({ text: info.origDisplay, isSpeaker: true, context: 'speaker' });
        } else {
          const tr = resolveAsbSpeaker(info.origDisplay, translations, glossary);
          if (tr && tr !== info.origDisplay) {
            setAttr(item, info.displayKey, tr);
            replaced++;
          }
        }
      }
      i++;
      continue;
    }

    // 3. Choice commands: `[sel_text text="..."]`, `[select text="..."]`, etc.
    if (ASB_CHOICE_CMDS.has(cmdLower)) {
      const targetKey =
        getAttr(item, 'text') !== undefined
          ? 'text'
          : getAttr(item, 'title') !== undefined
            ? 'title'
            : getAttr(item, '0') !== undefined && isMeaningfulAsbText(getAttr(item, '0')!)
              ? '0'
              : null;
      if (targetKey) {
        const val = getAttr(item, targetKey)!;
        if (isMeaningfulAsbText(val)) {
          if (mode === 'extract') {
            entries.push({ text: val, context: 'choice' });
          } else {
            const tr = resolveAsbText(val, translations, glossary);
            if (tr && tr !== val) {
              setAttr(item, targetKey, tr);
              replaced++;
            }
          }
        }
      }
      i++;
      continue;
    }

    // 4. History registration: `[RegisterTextToHistory 0=... 1="..."]`
    if (item.name === 'RegisterTextToHistory') {
      const val = getAttr(item, '1');
      if (val && isMeaningfulAsbText(val)) {
        if (mode === 'extract') {
          entries.push({ text: val, context: 'history' });
        } else {
          const tr = resolveAsbText(val, translations, glossary);
          if (tr && tr !== val) {
            setAttr(item, '1', tr);
            replaced++;
          }
        }
      }
      i++;
      continue;
    }

    // 5. Chapter/save titles & explicit text commands
    if (ASB_TITLE_CMDS.has(cmdLower) || ASB_TEXT_ATTR_CMDS.has(cmdLower)) {
      const targetKey =
        getAttr(item, 'text') !== undefined
          ? 'text'
          : getAttr(item, 'data') !== undefined
            ? 'data'
            : getAttr(item, '0') !== undefined
              ? '0'
              : null;
      if (targetKey) {
        const val = getAttr(item, targetKey)!;
        if (isMeaningfulAsbText(val)) {
          if (mode === 'extract') {
            entries.push({ text: val, context: ASB_TITLE_CMDS.has(cmdLower) ? 'title' : 'dialogue' });
          } else {
            const tr = resolveAsbText(val, translations, glossary);
            if (tr && tr !== val) {
              setAttr(item, targetKey, tr);
              replaced++;
            }
          }
        }
      }
      i++;
      continue;
    }

    i++;
  }

  return {
    valid: true,
    entries,
    speakers: Array.from(speakersSet),
    patchedBuffer: mode === 'patch' && replaced > 0 ? buildArtemisAsbBuffer(items, parsed.trailingBytes) : buf,
    replaced,
    detectedEncoding: parsed.encoding,
  };
}

/**
 * Re-encodes a Shift-JIS (CP932) Artemis `.asb` / `.iet` buffer into UTF-8 while keeping
 * `items.length` and every command/attribute structurally identical. Returns `changed: false`
 * if the binary was already UTF-8.
 */
export function transcodeArtemisAsbToUtf8(buf: Buffer): { changed: boolean; buffer: Buffer } {
  const parsed = parseArtemisAsb(buf);
  if (!parsed || parsed.encoding !== 'shift_jis') {
    return { changed: false, buffer: buf };
  }
  return { changed: true, buffer: buildArtemisAsbBuffer(parsed.items, parsed.trailingBytes) };
}

/**
 * Scales font `size` / `fontsize` / `linespace` attributes inside an Artemis `.asb` / `.iet`
 * binary (e.g. `system/msg.iet`, `system/font.iet`, or scenario inline `[font size="26"]`)
 * and optionally replaces Japanese font faces with `tcFontFace`, without altering `items.length`.
 */
export function patchArtemisAsbFontAndScale(
  buf: Buffer,
  options: { fontScalePct?: number; tcFontFace?: string; forceUtf8?: boolean } = {},
): { changed: boolean; buffer: Buffer; scaledCount: number } {
  const parsed = parseArtemisAsb(buf);
  if (!parsed) return { changed: false, buffer: buf, scaledCount: 0 };

  const scalePct = Math.max(75, Math.min(180, Math.round(options.fontScalePct ?? 100)));
  const factor = scalePct / 100;
  const tcFace = options.tcFontFace || '';
  // Strictly match real Japanese Windows/system font face names — NEVER bare logical font style IDs
  // like `font="gothic"` or `font="mincho"` (which Artemis looks up as keys inside `csv.font` / `init.font`!).
  const jpFaceRe =
    /(?:ms\s*p?\s*(?:gothic|mincho|ui\s*gothic)|msgothic|msmincho|meiryo|yu\s*(?:gothic|mincho)|yugoth|hiragino|kozuka|fot-[a-z0-9_-]+|source\s*han\s*(?:sans|serif)\s*jp|noto\s*(?:sans|serif)\s*(?:jp|cjk\s*jp)|ipa\s*p?\s*(?:gothic|mincho)|vl\s*gothic|motoya|migmix|mplus|ＭＳ\s*Ｐ?(?:ゴシック|明朝)|メイリオ|游(?:ゴシック|明朝)|ヒラギノ|小塚|源ノ(?:角|明))/i;
  let scaledCount = 0;
  let mutated = Boolean(options.forceUtf8 && parsed.encoding === 'shift_jis');

  for (const item of parsed.items) {
    if (item.kind !== 'command') continue;
    const cmdLow = item.name.toLowerCase();
    const isExplicitFontCmd = /^(?:font|deffont|textfont|mw_font|msg_font)$/.test(cmdLow);
    const isUiTextCmd = isExplicitFontCmd || /^(?:text|msg|mw|log|backlog|name|sel|select|choice)$/.test(cmdLow);
    if (!isUiTextCmd) continue;

    for (let idx = 0; idx < item.attrs.length; idx++) {
      const [k, v] = item.attrs[idx];
      const kl = k.toLowerCase();
      const canScaleKey =
        kl === 'fontsize' ||
        kl === 'font_size' ||
        kl === 'spacemiddle' ||
        kl === 'linespace' ||
        kl === 'lineheight' ||
        (isExplicitFontCmd && kl === 'size');
      if (scalePct !== 100 && canScaleKey) {
        const num = Number.parseFloat(v);
        if (Number.isFinite(num) && num >= 8 && num <= 96) {
          const next = Math.max(10, Math.min(120, Math.round(num * factor)));
          if (next !== Math.round(num)) {
            item.attrs[idx] = [k, String(next)];
            scaledCount++;
            mutated = true;
          }
        }
      } else if (
        tcFace &&
        (kl === 'face' || kl === 'font' || kl === 'fontname') &&
        !/\.(?:ttf|otf|ttc)$/i.test(v.trim()) &&
        jpFaceRe.test(v)
      ) {
        item.attrs[idx] = [k, tcFace];
        mutated = true;
      }
    }
  }

  return {
    changed: mutated,
    buffer: mutated ? buildArtemisAsbBuffer(parsed.items, parsed.trailingBytes) : buf,
    scaledCount,
  };
}

/**
 * Scans an Artemis `.asb` binary script for CG / Scene Replay / Movie / BGM unlock flags
 * (both native commands like `evset`/`cgset`/`sceneset` and embedded `[lua script="..."]`).
 */
export function scanArtemisAsbCgFlags(scriptName: string, buf: Buffer): ArtemisCgFlagSpec[] {
  const parsed = parseArtemisAsb(buf);
  if (!parsed) return [];
  const syntheticLines: string[] = [];

  for (const item of parsed.items) {
    if (item.kind !== 'command') continue;
    const lower = item.name.toLowerCase();
    if (lower === 'lua') {
      const code = getAttr(item, 'script') || getAttr(item, '0');
      if (code) syntheticLines.push(code);
      continue;
    }
    if (/^(?:evset|cgset|sceneset|replayset|movieset|bgmset|cg|ev|bg|movie|bgm)$/.test(lower)) {
      const fileVal = getAttr(item, 'file') || getAttr(item, 'id') || getAttr(item, 'name') || getAttr(item, '0');
      if (fileVal && /^[A-Za-z0-9_.-]{2,80}$/.test(fileVal)) {
        if (/set$/.test(lower)) {
          syntheticLines.push(`{"${lower}", file="${fileVal}"}`);
        } else if (/^(?:ev|cg|hscene|scene|replay)/i.test(fileVal)) {
          syntheticLines.push(`file="${fileVal}"`);
        }
      }
    }
  }

  if (syntheticLines.length === 0) return [];
  return scanArtemisCgFlagsFromScripts([{ name: scriptName, content: syntheticLines.join('\n') }]);
}

/**
 * Extracts structured novel chapters/blocks directly from an Artemis `.asb` binary script
 * for the Traditional Chinese Novel PDF exporter.
 */
export function parseArtemisAsbToNovelBlocks(
  buf: Buffer,
  transMap: Map<string, string>,
  glossary?: Record<string, string>,
): {
  blocks: AsbNovelBlockLike[];
  firstLabelHeading?: string;
  translatedLineCount: number;
  totalLineCount: number;
} {
  const parsed = parseArtemisAsb(buf);
  if (!parsed) {
    return { blocks: [], translatedLineCount: 0, totalLineCount: 0 };
  }

  const transObj = Object.fromEntries(transMap.entries());
  const hasAnyTranslations = transMap.size > 0;
  const blocks: AsbNovelBlockLike[] = [];
  let firstLabelHeading: string | undefined;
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

  const items = parsed.items;
  let i = 0;
  while (i < items.length) {
    const item = items[i];
    if (item.kind !== 'command') {
      i++;
      continue;
    }
    const cmdLower = item.name.toLowerCase();

    if (cmdLower === 'name') {
      const info = inspectAsbNameCommand(item);
      if (info) {
        const resolved = resolveAsbSpeaker(info.origDisplay, transObj, glossary);
        if (resolved) {
          currentSpeaker = resolved;
        } else if (!hasAnyTranslations || !HAS_JP_KANA_RE.test(info.origDisplay)) {
          currentSpeaker = info.origDisplay.trim();
        }
      }
      i++;
      continue;
    }

    if (ASB_TITLE_CMDS.has(cmdLower)) {
      const raw = getAttr(item, 'text') || getAttr(item, '0') || '';
      if (isMeaningfulAsbText(raw) && !firstLabelHeading) {
        const tr = resolveAsbText(raw, transObj, glossary);
        firstLabelHeading = (tr || raw).trim();
      }
      i++;
      continue;
    }

    if (ASB_CHOICE_CMDS.has(cmdLower)) {
      const raw = getAttr(item, 'text') || getAttr(item, 'title') || getAttr(item, '0') || '';
      if (isMeaningfulAsbText(raw)) {
        totalLineCount++;
        const tr = resolveAsbText(raw, transObj, glossary);
        if (tr) {
          translatedLineCount++;
          pendingChoices.push(tr.trim());
        } else if (!hasAnyTranslations || !HAS_JP_KANA_RE.test(raw)) {
          pendingChoices.push(raw.trim());
        }
      }
      i++;
      continue;
    }

    if (cmdLower === 'print' || cmdLower === 'ruby') {
      const lineParts: string[] = [''];
      let j = i;
      while (j < items.length) {
        const cur = items[j];
        if (cur.kind !== 'command') break;
        const curLower = cur.name.toLowerCase();
        if (!ASB_INLINE_RUN_CMDS.has(curLower)) break;
        if (curLower === 'print') {
          lineParts[lineParts.length - 1] +=
            getAttr(cur, 'data') ?? getAttr(cur, 'text') ?? getAttr(cur, '0') ?? '';
        } else if (ASB_LINEBREAK_CMDS.has(curLower)) {
          lineParts.push('');
        }
        j++;
      }

      const fullText = lineParts.join('\n').replace(/\n+$/g, '');
      if (isMeaningfulAsbText(fullText)) {
        flushChoices();
        totalLineCount++;
        const tr = resolveAsbText(fullText, transObj, glossary);
        if (tr) {
          translatedLineCount++;
          const clean = tr.replace(/\r?\n/g, '').trim();
          if (clean) {
            if (currentSpeaker || /^[「『（]/.test(clean)) {
              blocks.push({ kind: 'dialogue', speaker: currentSpeaker, text: clean });
              currentSpeaker = undefined;
            } else {
              blocks.push({ kind: 'narration', text: clean });
            }
          }
        } else if (!hasAnyTranslations || !HAS_JP_KANA_RE.test(fullText)) {
          const clean = fullText.replace(/\r?\n/g, '').trim();
          if (clean) {
            if (currentSpeaker || /^[「『（]/.test(clean)) {
              blocks.push({ kind: 'dialogue', speaker: currentSpeaker, text: clean });
              currentSpeaker = undefined;
            } else {
              blocks.push({ kind: 'narration', text: clean });
            }
          }
        } else {
          currentSpeaker = undefined;
        }
      }

      i = j;
      continue;
    }

    i++;
  }

  flushChoices();
  return { blocks, firstLabelHeading, translatedLineCount, totalLineCount };
}
