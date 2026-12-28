/**
 * Safe context-aware RPG Maker MV/MZ plugin JS scanner & patcher.
 *
 * Why naive regex replacement in js/plugins/*.js crashes games:
 * - Translating PluginManager.parameters('X')['key'] breaks parameter lookups (undefined -> crash).
 * - Translating object keys ({ '装備': ... }), bracket lookups (data['スキル']),
 *   switch/comparison keys (case '回想': / symbol === '回想'), or addCommand's 2nd symbol arg
 *   breaks menu routing and data lookups.
 * - Translating ImageManager / AudioManager filenames causes "Failed to load" crashes.
 * - Replacing non-kana ASCII strings (e.g. 'cancel', 'skill', 'item', 'name') corrupts engine symbols.
 *
 * This scanner uses lexical comment/string tracking + strict danger blacklist +
 * display-only UI whitelist so ONLY safe visible Japanese UI labels are extracted/patched.
 */

import { parsePluginsJs } from './pluginsConfig';
import { isLikelyJsCodeString } from './rpgmExtraDocs';

const HAS_KANA_RE = /[\u3040-\u30ff]/;
const HAS_JP_OR_CJK_RE = /[\u3040-\u30ff\u4e00-\u9fff]/;

const UNSAFE_VALUE_RE =
  /(?:https?:\/\/|[\\/]|<[^>]+>|\$\{|function\s*\(|=>|\.(?:png|jpe?g|webp|gif|ogg|m4a|wav|mp3|json|js|css|ttf|otf|woff2?|rpgmvp|rpgmvo|png_|ogg_)$)/i;

const DANGEROUS_STATEMENT_RE =
  /(?:PluginManager\s*\.\s*(?:parameters|registerCommand)|pluginCommand|ImageManager\s*\.|AudioManager\s*\.|DataManager\s*\.|StorageManager\s*\.|FontManager\s*\.|EffectManager\s*\.|\.\s*(?:setHandler|findSymbol|selectSymbol|isHandled|currentSymbol|isCurrentItemEnabled|meta\b|note\b|match|test|replace|split|indexOf|lastIndexOf|includes|startsWith|endsWith|search)\s*\(?|\b(?:playSe|playBgm|playBgs|playMe|loadPicture|loadBitmap|loadSystem|loadFace|loadCharacter|loadAnimation|loadBattleback1|loadBattleback2|loadEnemy|loadParallax|loadTitle1|loadTitle2|loadSvActor|loadSvEnemy|RegExp|require|import|eval)\s*\()/;

// Whitelist 1: 1st argument of known UI text/menu rendering calls (never 2nd arg like addCommand's symbol)
const SAFE_CALL_FIRST_ARG_RE =
  /(?:\b(?:drawText|drawTextEx|fillText|strokeText|addCommand|setText|setHelpText|showText|addText|drawHeader|drawTitle|drawCaption|alert|confirm)|\$gameMessage\s*\.\s*add)\s*\(\s*$/;

// Whitelist 2: Explicit UI display property / variable assignment (intentionally excludes bare "name" used by Audio/Plugin descriptors)
const SAFE_DISPLAY_PROP_RE =
  /\b(?:helpText|help|label|caption|title|header|footer|description|desc|message|msg|text|displayName|menuName|commandName|buttonText|confirmText|cancelText|promptText|completeMessage|completeText|rateText|categoryName|subCategoryName|unknownText|maskText|emptyText|noticeText|profileText|detailText|infoText|format)\s*[:=]\s*(?:String\s*\(\s*)?(?:[A-Za-z0-9_$.]+\s*\[[^\]]+\]\s*\|\|\s*)?$/;

export interface SafeStringToken {
  start: number;
  end: number;
  quote: '"' | "'";
  value: string;
}

function unescapeJsLiteral(raw: string): string {
  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\'/g, "'")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

function escapeJsLiteral(val: string, quote: '"' | "'"): string {
  return val
    .replace(/\\/g, '\\\\')
    .replace(new RegExp(quote, 'g'), `\\${quote}`)
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

/**
 * Finds the start index of the current statement/line before `pos` for local context checks.
 */
function getStatementPrefix(source: string, pos: number): string {
  const lineStart = source.lastIndexOf('\n', pos - 1) + 1;
  const semi = source.lastIndexOf(';', pos - 1);
  const start = Math.max(lineStart, semi + 1);
  return source.slice(start, pos);
}

/**
 * Checks if a quoted string literal at [start, end) is in a safe UI display context.
 */
function isSafeDisplayContext(source: string, start: number, end: number, value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 2 || trimmed.length > 1000) return false;
  // Require Japanese Kana or CJK (pure-Kanji UI labels like "回想", "実績", "設定" are allowed in explicit UI display contexts)
  if (!HAS_JP_OR_CJK_RE.test(value)) return false;
  if (UNSAFE_VALUE_RE.test(trimmed) || isLikelyJsCodeString(trimmed)) return false;

  const before = source.slice(Math.max(0, start - 160), start);
  const after = source.slice(end, Math.min(source.length, end + 60));
  const beforeTrimmed = before.trimEnd();
  const afterTrimmed = after.trimStart();

  // --- Hard Danger Blacklist ---
  // 1. Bracket lookup key: obj['...'], params['...'], meta['...']
  if (beforeTrimmed.endsWith('[') || afterTrimmed.startsWith(']')) return false;

  // 2. Switch case or object literal property key: case '...': or { '...': val }
  if (/\bcase\s+$/.test(before)) return false;
  if (afterTrimmed.startsWith(':') && !beforeTrimmed.endsWith('?')) return false;

  // 3. Equality / inequality comparisons: === '...', !== '...', '...' ===
  if (/(?:===|!==|==|!=)\s*$/.test(beforeTrimmed)) return false;
  if (/^(?:===|!==|==|!=)/.test(afterTrimmed)) return false;

  // 4. Dangerous engine / asset / plugin / regex API call in current statement
  const stmtPrefix = getStatementPrefix(source, start);
  if (DANGEROUS_STATEMENT_RE.test(stmtPrefix)) {
    // Exception: allow fallback display string AFTER `params['key'] || '...'` when assigned to a safe UI display variable
    const isSafeFallback = SAFE_DISPLAY_PROP_RE.test(beforeTrimmed);
    if (!isSafeFallback) return false;
  }

  // --- Safe Display Whitelist ---
  if (SAFE_CALL_FIRST_ARG_RE.test(beforeTrimmed)) {
    return true;
  }
  if (SAFE_DISPLAY_PROP_RE.test(beforeTrimmed)) {
    return true;
  }
  // RPG Maker UI format strings like '収集率 %1 %'.format(rate)
  if (afterTrimmed.startsWith('.format(')) {
    return true;
  }

  return false;
}

/**
 * Lexically scans JS source, skipping line comments, block comments, and template literals,
 * returning only string literal tokens verified to be safe UI display text.
 */
export function findSafePluginDisplayTokens(source: string): SafeStringToken[] {
  const tokens: SafeStringToken[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    // Line comment //
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }

    // Template literal `...` (skip entirely so ${...} expressions are never broken)
    if (ch === '`') {
      i++;
      while (i < len) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '`') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // Single or double quoted string literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i++;
      let raw = '';
      let closed = false;
      while (i < len) {
        const c = source[i];
        if (c === '\\' && i + 1 < len) {
          raw += c + source[i + 1];
          i += 2;
          continue;
        }
        if (c === '\n' || c === '\r') {
          break;
        }
        if (c === quote) {
          i++;
          closed = true;
          break;
        }
        raw += c;
        i++;
      }
      if (closed) {
        const end = i;
        const decoded = unescapeJsLiteral(raw);
        if (isSafeDisplayContext(source, start, end, decoded)) {
          tokens.push({ start, end, quote, value: decoded });
        }
      }
      continue;
    }

    i++;
  }

  return tokens;
}

export function extractSafePluginJsStrings(source: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of findSafePluginDisplayTokens(source)) {
    if (!seen.has(tok.value)) {
      seen.add(tok.value);
      out.push(tok.value);
    }
  }
  return out;
}

const SAFE_PARAM_TOKENS = new Set([
  'text',
  'texts',
  'textlist',
  'title',
  'label',
  'caption',
  'header',
  'footer',
  'desc',
  'description',
  'help',
  'message',
  'messages',
  'msg',
  'word',
  'words',
  'term',
  'terms',
  'button',
  'confirm',
  'cancel',
  'prompt',
  'menu',
  'command',
  'commands',
  'display',
  'format',
  'name',
  'item',
  'items',
  'line',
  'lines',
  'body',
  'content',
  'serif',
  'dialogue',
  'dialog',
  'story',
  'speaker',
  'hint',
  'flavor',
  'choice',
  'choices',
  'summary',
  'value',
  'str',
  'string',
  'ja',
  'jp',
  'category',
  'categories',
  'subcategory',
  'glossary',
  'encyclopedia',
  'book',
  'profile',
  'detail',
  'details',
  'info',
  'notice',
  'subtitle',
  'prefix',
  'suffix',
  'unit',
  'rate',
  'complete',
  'completion',
  'progress',
  'unknown',
  'uncollected',
  'mask',
  'masked',
  'empty',
  'placeholder',
  'status',
  'quest',
  'mission',
  'achieve',
  'achievement',
  'gallery',
  'chapter',
  'section',
  'tab',
  'tabs',
  'page',
  'rank',
  'grade',
  'use',
  'nouse',
  'back',
  'close',
  'next',
  'prev',
  'yes',
  'no',
]);

const UNSAFE_PARAM_TOKENS = new Set([
  'file',
  'filename',
  'path',
  'dir',
  'folder',
  'url',
  'img',
  'image',
  'pic',
  'picture',
  'bg',
  'background',
  'icon',
  'face',
  'char',
  'character',
  'audio',
  'bgm',
  'bgs',
  'me',
  'se',
  'sound',
  'voice',
  'font',
  'symbol',
  'key',
  'id',
  'tag',
  'meta',
  'note',
  'eval',
  'code',
  'script',
  'formula',
  'regex',
  'regexp',
  'switch',
  'var',
  'variable',
  'map',
  'event',
  'common',
  'color',
  'align',
  'width',
  'height',
  'size',
  'x',
  'y',
  'opacity',
  'volume',
  'pitch',
  'pan',
]);

const SAFE_JP_PARAM_KEY_RE =
  /(?:表示|名前|説明|テキスト|メッセージ|タイトル|コマンド|メニュー|項目|見出し|ヘルプ|カテゴリ|分類|収集|達成|図鑑|用語|辞典|プロフィール|詳細|通知|確認|単位|未取得|伏字|マスク|ラベル|文言|書式|フォーマット)/;
const UNSAFE_JP_PARAM_KEY_RE =
  /(?:檔案|ファイル|画像|音声|効果音|スイッチ|変数|シンボル|タグ|スクリプト|計算式|座標|幅|高さ)/;

function isSafePluginParamKey(key: string): boolean {
  if (!key) return false;
  if (UNSAFE_JP_PARAM_KEY_RE.test(key)) return false;
  const tokens = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  for (const tok of tokens) {
    if (UNSAFE_PARAM_TOKENS.has(tok)) return false;
  }
  if (SAFE_JP_PARAM_KEY_RE.test(key)) return true;
  return tokens.some((tok) => SAFE_PARAM_TOKENS.has(tok));
}

const LONG_TEXT_PARAM_KEY_RE =
  /(?:text|message|msg|help|desc|description|body|content|story|dialogue|dialog|serif|line|lines|flavor|summary|hint|prompt|format|本文|説明|台詞|セリフ|メッセージ|テキスト|ヘルプ|内容)/i;

function isSafePluginParamValue(val: string, key: string): boolean {
  const trimmed = val.trim();
  const isLongField = LONG_TEXT_PARAM_KEY_RE.test(key);
  const maxLen = isLongField ? 4000 : 240;
  if (trimmed.length < 2 || trimmed.length > maxLen) return false;
  if (!isLongField && (trimmed.includes('\n') || trimmed.includes('\r'))) return false;
  // Allow Kana OR pure-Kanji >= 2 chars (e.g. "回想", "実績", "設定") for safe display keys
  if (!HAS_JP_OR_CJK_RE.test(trimmed)) return false;
  if (isLikelyJsCodeString(trimmed)) return false;
  // Allow RPG Maker control codes (\C[2], \N[1], \V[3], \I[5], \tx[id], etc.) while rejecting real file paths/URLs
  const withoutRpgmCodes = trimmed.replace(/\\[A-Za-z]+(?:\[[^\]]*\])?/g, '').trim();
  if (!withoutRpgmCodes || !HAS_JP_OR_CJK_RE.test(withoutRpgmCodes)) return false;
  if (
    /(?:https?:\/\/|\$\{|function\s*\(|=>|\.(?:png|jpe?g|webp|gif|ogg|m4a|wav|mp3|json|js|css|ttf|otf|woff2?|rpgmvp|rpgmvo|png_|ogg_)$)/i.test(
      withoutRpgmCodes,
    )
  ) {
    return false;
  }
  if (
    !isLongField &&
    (/\\/.test(withoutRpgmCodes) ||
      /(?:^|[\s"'])[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/.test(withoutRpgmCodes))
  ) {
    return false;
  }
  return true;
}

function isAudioOrAssetDescriptor(obj: Record<string, unknown>): boolean {
  const keys = Object.keys(obj);
  if (keys.includes('volume') && (keys.includes('pitch') || keys.includes('pan'))) return true;
  if (keys.includes('file') && keys.includes('name') && keys.length <= 4) return true;
  return false;
}

function walkPluginParams(
  node: unknown,
  parentKey: string,
  seen: Set<string>,
  out: string[],
  depth = 0,
): void {
  if (depth > 8 || node === null || node === undefined) return;
  if (typeof node === 'string') {
    const trimmed = node.trim();
    if (!trimmed) return;
    // Many MV/MZ plugin parameters store nested JSON arrays/objects as strings
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        const parsed = JSON.parse(trimmed);
        walkPluginParams(parsed, parentKey, seen, out, depth + 1);
        return;
      } catch {
        // Treat as normal string below
      }
    }
    const allowKey = isSafePluginParamKey(parentKey);
    const allowFallbackKana =
      !allowKey &&
      parentKey !== '' &&
      !UNSAFE_JP_PARAM_KEY_RE.test(parentKey) &&
      !parentKey
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .some((tok) => UNSAFE_PARAM_TOKENS.has(tok)) &&
      HAS_KANA_RE.test(trimmed);
    if ((allowKey || allowFallbackKana) && isSafePluginParamValue(trimmed, parentKey) && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      walkPluginParams(item, parentKey, seen, out, depth + 1);
    }
    return;
  }
  if (typeof node === 'object') {
    const rec = node as Record<string, unknown>;
    if (isAudioOrAssetDescriptor(rec)) return;
    for (const [k, v] of Object.entries(rec)) {
      walkPluginParams(v, k, seen, out, depth + 1);
    }
  }
}

/**
 * Safely extracts Japanese UI display labels configured inside js/plugins.js parameters (read-only).
 * Never touches plugin names, descriptions, filenames, symbols, switches, or script formulas.
 */
export function extractSafePluginsConfigStrings(pluginsJsSource: string): string[] {
  const arr = parsePluginsJs(pluginsJsSource);
  if (!arr || arr.length === 0) return [];

  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const name = String(rec.name || '');
    if (name === 'R18Translator_QoL' || name === 'FapTool_MenuTranslate') continue;
    if (rec.status === false) continue;
    if (rec.parameters && typeof rec.parameters === 'object') {
      walkPluginParams(rec.parameters, '', seen, out, 0);
    }
  }
  return out;
}

export function patchSafePluginJs(
  source: string,
  translations: Record<string, string>,
): { code: string; replaced: number } {
  const tokens = findSafePluginDisplayTokens(source);
  if (tokens.length === 0) return { code: source, replaced: 0 };

  let out = '';
  let lastIdx = 0;
  let replaced = 0;

  for (const tok of tokens) {
    const tr = translations[tok.value];
    if (tr !== undefined && tr !== tok.value) {
      out += source.slice(lastIdx, tok.start);
      out += `${tok.quote}${escapeJsLiteral(tr, tok.quote)}${tok.quote}`;
      lastIdx = tok.end;
      replaced++;
    }
  }

  if (replaced === 0) return { code: source, replaced: 0 };
  out += source.slice(lastIdx);
  return { code: out, replaced };
}
