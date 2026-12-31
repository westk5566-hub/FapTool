/**
 * RPG Maker MV/MZ control code protection, restoration, and smart word-wrapping.
 */

const CONTROL_CODE_PATTERNS = [
  String.raw`\\[VvNnPpCcIi]\[\d+\]`, // \V[1], \N[1], \P[1], \C[2], \I[10]
  String.raw`\\[Cc]\[#[0-9A-Fa-f]{3,8}\]`, // \C[#ff88cc] (MessageCore / VisuStella hex color)
  String.raw`\\[Pp][XxYy]\[-?\d+\]`, // \PX[-10], \PY[10]
  String.raw`\\[Ff][Ss]\[\d+\]`, // \FS[24]
  String.raw`\\(?:AF|af)\[\d+\]`, // \AF[1]
  // Protect ASCII & Unicode/Japanese plugin lookup/eval codes (\tx[スキル], \term[攻撃], \csv[...], \js[$dataItems[1].name], \SE[voice_01])
  // while deliberately excluding furigana tags (\r[漢字,かな], \rb[...], \ruby[...]) so furigana prose remains translatable.
  String.raw`\\(?!(?:r|rb|ruby)\[)[A-Za-z_]{1,16}\[(?:[^\[\]\r\n]|\[[^\[\]\r\n]*\]){1,160}\]`,
  String.raw`\\(?:fb|fi|fr|FB|FI|FR)(?![A-Za-z])`, // MessageCore bold/italic/reset toggles
  String.raw`\\(?:ac|al|ar|AC|AL|AR)(?![A-Za-z])`, // MessageAlignCenter.js center/left/right alignment toggles
  String.raw`\\[!.$|><^{}\\]`, // \!, \., \$, \|, \>, \<, \^, \{, \}, \\
  String.raw`\\[Gg]`, // \G
  String.raw`\\[nrt](?![A-Za-z\[])`, // \n, \r, \t (never split \r[...] furigana or \tx[...] tags)
  String.raw`<br\s*/?>`, // <br>
  String.raw`%\d+`, // %1, %2
  String.raw`%[sd]`, // %s, %d
];

export type ControlCodeMode = 'rpgm' | 'adv' | 'wolf';

const WOLF_CONTROL_CODE_PATTERNS = [
  String.raw`\\(?:cself|cs|self|udb|cdb|sdb|sys|font|space|at|ax|ay)\[[A-Za-z0-9_:.,+-]+\]`, // WOLF RPG DB & self variable/font tags
  String.raw`\\r\[[^\]]+\]`, // WOLF RPG furigana \r[漢字,ふりがな]
  String.raw`\\(?:E|-)(?![A-Za-z])`, // WOLF RPG instant end (\E) and soft line break (\-)
  String.raw`@[0-9]+`, // WOLF RPG speed / wait shorthand @1
];

const ADV_CONTROL_CODE_PATTERNS = [
  String.raw`\[ruby\s+[^\]]+\]`, // KiriKiri / Tyrano furigana start [ruby text="..."]
  String.raw`\[(?:endruby|resetfont|resetstyle|wait\b[^\]]*|wt|cm|er|ct|np|lr|pcm|plc|rt|r|l|p)\]`, // KiriKiri / Tyrano pauses & inline markers
  String.raw`\[(?:emb|font|style|ch)\s+[^\]]+\]`, // KiriKiri / Tyrano expressions & font changes
  String.raw`\[[A-Za-z_][A-Za-z0-9_.]*\]`, // Ren'Py [player_name] interpolation variables
  String.raw`\{(?:\/?(?:b|i|u|s|w|p|nw|fast|plain|cps=[^}]*)|(?:color|size|alpha|font|outlinecolor)=[^}]*|\/(?:color|size|alpha|font|outlinecolor))\}`, // Ren'Py inline text tags
];

const ADV_COMBINED_REGEX_G = new RegExp(
  [...CONTROL_CODE_PATTERNS, ...ADV_CONTROL_CODE_PATTERNS].map((p) => `(${p})`).join('|'),
  'g',
);

const WOLF_COMBINED_REGEX_G = new RegExp(
  [...WOLF_CONTROL_CODE_PATTERNS, ...CONTROL_CODE_PATTERNS].map((p) => `(${p})`).join('|'),
  'g',
);

const COMBINED_SOURCE = CONTROL_CODE_PATTERNS.map((p) => `(${p})`).join('|');
const COMBINED_REGEX_G = new RegExp(COMBINED_SOURCE, 'g');
const COMBINED_FULL_REGEX = new RegExp(`^(?:${COMBINED_SOURCE})$`);

