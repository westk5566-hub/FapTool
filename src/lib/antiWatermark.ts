/**
 * Non-destructive RPG Maker MV/MZ Anti-Unofficial-Translation Watermark Neutralizer.
 *
 * Some Japanese RPG Maker MV/MZ games (e.g. SceneCustomMenuEx.js / custom title/UI plugins)
 * inject forced watermarks such as `【非公式翻訳 / Unofficial Translation】` via plain strings,
 * Unicode escapes, `String.fromCharCode(...)`, numeric charcode arrays, or `atob(...)` onto
 * `drawText`, `drawTextEx`, `convertEscapeCharacters`, `addCommand`, `Canvas2D.fillText`, or
 * `PIXI.Text` whenever an unofficial translation or extra plugin is detected.
 *
 * This module neutralizes such mechanisms safely without mutating original plugin files on disk:
 * 1. `sanitizeAntiTranslationPluginSource`: In-memory JS source sanitizer for Play Server
 *    (`/game/:gid/js/plugins/*.js`) that clears only explicit watermark literals/charcode builders
 *    while preserving 100% valid JS syntax and game logic.
 * 2. `renderAntiWatermarkRuntimeSnippet`: Self-contained ES5 runtime hook snippet embedded in
 *    `__r18_save_sync.js`, `FapTool_MenuTranslate.js`, and `R18Translator_QoL.js` so both Play Server
 *    and standalone `Game.exe` strip watermarks at every text & canvas rendering layer (both
 *    innermost engine methods and outermost post-plugin wrappers) before menu translation runs.
 */

const WATERMARK_CORE_PHRASE =
  '(?:非公式翻訳(?:版|パッチ)?|非公式パッチ|非公式ローカライズ|非官方翻譯(?:版|補丁)?|非官方翻译(?:版|补丁)?|Unofficial\\s+(?:Translation|Localization|Patch)|Non-?official\\s+Translation)';

const WATERMARK_DETECT_RE = new RegExp(WATERMARK_CORE_PHRASE, 'i');

// Full bracketed tag containing a watermark phrase (e.g. `【非公式翻訳 / Unofficial Translation】`,
// `[Unofficial Translation]`, or truncated `【非公式翻訳 / `), optionally wrapped in RPG Maker
// escape codes (e.g. `\C[18]...\C[0]`, `\FS[16]...`) and trailing whitespace/newline.
const WATERMARK_BRACKETED_RE = new RegExp(
  '(?:\\\\[A-Za-z]+(?:\\[[^\\]]*\\])?)*' +
    '[【\\[《「（(][^\\r\\n】\\]》」）)]{0,40}' +
    WATERMARK_CORE_PHRASE +
    '(?:[^\\r\\n】\\]》」）)]{0,80}[】\\]》」）)]|[^\\r\\n]{0,40}$)' +
    '(?:\\\\[A-Za-z]+(?:\\[[^\\]]*\\])?)*' +
    '(?:[ \\t]*\\r?\\n|[ \\t]+)?',
  'gi',
);

// Unbracketed standalone watermark line or prefix/suffix (e.g. `非公式翻訳 / Unofficial Translation\n`)
const WATERMARK_BARE_LINE_RE = new RegExp(
  '(?:^|\\r?\\n)(?:\\\\[A-Za-z]+(?:\\[[^\\]]*\\])?)*[ \\t]*' +
    WATERMARK_CORE_PHRASE +
    '(?:[ \\t]*[/／|・:：-][ \\t]*' +
    WATERMARK_CORE_PHRASE +
    ')?[ \\t]*(?:\\\\[A-Za-z]+(?:\\[[^\\]]*\\])?)*(?=\\r?\\n|$)',
  'gi',
);

// Inline unbracketed paired watermark (e.g. `非公式翻訳 / Unofficial Translation `)
const WATERMARK_BARE_INLINE_RE = new RegExp(
  '(?:\\\\[A-Za-z]+(?:\\[[^\\]]*\\])?)*' +
    WATERMARK_CORE_PHRASE +
    '(?:[ \\t]*[/／|・][ \\t]*' +
    WATERMARK_CORE_PHRASE +
    ')?' +
    '(?:\\\\[A-Za-z]+(?:\\[[^\\]]*\\])?)*[ \\t]*',
  'gi',
);

