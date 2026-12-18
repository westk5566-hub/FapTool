/**
 * Translation quality & anti-pollution guard.
 * Rejects AI safety refusals, policy disclaimers, prompt leakage, un-restored tags,
 * and untranslated Japanese kana strings so they never pollute the cache or game files.
 */

export type PollutionReason =
  | 'empty'
  | 'refusal'
  | 'prompt_leak'
  | 'tag_leak'
  | 'verbatim_untranslated'
  | 'untranslated_kana';

export interface ValidationResult {
  ok: boolean;
  reason?: PollutionReason;
  detail?: string;
}

const ENGLISH_REFUSAL_RE =
  /\b(i(?:'m| am)?\s+(?:sorry|unable|not able)|i\s+(?:cannot|can't|must decline|will not)\s+(?:translate|fulfill|assist|comply|process|generate|provide)|as an ai\b|safety guidelines?|content polic(?:y|ies)|violates? (?:my|our|the) (?:safety|content|usage)|sexually explicit|explicit sexual content|cannot fulfill this request|inappropriate content)\b/i;

const CHINESE_REFUSAL_RE =
  /(?:(?:很)?抱歉|對不起)[^。！？\n]{0,16}(?:我?無法|我?不能|無法協助|不能協助)|(?:作為|身為)(?:一個)?(?:AI|人工智慧|人工智能|語言模型)|(?:違反|不符合|觸及)(?:安全|內容|使用)(?:政策|準則|規範|條款)|(?:無法|不能|拒絕)(?:翻譯|處理|提供|生成)(?:此類|這段|這句|以下|該|成人|色情|露骨)|(?:涉及|包含)(?:色情|成人|露骨性描寫|不當)內容/;

const JAPANESE_REFUSAL_RE =
  /(?:申し訳ありませんが|恐れ入りますが)[^。\n]{0,20}(?:翻訳できません|対応できません|お答えできません|お手伝いできません)|(?:不適切なコンテンツ|安全性ガイドライン|ポリシーに違反|成人向けコンテンツのため)/;

const PROMPT_LEAK_RE =
  /<\/?(?:localization_context|r18_hardcore_rules|glossary|few_shot_examples|output_format)>|\{\s*"items"\s*:\s*\[/;

const UNRESTORED_TAG_RE = /__TAG_\d+__/;

// Control codes & formatting tokens to strip before checking untranslated kana
const CONTROL_CODE_STRIP_RE =
  /\\(?:[A-Za-z]+(?:\[\d+\])?|[.$|^!><{}\\]|px\[\d+\]|py\[\d+\])|%\d+|__TAG_\d+__|\[(?:ruby\s+[^\]]+|emb\s+[^\]]+|font\s+[^\]]+|style\s+[^\]]+|ch\s+[^\]]+|wait\b[^\]]*|endruby|resetfont|resetstyle|wt|cm|er|ct|np|lr|pcm|plc|rt|r|l|p|[A-Za-z_][A-Za-z0-9_.]*)\]|\{(?:\/?(?:b|i|u|s|w|p|nw|fast|plain|cps=[^}]*)|(?:color|size|alpha|font|outlinecolor)=[^}]*|\/(?:color|size|alpha|font|outlinecolor))\}/gi;

// Core hiragana & katakana letters (excluding middle dot ・ and prolonged mark ー)
const KANA_LETTER_RE = /[\u3041-\u3096\u30a1-\u30f6]/g;
const CJK_CHAR_RE = /[\u4e00-\u9fff]/g;

function stripControlCodes(text: string): string {
  return text.replace(CONTROL_CODE_STRIP_RE, '').trim();
}

function isChineseTarget(targetLang: string): boolean {
  const lang = targetLang.trim().toLowerCase();
  return (
    lang.includes('中文') ||
    lang.includes('繁體') ||
    lang.includes('簡體') ||
    lang.includes('漢') ||
    lang.startsWith('zh')
  );
}

/**
 * Validates whether a translated string is genuinely translated and free of AI refusal / pollution.
 */
export function validateTranslation(
  sourceText: string,
  translatedText: string,
  targetLang = '繁體中文',
): ValidationResult {
  const srcClean = stripControlCodes(sourceText);
  const dstRaw = String(translatedText ?? '').trim();
  const dstClean = stripControlCodes(dstRaw);

  if (!dstRaw || (srcClean.length > 0 && dstClean.length === 0)) {
    return { ok: false, reason: 'empty', detail: '譯文為空' };
  }

  if (UNRESTORED_TAG_RE.test(dstRaw)) {
    return { ok: false, reason: 'tag_leak', detail: '殘留未還原的占位符 (__TAG_)' };
  }

  if (PROMPT_LEAK_RE.test(dstRaw)) {
    return { ok: false, reason: 'prompt_leak', detail: '輸出包含系統提示詞或原始 JSON 結構' };
  }

  // Detect AI refusal / safety policy disclaimers (only if not genuinely present in source)
  if (ENGLISH_REFUSAL_RE.test(dstClean) && !ENGLISH_REFUSAL_RE.test(srcClean)) {
    return { ok: false, reason: 'refusal', detail: '偵測到英文 AI 拒答 / 政策聲明' };
  }
  if (CHINESE_REFUSAL_RE.test(dstClean) && !CHINESE_REFUSAL_RE.test(srcClean)) {
    return { ok: false, reason: 'refusal', detail: '偵測到中文 AI 拒答 / 政策聲明' };
  }
  if (JAPANESE_REFUSAL_RE.test(dstClean) && !JAPANESE_REFUSAL_RE.test(srcClean)) {
    return { ok: false, reason: 'refusal', detail: '偵測到日文 AI 拒答 / 政策聲明' };
  }

  if (isChineseTarget(targetLang)) {
    const srcKana = srcClean.match(KANA_LETTER_RE) ?? [];
    const dstKana = dstClean.match(KANA_LETTER_RE) ?? [];
    const dstCjk = dstClean.match(CJK_CHAR_RE) ?? [];

    // Source contained Japanese kana and model returned it verbatim
    if (srcKana.length > 0 && dstClean === srcClean) {
      return { ok: false, reason: 'verbatim_untranslated', detail: '譯文與日文原文完全相同（未翻譯）' };
    }

    // Output still contains Japanese kana letters (e.g., untranslated/half-translated Japanese)
    if (dstKana.length >= 2) {
      return {
        ok: false,
        reason: 'untranslated_kana',
        detail: `譯文殘留 ${dstKana.length} 個日文假名`,
      };
    }
    if (dstKana.length === 1 && srcKana.length >= 1 && dstCjk.length === 0) {
      return {
        ok: false,
        reason: 'untranslated_kana',
        detail: '譯文仍為日文假名（未翻譯）',
      };
    }
  }

  return { ok: true };
}
