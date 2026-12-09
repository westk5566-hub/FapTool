/**
 * Async Gemini / OpenAI-compatible translation engine with batching, multi-key pool,
 * adaptive rate limiting, reasoning_effort, DeepSeek fallback, and two-pass polish.
 */

import { TranslationCache } from './cache';
import { protectControlCodes, restoreControlCodes } from './controlCodes';
import {
  AUTO_GLOSSARY_PROMPT,
  R18_SYSTEM_PROMPT,
  SAFE_FAITHFUL_SINGLE_PROMPT,
  SINGLE_POLISH_PROMPT,
  STATIC_UI_DICT,
  TWO_PASS_POLISH_PROMPT,
  UI_SYSTEM_PROMPT,
} from './prompts';
import { validateTranslation } from './qualityGuard';
import type { TextEntry } from './rpgmParser';

const JSON_FENCE_RE = /```(?:json)?\s*([\s\S]*?)\s*```/i;

export interface TranslatorConfig {
  apiBase: string;
  apiKeys: string[];
  model: string;
  reasoningEffort: string;
  targetLang: string;
  batchSize: number;
  concurrency: number;
  maxRetries: number;
  timeoutSec: number;
  temperature: number;
  glossary: Record<string, string>;
  uiPromptTemplate?: string;
  r18PromptTemplate?: string;
  polishPromptTemplate?: string;
  singlePolishPromptTemplate?: string;
  styleId?: string;
  styleName?: string;
  twoPass: boolean;
  polishModel: string;
  polishReasoningEffort: string;
}

export function isPlaceholderApiKey(key: string): boolean {
  const k = key.trim();
  if (!k) return true;
  if (/^<.*>$/.test(k)) return true;
  if (/^(my|your|example|test|sample|dummy|fake|placeholder|change|replace)[_-]?.*(api[_-]?key|key|token)$/i.test(k)) {
    return true;
  }
  if (/^(api[_-]?key|gemini[_-]?api[_-]?key|placeholder|changeme|todo|none|null|undefined)$/i.test(k)) {
    return true;
  }
  return false;
}

export function parseApiKeys(raw: string): string[] {
  const keys = raw
    .trim()
    .split(/[\r\n,]+/)
    .map((k) => k.trim())
    .filter((k) => k && !isPlaceholderApiKey(k));
  if (keys.length === 0) {
    const envKey = process.env.GEMINI_API_KEY?.trim() || '';
    if (envKey && !isPlaceholderApiKey(envKey)) {
      return [envKey];
    }
  }
  return keys;
}

export class ApiRequestError extends Error {
  status?: number;
  nonRetryable: boolean;
  isAuthError: boolean;

  constructor(
    message: string,
    opts?: { status?: number; nonRetryable?: boolean; isAuthError?: boolean },
  ) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = opts?.status;
    this.nonRetryable = Boolean(opts?.nonRetryable);
    this.isAuthError = Boolean(opts?.isAuthError);
  }
}

export function parseGlossaryText(raw: string): Record<string, string> {
  const text = raw.trim();
  if (!text) return {};
  if (text.startsWith('{')) {
    try {
      const data = JSON.parse(text);
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(data)) {
          out[String(k)] = String(v);
        }
        return out;
      }
    } catch {
      // Fall through to line-by-line parsing
    }
  }
  const glossary: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx > 0) {
      const src = line.slice(0, eqIdx).trim();
      const dst = line.slice(eqIdx + 1).trim();
      if (src && dst) glossary[src] = dst;
    }
  }
  return glossary;
}

function formatGlossaryBlock(glossary?: Record<string, string>): string {
  if (!glossary || Object.keys(glossary).length === 0) return '';
  const lines = Object.entries(glossary)
    .map(([k, v]) => `- ${k} -> ${v}`)
    .join('\n');
  return `\n<glossary>\n專有名詞術語表（請嚴格遵守）：\n${lines}\n</glossary>`;
}

export function renderPrompt(
  template: string,
  targetLang: string,
  glossary?: Record<string, string>,
): string {
  const glossaryBlock = formatGlossaryBlock(glossary);
  return template
    .replaceAll('{target_lang}', targetLang)
    .replaceAll('{glossary_block}', glossaryBlock);
}