const QUICK_SOURCE_SIGNAL_RE =
  /非公式翻訳|非公式パッチ|非公式ローカライズ|非官方翻譯|非官方翻译|Unofficial\s+(?:Translation|Localization|Patch)|Non-?official\s+Translation|\\u975e\\u516c\\u5f0f|fromCharCode|fromCodePoint|\batob\s*\(|\[\s*(?:12304|0x3010|38750|0x975e)\s*,/i;

/**
 * Strips any anti-unofficial-translation watermark from a rendered string while preserving
 * all real game text and leaving normal strings 100% untouched.
 */
export function stripAntiTranslationWatermark(text: string): string {
  if (typeof text !== 'string' || !text) return text;
  if (!WATERMARK_DETECT_RE.test(text)) return text;

  let out = text.replace(WATERMARK_BRACKETED_RE, '');
  if (WATERMARK_DETECT_RE.test(out)) {
    out = out.replace(WATERMARK_BARE_LINE_RE, '');
  }
  if (WATERMARK_DETECT_RE.test(out)) {
    out = out.replace(WATERMARK_BARE_INLINE_RE, '');
  }
  // Clean leading/trailing blank lines or spaces left behind ONLY when stripping occurred
  out = out.replace(/^(?:[ \t]*\r?\n)+/, '').replace(/(?:\r?\n[ \t]*)+$/, '');
  if (/^(?:\\[A-Za-z]+(?:\[[^\]]*\])?|\s)+$/.test(out)) {
    return '';
  }
  return out.trim() ? out.replace(/[ \t]+$/, '') : '';
}

function decodeJsStringEscapes(raw: string): string {
  return raw
    .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : _m;
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t');
}

function parseConstantCodePoints(argList: string): string | null {
  const parts = argList.split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length < 4 || parts.length > 256) return null;
  const chars: string[] = [];
  for (const p of parts) {
    if (!/^(?:0x[0-9a-fA-F]{1,6}|\d{1,7})$/.test(p)) return null;
    const cp = p.startsWith('0x') || p.startsWith('0X') ? Number.parseInt(p.slice(2), 16) : Number.parseInt(p, 10);
    if (!Number.isFinite(cp) || cp < 0x09 || cp > 0x10ffff) return null;
    chars.push(String.fromCodePoint(cp));
  }
  return chars.join('');
}

function decodeBase64WatermarkCandidate(b64: string): string {
  try {
    const buf = Buffer.from(b64, 'base64');
    if (buf.length < 4 || buf.length > 512) return '';
    const utf8 = buf.toString('utf8');
    if (WATERMARK_DETECT_RE.test(utf8)) return utf8;
    const utf16 = buf.toString('utf16le');
    if (WATERMARK_DETECT_RE.test(utf16)) return utf16;
  } catch {
    // ignore invalid base64
  }
  return '';
}