const BRACKET_CMD_RE_G =
  /\\(?!(?:r|rb|ruby)\[)([A-Za-z_]{1,16})\[((?:[^\[\]\r\n]|\[[^\[\]\r\n]*\]){1,160})\]/g;

const BREAK_AFTER_CHARS = new Set(Array.from('，。！？、；：…」』）~～♥♡ '));

export function protectControlCodes(
  text: string,
  mode: ControlCodeMode = 'rpgm',
): { masked: string; tags: string[] } {
  const tags: string[] = [];
  const regex =
    mode === 'wolf'
      ? WOLF_COMBINED_REGEX_G
      : mode === 'adv'
        ? ADV_COMBINED_REGEX_G
        : COMBINED_REGEX_G;
  regex.lastIndex = 0;
  const masked = text.replace(regex, (match) => {
    const idx = tags.length;
    tags.push(match);
    return `__TAG_${idx}__`;
  });
  return { masked, tags };
}

export function restoreControlCodes(translatedText: string, tags: string[]): string {
  let result = translatedText;
  for (let idx = 0; idx < tags.length; idx++) {
    const originalTag = tags[idx];
    const pattern = new RegExp(`__\\s*TAG\\s*_\\s*${idx}\\s*__`, 'gi');
    result = result.replace(pattern, () => originalTag);
  }
  return result;
}

/**
 * Self-heals existing cached RPG Maker translations whose custom plugin lookup control codes
 * (e.g. `\tx[スキル説明]` -> `\tx[技能說明]` or `＼tx【技能說明】`) had their identifier arguments
 * translated before Unicode bracket code masking was added.
 */
export function repairTranslatedControlCodes(sourceText: string, translatedText: string): string {
  if (!sourceText || !translatedText || !sourceText.includes('\\')) {
    return translatedText;
  }

  const srcByCmd = new Map<string, string[]>();
  BRACKET_CMD_RE_G.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = BRACKET_CMD_RE_G.exec(sourceText)) !== null) {
    const cmdLower = m[1].toLowerCase();
    const list = srcByCmd.get(cmdLower);
    if (list) list.push(m[0]);
    else srcByCmd.set(cmdLower, [m[0]]);
  }
  if (srcByCmd.size === 0) return translatedText;

  // Normalize full-width slash / brackets (e.g. ＼tx【...】 or \tx【...】) ONLY for commands present in sourceText
  let normalized = translatedText.replace(
    /[\\＼]([A-Za-z_]{1,16})[\[【]([^\[\]【】\r\n]{1,160})[\]】]/g,
    (full, cmd: string, inner: string) => {
      if (!srcByCmd.has(cmd.toLowerCase())) return full;
      return `\\${cmd}[${inner}]`;
    },
  );

  // Count occurrences per command in normalized translation
  const dstCountByCmd = new Map<string, number>();
  BRACKET_CMD_RE_G.lastIndex = 0;
  while ((m = BRACKET_CMD_RE_G.exec(normalized)) !== null) {
    const cmdLower = m[1].toLowerCase();
    if (!srcByCmd.has(cmdLower)) continue;
    dstCountByCmd.set(cmdLower, (dstCountByCmd.get(cmdLower) ?? 0) + 1);
  }

  // When a command's occurrence count matches 1-to-1 between source and translation, restore exact source tags
  const cursorByCmd = new Map<string, number>();
  BRACKET_CMD_RE_G.lastIndex = 0;
  normalized = normalized.replace(BRACKET_CMD_RE_G, (full, cmd: string) => {
    const cmdLower = cmd.toLowerCase();
    const srcTags = srcByCmd.get(cmdLower);
    if (!srcTags || dstCountByCmd.get(cmdLower) !== srcTags.length) {
      return full;
    }
    const idx = cursorByCmd.get(cmdLower) ?? 0;
    cursorByCmd.set(cmdLower, idx + 1);
    return srcTags[idx] ?? full;
  });

  return normalized;
}

/**
 * Return 1.0 for full-width/CJK/East-Asian-wide characters, 0.5 for half-width/ASCII.
 */
export function charVisualWidth(ch: string): number {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return 0.5;
  // Standard fullwidth/CJK/punctuation/ambiguous ranges commonly used in RPG Maker Japanese/TC text
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    cp === 0x2026 || // …
    cp === 0x2014 || // —
    cp === 0x2665 || // ♥
    cp === 0x2661 || // ♡
    cp >= 0x20000
  ) {
    return 1.0;
  }
  return 0.5;
}

export function wrapRpgmText(text: string, maxWidth = 24): string {
  if (maxWidth <= 0 || !text) {
    return text;
  }

  const wrappedLines: string[] = [];
  for (const rawLine of text.split('\n')) {
    if (!rawLine) {
      wrappedLines.push('');
      continue;
    }

    const tokens: Array<[string, number]> = [];
    let pos = 0;
    const re = new RegExp(COMBINED_SOURCE, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(rawLine)) !== null) {
      if (m.index > pos) {
        for (const ch of Array.from(rawLine.slice(pos, m.index))) {
          tokens.push([ch, charVisualWidth(ch)]);
        }
      }
      tokens.push([m[0], 0.0]);
      pos = m.index + m[0].length;
    }
    if (pos < rawLine.length) {
      for (const ch of Array.from(rawLine.slice(pos))) {
        tokens.push([ch, charVisualWidth(ch)]);
      }
    }

    let currentTokens: string[] = [];
    let currentWidth = 0.0;
    let lastBreakIdx = -1;

    for (const [tok, w] of tokens) {
      if (currentWidth + w > maxWidth && currentTokens.length > 0) {
        if (lastBreakIdx > 0 && lastBreakIdx >= Math.floor(currentTokens.length / 2)) {
          const head = currentTokens.slice(0, lastBreakIdx + 1).join('').trimEnd();
          const tail = currentTokens.slice(lastBreakIdx + 1);
          wrappedLines.push(head);
          currentTokens = [...tail, tok];
          currentWidth = currentTokens.reduce(
            (acc, t) => acc + (COMBINED_FULL_REGEX.test(t) ? 0.0 : charVisualWidth(t)),
            0.0,
          );
        } else {
          wrappedLines.push(currentTokens.join(''));
          currentTokens = [tok];
          currentWidth = w;
        }
        lastBreakIdx = -1;
      } else {
        currentTokens.push(tok);
        currentWidth += w;
        if (tok.length === 1 && BREAK_AFTER_CHARS.has(tok)) {
          lastBreakIdx = currentTokens.length - 1;
        }
      }
    }

    if (currentTokens.length > 0) {
      wrappedLines.push(currentTokens.join(''));
    }
  }

  return wrappedLines.join('\n');
}