export function extractJsonItems(
  rawContent: string,
  expectedIds: number[],
): Map<number, string> {
  let text = rawContent.trim();
  const m = JSON_FENCE_RE.exec(text);
  if (m) text = m[1].trim();

  const data = JSON.parse(text);
  let itemsList: unknown[];
  if (data && typeof data === 'object' && !Array.isArray(data) && Array.isArray(data.items)) {
    itemsList = data.items;
  } else if (Array.isArray(data)) {
    itemsList = data;
  } else {
    throw new Error('JSON 回傳格式缺少 items 陣列');
  }

  const mapping = new Map<number, string>();
  for (const item of itemsList) {
    if (item && typeof item === 'object' && 'id' in item && 'text' in item) {
      const rec = item as Record<string, unknown>;
      mapping.set(Number(rec.id), String(rec.text));
    }
  }

  const missing = expectedIds.filter((idx) => !mapping.has(idx));
  if (missing.length > 0) {
    throw new Error(`JSON 回傳遺漏項目 id: ${JSON.stringify(missing)}`);
  }
  return mapping;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function callChatCompletion(opts: {
  apiBase: string;
  apiKey: string;
  model: string;
  reasoningEffort: string;
  temperature: number;
  maxRetries: number;
  timeoutSec: number;
  systemPrompt: string;
  userText: string;
  jsonMode?: boolean;
}): Promise<string> {
  let url = opts.apiBase.replace(/\/+$/, '');
  if (!url.endsWith('/chat/completions')) {
    url = `${url}/chat/completions`;
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'aistudio-build',
  };
  if (opts.apiKey) {
    headers.Authorization = `Bearer ${opts.apiKey}`;
  }

  const payload: Record<string, unknown> = {
    model: opts.model,
    temperature: opts.temperature,
    messages: [
      { role: 'system', content: opts.systemPrompt },
      { role: 'user', content: opts.userText },
    ],
  };
  if (opts.reasoningEffort && opts.reasoningEffort !== 'default') {
    payload.reasoning_effort = opts.reasoningEffort;
  }
  if (opts.jsonMode ?? true) {
    payload.response_format = { type: 'json_object' };
  }

  let lastErr: unknown = null;
  for (let attempt = 0; attempt < opts.maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutSec * 1000);
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!resp.ok) {
        const errText = await resp.text();
        const isAuthError =
          resp.status === 401 ||
          resp.status === 403 ||
          (resp.status === 400 && /api[_ ]?key|invalid_argument|permission_denied|unauthenticated/i.test(errText));
        const nonRetryable =
          isAuthError || (resp.status >= 400 && resp.status < 500 && resp.status !== 429 && resp.status !== 408);
        throw new ApiRequestError(`HTTP ${resp.status}: ${errText.slice(0, 200)}`, {
          status: resp.status,
          nonRetryable,
          isAuthError,
        });
      }
      const data = (await resp.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = data?.choices?.[0]?.message?.content;
      if (!content) {
        throw new Error('模型回傳空內容（可能觸發安全過濾）');
      }
      return content.trim();
    } catch (err) {
      lastErr = err;
      if (err instanceof ApiRequestError && err.nonRetryable) {
        throw err;
      }
      if (attempt < opts.maxRetries - 1) {
        await sleep(1500 * Math.pow(2, attempt));
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`API 請求失敗 (重試 ${opts.maxRetries} 次): ${String(lastErr)}`);
}

export interface ProgressCallback {
  (done: number, total: number, src: string, dst: string): void;
}

export interface StopSignal {
  stopped: boolean;
}

export async function translateEntries(
  entries: TextEntry[],
  config: TranslatorConfig,
  cache: TranslationCache,
  progressCb?: ProgressCallback,
  stopSignal?: StopSignal,
  failedOut?: TextEntry[],
): Promise<Record<string, string>> {
  const total = entries.length;
  const results: Record<string, string> = {};
  const pending: TextEntry[] = [];
  const staticHits: Array<[string, string]> = [];

  for (const entry of entries) {
    const cached = cache.get(entry.text, config.targetLang);
    if (cached !== null) {
      results[entry.text] = cached;
    } else if (entry.text in STATIC_UI_DICT) {
      const zh = STATIC_UI_DICT[entry.text];
      results[entry.text] = zh;
      staticHits.push([entry.text, zh]);
    } else {
      pending.push(entry);
    }
  }

  if (staticHits.length > 0) {
    cache.setMany(staticHits, config.targetLang, 'static_dict');
  }

  let completed = Object.keys(results).length;
  if (progressCb && completed > 0) {
    progressCb(completed, total, '', `已從快取/靜態字典載入 ${completed} 筆翻譯`);
  }

  if (pending.length === 0) return results;

  const keys = config.apiKeys.length > 0 ? config.apiKeys : [''];
  let keyCursor = 0;
  const nextKey = () => {
    const k = keys[keyCursor % keys.length];
    keyCursor++;
    return k;
  };

  const uiPrompt = renderPrompt(
    config.uiPromptTemplate || UI_SYSTEM_PROMPT,
    config.targetLang,
    config.glossary,
  );
  const r18Prompt = renderPrompt(
    config.r18PromptTemplate || R18_SYSTEM_PROMPT,
    config.targetLang,
    config.glossary,
  );
  const polishPrompt = renderPrompt(
    config.polishPromptTemplate || TWO_PASS_POLISH_PROMPT,
    config.targetLang,
    config.glossary,
  );
  const safeSinglePrompt = renderPrompt(
    SAFE_FAITHFUL_SINGLE_PROMPT,
    config.targetLang,
    config.glossary,
  );

  const uiPending = pending.filter((e) => e.category === 'ui');
  const storyPending = pending.filter((e) => e.category === 'dialogue' || e.category === 'r18');

  const bsize = Math.max(1, config.batchSize);
  // Speedup: Short UI labels pack 2x denser (up to 60/batch) to cut API round-trips in half
  const uiBatchSize = Math.min(60, Math.max(bsize, bsize * 2));
  const batches: Array<{ mode: 'ui' | 'r18'; batch: TextEntry[] }> = [];
  for (let i = 0; i < uiPending.length; i += uiBatchSize) {
    batches.push({ mode: 'ui', batch: uiPending.slice(i, i + uiBatchSize) });
  }
  for (let i = 0; i < storyPending.length; i += bsize) {
    batches.push({ mode: 'r18', batch: storyPending.slice(i, i + bsize) });
  }

  const translateSingleRetry = async (
    entry: TextEntry,
    sysPrompt: string,
  ): Promise<{ src: string; dst: string }> => {
    const { masked, tags } = protectControlCodes(entry.text);
    let lastReason = '翻譯失敗';
    // Layer 1: plain text without JSON wrapper on main model
    try {
      const raw = await callChatCompletion({
        apiBase: config.apiBase,
        apiKey: nextKey(),
        model: config.model,
        reasoningEffort: config.reasoningEffort,
        temperature: config.temperature,
        maxRetries: 1,
        timeoutSec: config.timeoutSec,
        systemPrompt: sysPrompt,
        userText: `請直接翻譯這句為${config.targetLang}（只輸出譯文）：\n${masked}`,
        jsonMode: false,
      });
      const restored = restoreControlCodes(raw.trim(), tags);
      const check1 = validateTranslation(entry.text, restored, config.targetLang);
      if (check1.ok) {
        return { src: entry.text, dst: restored };
      }
      lastReason = check1.detail || 'Layer 1 輸出遭過濾';
    } catch (err1) {
      if (err1 instanceof ApiRequestError && err1.isAuthError) throw err1;
      lastReason = err1 instanceof Error ? err1.message : String(err1);
    }

    // Layer 2: neutral faithful prompt on main model
    try {
      const rawSafe = await callChatCompletion({
        apiBase: config.apiBase,
        apiKey: nextKey(),
        model: config.model,
        reasoningEffort: config.reasoningEffort,
        temperature: 0.2,
        maxRetries: 1,
        timeoutSec: config.timeoutSec,
        systemPrompt: safeSinglePrompt,
        userText: masked,
        jsonMode: false,
      });
      const restored2 = restoreControlCodes(rawSafe.trim(), tags);
      const check2 = validateTranslation(entry.text, restored2, config.targetLang);
      if (check2.ok) {
        return { src: entry.text, dst: restored2 };
      }
      lastReason = check2.detail || 'Layer 2 輸出遭過濾';
    } catch (err2) {
      if (err2 instanceof ApiRequestError && err2.isAuthError) throw err2;
      lastReason = err2 instanceof Error ? err2.message : String(err2);
    }

    throw new Error(lastReason);
  };

  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, config.concurrency), Math.max(1, batches.length));

  const runWorker = async () => {
    while (nextIdx < batches.length) {
      if (stopSignal?.stopped) return;
      const current = batches[nextIdx++];
      const { mode, batch } = current;
      const sysPrompt = mode === 'ui' ? uiPrompt : r18Prompt;

      const maskedItems: Array<{ id: number; text: string }> = [];
      const tagsMap = new Map<number, string[]>();
      batch.forEach((entry, idx) => {
        const { masked, tags } = protectControlCodes(entry.text);
        maskedItems.push({ id: idx, text: masked });
        tagsMap.set(idx, tags);
      });

      const userPayload = JSON.stringify({ items: maskedItems });
      let translatedPairs: Array<[string, string]> = [];

      const rejectedEntries: TextEntry[] = [];
      try {
        // Speedup: UI strings skip deep thinking for lower latency
        const batchReasoning = mode === 'ui' ? 'none' : config.reasoningEffort;
        const raw = await callChatCompletion({
          apiBase: config.apiBase,
          apiKey: nextKey(),
          model: config.model,
          reasoningEffort: batchReasoning,
          temperature: mode === 'ui' ? 0.15 : config.temperature,
          maxRetries: config.maxRetries,
          timeoutSec: config.timeoutSec,
          systemPrompt: sysPrompt,
          userText: userPayload,
          jsonMode: true,
        });
        const idMap = extractJsonItems(
          raw,
          batch.map((_, i) => i),
        );
        batch.forEach((entry, idx) => {
          const restored = restoreControlCodes(idMap.get(idx) ?? '', tagsMap.get(idx) ?? []);
          const check = validateTranslation(entry.text, restored, config.targetLang);
          if (check.ok) {
            translatedPairs.push([entry.text, restored]);
          } else {
            rejectedEntries.push(entry);
            progressCb?.(
              completed,
              total,
              '',
              `攔截異常譯文 (${check.detail})，轉入單句重試：${entry.text.slice(0, 28)}`,
            );
          }
        });
      } catch (batchErr) {
        if (batchErr instanceof ApiRequestError && batchErr.isAuthError) {
          if (stopSignal) stopSignal.stopped = true;
          progressCb?.(
            completed,
            total,
            '',
            `API Key 無效或權限不足，已自動中止翻譯 (${batchErr.message})`,
          );
          return;
        }
        progressCb?.(
          completed,
          total,
          '',
          `批次處理異常 (${String(batchErr)})，自動降級為並行單句重試...`,
        );
        rejectedEntries.push(...batch);
      }

      // Bounded parallel single-sentence retry on main model
      if (rejectedEntries.length > 0 && !stopSignal?.stopped) {
        let rejCursor = 0;
        const retryWorkers = Math.min(4, rejectedEntries.length);
        const runRetryWorker = async () => {
          while (rejCursor < rejectedEntries.length) {
            if (stopSignal?.stopped) return;
            const entry = rejectedEntries[rejCursor++];
            try {
              const { src, dst } = await translateSingleRetry(entry, sysPrompt);
              translatedPairs.push([src, dst]);
            } catch (singleErr) {
              if (singleErr instanceof ApiRequestError && singleErr.isAuthError) {
                if (stopSignal) stopSignal.stopped = true;
                progressCb?.(
                  completed,
                  total,
                  '',
                  `API Key 無效或權限不足，已自動中止翻譯 (${singleErr.message})`,
                );
                return;
              }
              const reasonMsg = singleErr instanceof Error ? singleErr.message : String(singleErr);
              cache.set(entry.text, config.targetLang, entry.text, '__FAILED__', reasonMsg);
              failedOut?.push(entry);
              progressCb?.(
                completed,
                total,
                '',
                `單句失敗已隔離 (__FAILED__): ${entry.text.slice(0, 25)} -> ${reasonMsg}`,
              );
            }
          }
        };
        await Promise.all(Array.from({ length: retryWorkers }, () => runRetryWorker()));
      }

      // Speedup: In Pass 2 polish, only send substantial story lines (skip ultra-short <=5 char exclamations)
      if (config.twoPass && mode === 'r18' && translatedPairs.length > 0 && !stopSignal?.stopped) {
        const polishIndices: number[] = [];
        const polishItems: Array<{ id: number; text: string }> = [];
        const polishTags = new Map<number, string[]>();
        translatedPairs.forEach(([, zhText], idx) => {
          const { masked, tags } = protectControlCodes(zhText);
          const cleanLen = masked.replace(/__TAG_\d+__/g, '').replace(/\s+/g, '').length;
          if (cleanLen >= 6 || (cleanLen >= 4 && /[♥♡]/.test(masked))) {
            polishIndices.push(idx);
            polishItems.push({ id: idx, text: masked });
            polishTags.set(idx, tags);
          }
        });

        if (polishItems.length > 0) {
          try {
            const rawPolish = await callChatCompletion({
              apiBase: config.apiBase,
              apiKey: nextKey(),
              model: config.polishModel || 'gemini-4-hydrogen',
              reasoningEffort: config.polishReasoningEffort,
              temperature: 0.45,
              maxRetries: config.maxRetries,
              timeoutSec: config.timeoutSec,
              systemPrompt: polishPrompt,
              userText: JSON.stringify({ items: polishItems }),
              jsonMode: true,
            });
            const polishedMap = extractJsonItems(rawPolish, polishIndices);
            translatedPairs = translatedPairs.map(([src, prevZh], idx) => {
              if (!polishedMap.has(idx)) return [src, prevZh];
              const candidate = restoreControlCodes(polishedMap.get(idx) ?? '', polishTags.get(idx) ?? []);
              const check = validateTranslation(src, candidate, config.targetLang);
              return [src, check.ok ? candidate : prevZh];
            });
          } catch (polishErr) {
            progressCb?.(
              completed,
              total,
              '',
              `Pass 2 潤色失敗，保留 Pass 1 結果 (${String(polishErr)})`,
            );
          }
        }
      }

      if (translatedPairs.length > 0) {
        const modelTag =
          config.twoPass && mode === 'r18' ? `${config.model}+${config.polishModel}` : config.model;
        cache.setMany(translatedPairs, config.targetLang, modelTag);
        for (const [src, dst] of translatedPairs) results[src] = dst;
        completed += translatedPairs.length;
        const last = translatedPairs.at(-1);
        if (last) {
          progressCb?.(completed, total, last[0], last[1]);
        }
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

export async function generateGlossaryWithAi(
  terms: string[],
  config: TranslatorConfig,
): Promise<string> {
  if (terms.length === 0) return '';
  const apiKey = config.apiKeys[0] || '';
  const sysPrompt = AUTO_GLOSSARY_PROMPT.replaceAll('{target_lang}', config.targetLang);
  const raw = await callChatCompletion({
    apiBase: config.apiBase,
    apiKey,
    model: config.model,
    reasoningEffort: config.reasoningEffort,
    temperature: 0.2,
    maxRetries: config.maxRetries,
    timeoutSec: config.timeoutSec,
    systemPrompt: sysPrompt,
    userText: terms.join('\n'),
    jsonMode: false,
  });

  const cleanLines: string[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.includes('=') && !line.startsWith('```')) {
      const idx = line.indexOf('=');
      const src = line.slice(0, idx).trim();
      const dst = line.slice(idx + 1).trim();
      if (src && dst) cleanLines.push(`${src}=${dst}`);
    }
  }
  return cleanLines.join('\n');
}

export async function polishSingleWithAi(
  sourceText: string,
  currentTranslation: string,
  config: TranslatorConfig,
): Promise<string> {
  const apiKey = config.apiKeys[0] || '';
  const sysPrompt = renderPrompt(
    config.singlePolishPromptTemplate || SINGLE_POLISH_PROMPT,
    config.targetLang,
    config.glossary,
  );
  const { masked: maskedSrc } = protectControlCodes(sourceText);
  const { masked: maskedDst, tags: tagsDst } = protectControlCodes(currentTranslation);
  const raw = await callChatCompletion({
    apiBase: config.apiBase,
    apiKey,
    model: config.polishModel || config.model,
    reasoningEffort: config.polishReasoningEffort,
    temperature: 0.55,
    maxRetries: config.maxRetries,
    timeoutSec: config.timeoutSec,
    systemPrompt: sysPrompt,
    userText: `原文：\n${maskedSrc}\n\n目前譯文：\n${maskedDst}`,
    jsonMode: false,
  });
  const polished = restoreControlCodes(raw.trim(), tagsDst);
  const check = validateTranslation(sourceText, polished, config.targetLang);
  if (!check.ok) {
    throw new Error(`潤色結果遭到防汙染攔截：${check.detail}`);
  }
  return polished;
}

function effectiveTextLength(text: string): number {
  const { masked } = protectControlCodes(text);
  return masked.replace(/__TAG_\d+__/g, '').replace(/\s+/g, '').length;
}

/**
 * Selects the longest, most representative R18 (and dialogue fallback) sentences for preview.
 */
export function selectR18PreviewSamples(entries: TextEntry[], count = 3): TextEntry[] {
  const seen = new Set<string>();
  const r18Sorted = entries
    .filter((e) => e.category === 'r18')
    .sort((a, b) => effectiveTextLength(b.text) - effectiveTextLength(a.text));

  const picked: TextEntry[] = [];
  for (const e of r18Sorted) {
    if (picked.length >= count) break;
    if (!seen.has(e.text)) {
      seen.add(e.text);
      picked.push(e);
    }
  }

  if (picked.length < count) {
    const dlgSorted = entries
      .filter((e) => e.category === 'dialogue')
      .sort((a, b) => effectiveTextLength(b.text) - effectiveTextLength(a.text));
    for (const e of dlgSorted) {
      if (picked.length >= count) break;
      if (!seen.has(e.text)) {
        seen.add(e.text);
        picked.push(e);
      }
    }
  }

  return picked;
}

export async function previewR18Samples(
  entries: TextEntry[],
  config: TranslatorConfig,
  count = 3,
): Promise<Array<{ category: string; source: string; translated: string }>> {
  const samples = selectR18PreviewSamples(entries, count);
  if (samples.length === 0) return [];

  const r18Prompt = renderPrompt(
    config.r18PromptTemplate || R18_SYSTEM_PROMPT,
    config.targetLang,
    config.glossary,
  );
  const polishPrompt = renderPrompt(
    config.polishPromptTemplate || TWO_PASS_POLISH_PROMPT,
    config.targetLang,
    config.glossary,
  );

  const maskedItems: Array<{ id: number; text: string }> = [];
  const tagsMap = new Map<number, string[]>();
  samples.forEach((entry, idx) => {
    const { masked, tags } = protectControlCodes(entry.text);
    maskedItems.push({ id: idx, text: masked });
    tagsMap.set(idx, tags);
  });

  const apiKey = config.apiKeys[0] || '';
  const raw = await callChatCompletion({
    apiBase: config.apiBase,
    apiKey,
    model: config.model,
    reasoningEffort: config.reasoningEffort,
    temperature: config.temperature,
    maxRetries: config.maxRetries,
    timeoutSec: config.timeoutSec,
    systemPrompt: r18Prompt,
    userText: JSON.stringify({ items: maskedItems }),
    jsonMode: true,
  });

  const idMap = extractJsonItems(
    raw,
    samples.map((_, i) => i),
  );
  let outTexts = samples.map((s, idx) =>
    restoreControlCodes(idMap.get(idx) ?? s.text, tagsMap.get(idx) ?? []),
  );

  if (config.twoPass) {
    const pItems: Array<{ id: number; text: string }> = [];
    const pTags = new Map<number, string[]>();
    outTexts.forEach((zh, idx) => {
      const { masked, tags } = protectControlCodes(zh);
      pItems.push({ id: idx, text: masked });
      pTags.set(idx, tags);
    });
    const rawP = await callChatCompletion({
      apiBase: config.apiBase,
      apiKey,
      model: config.polishModel || config.model,
      reasoningEffort: config.polishReasoningEffort,
      temperature: 0.45,
      maxRetries: config.maxRetries,
      timeoutSec: config.timeoutSec,
      systemPrompt: polishPrompt,
      userText: JSON.stringify({ items: pItems }),
      jsonMode: true,
    });
    const pMap = extractJsonItems(
      rawP,
      samples.map((_, i) => i),
    );
    outTexts = outTexts.map((zh, idx) =>
      restoreControlCodes(pMap.get(idx) ?? zh, pTags.get(idx) ?? []),
    );
  }

  return samples.map((s, idx) => ({
    category: s.category,
    source: s.text,
    translated: outTexts[idx],
  }));
}

export async function polishExistingEntries(
  entries: TextEntry[],
  config: TranslatorConfig,
  cache: TranslationCache,
  progressCb?: ProgressCallback,
  stopSignal?: StopSignal,
): Promise<number> {
  const targets: Array<[string, string]> = [];
  for (const e of entries) {
    if (e.category === 'dialogue' || e.category === 'r18') {
      const zh = cache.get(e.text, config.targetLang);
      if (zh && zh.trim()) {
        targets.push([e.text, zh]);
      }
    }
  }

  const total = targets.length;
  if (total === 0) {
    progressCb?.(0, 0, '', '找不到可潤色的已翻譯劇情對話');
    return 0;
  }

  const polishPrompt = renderPrompt(
    config.polishPromptTemplate || TWO_PASS_POLISH_PROMPT,
    config.targetLang,
    config.glossary,
  );
  const polishModel = config.polishModel || config.model;
  const keys = config.apiKeys.length > 0 ? config.apiKeys : [''];
  let keyCursor = 0;
  const nextKey = () => keys[keyCursor++ % keys.length];

  const bsize = Math.max(1, config.batchSize);
  const batches: Array<Array<[string, string]>> = [];
  for (let i = 0; i < targets.length; i += bsize) {
    batches.push(targets.slice(i, i + bsize));
  }

  let completed = 0;
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, config.concurrency), Math.max(1, batches.length));

  const runWorker = async () => {
    while (nextIdx < batches.length) {
      if (stopSignal?.stopped) return;
      const batch = batches[nextIdx++];
      const itemsPayload: Array<{ id: number; text: string }> = [];
      const tagsMap = new Map<number, string[]>();
      batch.forEach(([, zh], idx) => {
        const { masked, tags } = protectControlCodes(zh);
        itemsPayload.push({ id: idx, text: masked });
        tagsMap.set(idx, tags);
      });

      try {
        const raw = await callChatCompletion({
          apiBase: config.apiBase,
          apiKey: nextKey(),
          model: polishModel,
          reasoningEffort: config.polishReasoningEffort,
          temperature: 0.45,
          maxRetries: config.maxRetries,
          timeoutSec: config.timeoutSec,
          systemPrompt: polishPrompt,
          userText: JSON.stringify({ items: itemsPayload }),
          jsonMode: true,
        });
        const idMap = extractJsonItems(
          raw,
          batch.map((_, i) => i),
        );
        const polishedPairs: Array<[string, string]> = [];
        batch.forEach(([src, prevZh], idx) => {
          const candidate = restoreControlCodes(idMap.get(idx) ?? '', tagsMap.get(idx) ?? []);
          const check = validateTranslation(src, candidate, config.targetLang);
          if (check.ok) {
            polishedPairs.push([src, candidate]);
          } else {
            progressCb?.(completed, total, '', `攔截潤色異常 (${check.detail})，保留原譯文：${prevZh.slice(0, 24)}`);
          }
        });
        if (polishedPairs.length > 0) {
          cache.setMany(polishedPairs, config.targetLang, `polish:${polishModel}`);
          completed += polishedPairs.length;
          const last = polishedPairs.at(-1);
          if (last) progressCb?.(completed, total, last[0], last[1]);
        }
      } catch (err) {
        if (err instanceof ApiRequestError && err.isAuthError) {
          if (stopSignal) stopSignal.stopped = true;
          progressCb?.(completed, total, '', `API Key 無效或權限不足，已自動中止潤色 (${err.message})`);
          return;
        }
        progressCb?.(completed, total, '', `批次潤色略過 (${String(err)})`);
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return completed;
}