function escapeJsStringForQuote(text: string, quote: string): string {
  let s = text.replace(/\\/g, '\\\\').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
  if (quote === '"') s = s.replace(/"/g, '\\"');
  else if (quote === "'") s = s.replace(/'/g, "\\'");
  else if (quote === '`') s = s.replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
  return s;
}

/**
 * Non-destructively neutralizes explicit anti-unofficial-translation watermark payloads
 * inside a served RPG Maker JS plugin source string (in memory only — disk files remain untouched).
 */
export function sanitizeAntiTranslationPluginSource(source: string): {
  code: string;
  neutralized: number;
} {
  if (!source || typeof source !== 'string') return { code: source, neutralized: 0 };
  if (!QUICK_SOURCE_SIGNAL_RE.test(source)) return { code: source, neutralized: 0 };

  let out = source;
  let neutralized = 0;

  // 1. Neutralize `String.fromCharCode(...)` / `String.fromCodePoint(...)` calls that build a watermark
  out = out.replace(
    /\bString\.(?:fromCharCode|fromCodePoint)\s*\(([^()]{8,2000})\)/g,
    (full, args: string) => {
      const decoded = parseConstantCodePoints(args);
      if (decoded && WATERMARK_DETECT_RE.test(decoded)) {
        neutralized++;
        const cleaned = stripAntiTranslationWatermark(decoded);
        return cleaned ? JSON.stringify(cleaned) : '""';
      }
      return full;
    },
  );

  // 2. Neutralize numeric charcode arrays (e.g. `[12304, 38750, 20844, 24335, 32763, 35379, ...]`)
  out = out.replace(/\[(\s*(?:0x[0-9a-fA-F]{1,6}|\d{1,7})(?:\s*,\s*(?:0x[0-9a-fA-F]{1,6}|\d{1,7})){3,255}\s*)\]/g, (full, body: string) => {
    const decoded = parseConstantCodePoints(body);
    if (decoded && WATERMARK_DETECT_RE.test(decoded)) {
      neutralized++;
      return '[]';
    }
    return full;
  });

  // 3. Neutralize `atob("...")` calls decoding to an anti-translation watermark
  out = out.replace(/\batob\s*\(\s*(["'])([A-Za-z0-9+/=]{8,512})\1\s*\)/g, (full, _q: string, b64: string) => {
    const decoded = decodeBase64WatermarkCandidate(b64);
    if (decoded && WATERMARK_DETECT_RE.test(decoded)) {
      neutralized++;
      return '""';
    }
    return full;
  });

  // 4. Neutralize direct or `\uXXXX`-escaped string literals containing an anti-translation watermark
  //    (Skip template literals containing `${...}` interpolation so we never break expressions.)
  out = out.replace(/"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)'|`((?:\\.|[^`\\])*)`/g, (full, dq, sq, tq) => {
    const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : '`';
    const rawBody: string = dq ?? sq ?? tq ?? '';
    if (!rawBody) return full;
    if (quote === '`' && rawBody.includes('${')) return full;
    const decoded = rawBody.includes('\\') ? decodeJsStringEscapes(rawBody) : rawBody;
    if (!WATERMARK_DETECT_RE.test(decoded)) return full;
    const cleaned = stripAntiTranslationWatermark(decoded);
    if (cleaned === decoded) return full;
    neutralized++;
    return `${quote}${escapeJsStringForQuote(cleaned, quote)}${quote}`;
  });

  return { code: out, neutralized };
}

/**
 * Generates a self-contained ES5 runtime anti-unofficial-translation neutralizer snippet.
 * Safe to call multiple times: hooks `String.fromCharCode`/`fromCodePoint`, Canvas 2D
 * (`fillText`/`strokeText`/`measureText`), `Bitmap`, `Window_Base`, `PluginManagerEx`,
 * `Window_Command`, `Window_Help`, `Game_Message`, `PIXI.Text`, and `document.title`.
 *
 * Exposes:
 * - `window.__ftStripAntiTranslationWatermark(text)`
 * - `window.__ftInstallAntiWatermarkHooks()`
 */
export function renderAntiWatermarkRuntimeSnippet(): string {
  return `
  // ---- FapTool Anti-Unofficial-Translation Watermark Neutralizer ----
  (function () {
    var WM_CORE = "${WATERMARK_CORE_PHRASE.replace(/\\/g, '\\\\')}";
    var WM_DETECT_RE = new RegExp(WM_CORE, "i");
    var WM_BRACKET_RE = new RegExp(
      "(?:\\\\\\\\[A-Za-z]+(?:\\\\[[^\\\\]]*\\\\])?)*" +
      "[【\\\\[《「（(][^\\\\r\\\\n】\\\\]》」）)]{0,40}" +
      WM_CORE +
      "(?:[^\\\\r\\\\n】\\\\]》」）)]{0,80}[】\\\\]》」）)]|[^\\\\r\\\\n]{0,40}$)" +
      "(?:\\\\\\\\[A-Za-z]+(?:\\\\[[^\\\\]]*\\\\])?)*" +
      "(?:[ \\\\t]*\\\\r?\\\\n|[ \\\\t]+)?",
      "gi"
    );
    var WM_BARE_LINE_RE = new RegExp(
      "(?:^|\\\\r?\\\\n)(?:\\\\\\\\[A-Za-z]+(?:\\\\[[^\\\\]]*\\\\])?)*[ \\\\t]*" +
      WM_CORE +
      "(?:[ \\\\t]*[/／|・:：-][ \\\\t]*" + WM_CORE + ")?[ \\\\t]*" +
      "(?:\\\\\\\\[A-Za-z]+(?:\\\\[[^\\\\]]*\\\\])?)*(?=\\\\r?\\\\n|$)",
      "gi"
    );
    var WM_BARE_INLINE_RE = new RegExp(
      "(?:\\\\\\\\[A-Za-z]+(?:\\\\[[^\\\\]]*\\\\])?)*" +
      WM_CORE +
      "(?:[ \\\\t]*[/／|・][ \\\\t]*" + WM_CORE + ")?" +
      "(?:\\\\\\\\[A-Za-z]+(?:\\\\[[^\\\\]]*\\\\])?)*[ \\\\t]*",
      "gi"
    );

    function hasWmHint(s) {
      if (typeof s !== "string" || s.length < 4) return false;
      return (
        s.indexOf("非公式") !== -1 ||
        s.indexOf("非官方") !== -1 ||
        s.indexOf("Unofficial") !== -1 ||
        s.indexOf("unofficial") !== -1 ||
        s.indexOf("UNOFFICIAL") !== -1 ||
        s.indexOf("official") !== -1 ||
        s.indexOf("Official") !== -1
      );
    }

    function stripWatermark(text) {
      if (typeof text !== "string" || !text) return text;
      if (!hasWmHint(text)) return text;
      if (!WM_DETECT_RE.test(text)) return text;
      var out = text.replace(WM_BRACKET_RE, "");
      if (WM_DETECT_RE.test(out)) {
        out = out.replace(WM_BARE_LINE_RE, "");
      }
      if (WM_DETECT_RE.test(out)) {
        out = out.replace(WM_BARE_INLINE_RE, "");
      }
      out = out.replace(/^(?:[ \\t]*\\r?\\n)+/, "").replace(/(?:\\r?\\n[ \\t]*)+$/, "");
      if (/^(?:\\\\[A-Za-z]+(?:\\[[^\\]]*\\])?|\\s)+$/.test(out)) return "";
      return out.replace(/^\\s+|\\s+$/g, "") ? out.replace(/[ \\t]+$/, "") : "";
    }

    function resolveLexical(name) {
      try {
        if (window[name]) return window[name];
      } catch (_) {}
      try {
        if (name === "Bitmap" && typeof Bitmap !== "undefined") return Bitmap;
        if (name === "Window_Base" && typeof Window_Base !== "undefined") return Window_Base;
        if (name === "Window_Command" && typeof Window_Command !== "undefined") return Window_Command;
        if (name === "Window_Help" && typeof Window_Help !== "undefined") return Window_Help;
        if (name === "Game_Message" && typeof Game_Message !== "undefined") return Game_Message;
        if (name === "PluginManagerEx" && typeof PluginManagerEx !== "undefined") return PluginManagerEx;
        if (name === "PIXI" && typeof PIXI !== "undefined") return PIXI;
      } catch (_) {}
      return undefined;
    }

    // 1. Intercept String.fromCharCode / String.fromCodePoint watermark builders once
    try {
      if (typeof String.fromCharCode === "function" && !String.fromCharCode.__ftWmGuarded) {
        var _origFromCharCode = String.fromCharCode;
        var _wrappedFromCharCode = function () {
          var res = _origFromCharCode.apply(String, arguments);
          return hasWmHint(res) ? stripWatermark(res) : res;
        };
        _wrappedFromCharCode.__ftWmGuarded = true;
        String.fromCharCode = _wrappedFromCharCode;
      }
      if (typeof String.fromCodePoint === "function" && !String.fromCodePoint.__ftWmGuarded) {
        var _origFromCodePoint = String.fromCodePoint;
        var _wrappedFromCodePoint = function () {
          var res = _origFromCodePoint.apply(String, arguments);
          return hasWmHint(res) ? stripWatermark(res) : res;
        };
        _wrappedFromCodePoint.__ftWmGuarded = true;
        String.fromCodePoint = _wrappedFromCodePoint;
      }
    } catch (_) {}

    // 2. Intercept lowest-level Canvas 2D text sinks once
    try {
      if (typeof CanvasRenderingContext2D !== "undefined" && CanvasRenderingContext2D.prototype) {
        var c2p = CanvasRenderingContext2D.prototype;
        if (typeof c2p.fillText === "function" && !c2p.fillText.__ftWmGuarded) {
          var _origFillText = c2p.fillText;
          var _wrappedFillText = function (text) {
            if (typeof text === "string" && hasWmHint(text)) {
              var cleaned = stripWatermark(text);
              if (cleaned !== text) {
                if (!cleaned) return;
                var args = Array.prototype.slice.call(arguments);
                args[0] = cleaned;
                return _origFillText.apply(this, args);
              }
            }
            return _origFillText.apply(this, arguments);
          };
          _wrappedFillText.__ftWmGuarded = true;
          c2p.fillText = _wrappedFillText;
        }
        if (typeof c2p.strokeText === "function" && !c2p.strokeText.__ftWmGuarded) {
          var _origStrokeText = c2p.strokeText;
          var _wrappedStrokeText = function (text) {
            if (typeof text === "string" && hasWmHint(text)) {
              var cleaned = stripWatermark(text);
              if (cleaned !== text) {
                if (!cleaned) return;
                var args = Array.prototype.slice.call(arguments);
                args[0] = cleaned;
                return _origStrokeText.apply(this, args);
              }
            }
            return _origStrokeText.apply(this, arguments);
          };
          _wrappedStrokeText.__ftWmGuarded = true;
          c2p.strokeText = _wrappedStrokeText;
        }
        if (typeof c2p.measureText === "function" && !c2p.measureText.__ftWmGuarded) {
          var _origMeasureText = c2p.measureText;
          var _wrappedMeasureText = function (text) {
            if (typeof text === "string" && hasWmHint(text)) {
              var cleaned = stripWatermark(text);
              if (cleaned !== text) {
                var args = Array.prototype.slice.call(arguments);
                args[0] = cleaned;
                return _origMeasureText.apply(this, args);
              }
            }
            return _origMeasureText.apply(this, arguments);
          };
          _wrappedMeasureText.__ftWmGuarded = true;
          c2p.measureText = _wrappedMeasureText;
        }
      }
    } catch (_) {}

    function wrapFirstArgText(host, prop, skipIfStrippedEmpty, stripReturn, emptyReturnVal) {
      if (!host) return;
      var orig = host[prop];
      if (typeof orig !== "function" || orig.__ftWmGuarded) return;
      var wrapped = function (text) {
        var args = arguments;
        if (typeof text === "string" && hasWmHint(text)) {
          var cleaned = stripWatermark(text);
          if (cleaned !== text) {
            if (skipIfStrippedEmpty && !cleaned) return emptyReturnVal;
            args = Array.prototype.slice.call(arguments);
            args[0] = cleaned;
          }
        }
        var res = orig.apply(this, args);
        if (stripReturn && typeof res === "string" && hasWmHint(res)) {
          return stripWatermark(res);
        }
        return res;
      };
      wrapped.__ftWmGuarded = true;
      host[prop] = wrapped;
    }

    function installHooks() {
      try {
        var BM = resolveLexical("Bitmap");
        if (BM && BM.prototype) {
          wrapFirstArgText(BM.prototype, "drawText", true, false, undefined);
          wrapFirstArgText(BM.prototype, "measureTextWidth", false, false, 0);
        }
        var WB = resolveLexical("Window_Base");
        if (WB && WB.prototype) {
          wrapFirstArgText(WB.prototype, "drawText", true, false, undefined);
          wrapFirstArgText(WB.prototype, "drawTextEx", true, false, 0);
          wrapFirstArgText(WB.prototype, "textSizeEx", false, false, undefined);
          wrapFirstArgText(WB.prototype, "createTextState", false, false, undefined);
          wrapFirstArgText(WB.prototype, "convertEscapeCharacters", false, true, "");
        }
        var WC = resolveLexical("Window_Command");
        if (WC && WC.prototype) {
          wrapFirstArgText(WC.prototype, "addCommand", false, false);
        }
        var WH = resolveLexical("Window_Help");
        if (WH && WH.prototype) {
          wrapFirstArgText(WH.prototype, "setText", false, false);
        }
        var GM = resolveLexical("Game_Message");
        if (GM && GM.prototype) {
          wrapFirstArgText(GM.prototype, "add", true, false);
        }
        var PMX = resolveLexical("PluginManagerEx");
        if (PMX) {
          wrapFirstArgText(PMX, "convertEscapeCharactersEx", false, true);
          wrapFirstArgText(PMX, "convertEscapeCharacters", false, true);
        }
        var PX = resolveLexical("PIXI");
        if (PX && PX.Text && PX.Text.prototype && typeof PX.Text.prototype.updateText === "function" && !PX.Text.prototype.updateText.__ftWmGuarded) {
          var _origPixiUpdateText = PX.Text.prototype.updateText;
          var _wrappedPixiUpdateText = function () {
            try {
              if (typeof this._text === "string" && hasWmHint(this._text)) {
                var cleaned = stripWatermark(this._text);
                if (cleaned !== this._text) this._text = cleaned;
              }
            } catch (_) {}
            return _origPixiUpdateText.apply(this, arguments);
          };
          _wrappedPixiUpdateText.__ftWmGuarded = true;
          PX.Text.prototype.updateText = _wrappedPixiUpdateText;
        }
        if (typeof document !== "undefined" && typeof document.title === "string" && hasWmHint(document.title)) {
          var cleanTitle = stripWatermark(document.title);
          if (cleanTitle && cleanTitle !== document.title) document.title = cleanTitle;
        }
      } catch (_) {}
    }

    window.__ftStripAntiTranslationWatermark = stripWatermark;
    window.__ftInstallAntiWatermarkHooks = installHooks;
    installHooks();
  })();
`;
}
