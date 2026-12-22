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

export const DEFAULT_DEEPSEEK_API_BASE = 'https://api.deepseek.com';
export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-chat';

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
  fallbackApiBase?: string;
  fallbackApiKeys?: string[];
  fallbackModel?: string;
}

export function isPlaceholderApiKey(key: string): boolean {
  const k = key.trim();
  if (!k) return true;
  if (/^<.*>$/.test(k)) return true;
  if (/^(my|your|example|test|sample|dummy|fake|placeholder|change|replace)[_-]?.*(api[_-]?key|key|token)$/i.test(k)) {
    return true;
  }
  if (/^(api[_-]?key|gemini[_-]?api[_-]?key|deepseek[_-]?api[_-]?key|placeholder|changeme|todo|none|null|undefined)$/i.test(k)) {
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

export function parseFallbackApiKeys(raw: string): string[] {
  const keys = raw
    .trim()
    .split(/[\r\n,]+/)
    .map((k) => k.trim())
    .filter((k) => k && !isPlaceholderApiKey(k));
  if (keys.length === 0) {
    const envKey = process.env.DEEPSEEK_API_KEY?.trim() || '';
    if (envKey && !isPlaceholderApiKey(envKey)) {
      return [envKey];
    }
  }
  return keys;
}

export function isDeepSeekEndpoint(apiBase: string, model: string): boolean {
  return /deepseek\.com/i.test(apiBase) || /^deepseek-/i.test(model.trim());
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

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (firstErr) {
    // Recover when model adds short prose before/after the JSON payload without markdown fences
    const firstObj = text.indexOf('{');
    const lastObj = text.lastIndexOf('}');
    const firstArr = text.indexOf('[');
    const lastArr = text.lastIndexOf(']');
    let candidate = '';
    if (firstObj >= 0 && lastObj > firstObj && (firstArr < 0 || firstObj < firstArr)) {
      candidate = text.slice(firstObj, lastObj + 1);
    } else if (firstArr >= 0 && lastArr > firstArr) {
      candidate = text.slice(firstArr, lastArr + 1);
    }
    if (candidate) {
      data = JSON.parse(candidate);
    } else {
      throw firstErr;
    }
  }

  let itemsList: unknown[];
  if (data && typeof data === 'object' && !Array.isArray(data) && Array.isArray((data as Record<string, unknown>).items)) {
    itemsList = (data as Record<string, unknown>).items as unknown[];
  } else if (Array.isArray(data)) {
    itemsList = data;
  } else {
    throw new Error('JSON 回傳格式缺少 items 陣列');
  }

  const mapping = new Map<number, string>();
  for (const item of itemsList) {
    if (item && typeof item === 'object' && 'id' in item && 'text' in item) {
      const rec = item as Record<string, unknown>;
      // Strictly require string text so null/undefined never leaks as literal "null"/"undefined"
      if (typeof rec.text === 'string') {
        mapping.set(Number(rec.id), rec.text);
      }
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

const REASONING_FALLBACK_CACHE = new Map<string, string>();

export function clearReasoningFallbackCache(): void {
  REASONING_FALLBACK_CACHE.clear();
}

export function resolveUiBatchReasoningEffort(userEffort: string): string {
  const norm = String(userEffort || '').trim().toLowerCase();
  if (norm === 'high' || norm === 'medium') return 'low';
  return norm || 'low';
}

export function isUnsupportedThinkingError(status: number, errText: string): boolean {
  if (status !== 400) return false;
  return (
    /thinking\s*level|thinking[_ ]?budget|thinking[_ ]?config|reasoning[_ ]?effort/i.test(errText) &&
    /not supported|unsupported|invalid|must be|cannot be|range|retry with other/i.test(errText)
  );
}

export function nextReasoningEffortFallback(current: string): string | null {
  const norm = String(current || '').trim().toLowerCase();
  if (!norm || norm === 'default') return null;
  if (norm === 'none') return 'minimal';
  if (norm === 'minimal') return 'low';
  if (norm === 'low') return '';
  if (norm === 'medium' || norm === 'high') return 'low';
  return '';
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
  stopSignal?: StopSignal;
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

  const isDeepSeek = isDeepSeekEndpoint(opts.apiBase, opts.model);
  const isDeepSeekReasoner = /^deepseek-reasoner/i.test(opts.model.trim());
  const useJsonMode = opts.jsonMode ?? true;

  // DeepSeek JSON Output requires the word "json" in messages when response_format=json_object
  let systemPrompt = opts.systemPrompt;
  if (isDeepSeek && useJsonMode && !/json/i.test(systemPrompt) && !/json/i.test(opts.userText)) {
    systemPrompt = `${systemPrompt}\n\n請以標準 JSON 物件格式回覆。`;
  }

  const payload: Record<string, unknown> = {
    model: opts.model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: opts.userText },
    ],
  };
  // DeepSeek reasoner ignores/rejects temperature; other models use temperature normally
  if (!isDeepSeekReasoner) {
    payload.temperature = opts.temperature;
  }
  // Never send Gemini/OpenAI reasoning_effort parameter to DeepSeek endpoints
  const requestedEffort = !isDeepSeek ? String(opts.reasoningEffort || '').trim().toLowerCase() : '';
  const cacheKey = requestedEffort && requestedEffort !== 'default'
    ? `${url}::${opts.model.trim().toLowerCase()}::${requestedEffort}`
    : '';
  let activeEffort =
    cacheKey && REASONING_FALLBACK_CACHE.has(cacheKey)
      ? REASONING_FALLBACK_CACHE.get(cacheKey)!
      : requestedEffort;

  const applyEffortToPayload = (effort: string) => {
    if (!isDeepSeek && effort && effort !== 'default') {
      payload.reasoning_effort = effort;
    } else {
      delete payload.reasoning_effort;
    }
  };
  applyEffortToPayload(activeEffort);

  if (useJsonMode) {
    payload.response_format = { type: 'json_object' };
  }

  let lastErr: unknown = null;
  let thinkingFallbackSteps = 0;
  for (let attempt = 0; attempt < opts.maxRetries; attempt++) {
    if (opts.stopSignal?.stopped) {
      throw new Error('已暫停翻譯');
    }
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
        // Auto-adapt when a model (e.g. gemini-4-hydrogen / gemini-3.1-pro) rejects a thinking level like MINIMAL/none
        if (!isDeepSeek && thinkingFallbackSteps < 4 && isUnsupportedThinkingError(resp.status, errText)) {
          const nextEffort = nextReasoningEffortFallback(activeEffort);
          if (nextEffort !== null) {
            activeEffort = nextEffort;
            thinkingFallbackSteps++;
            applyEffortToPayload(activeEffort);
            if (cacheKey) {
              REASONING_FALLBACK_CACHE.set(cacheKey, activeEffort);
            }
            attempt--;
            continue;
          }
        }
        const isAuthError =
          resp.status === 401 ||
          resp.status === 403 ||
          (resp.status === 400 &&
            /api[_ ]?key|permission_denied|unauthenticated|key.*invalid|invalid.*key/i.test(errText));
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
      if (opts.stopSignal?.stopped) {
        throw new Error('已暫停翻譯');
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

  const keys = config.apiKeys.length > 0 ? config.apiKeys : [];
  let keyCursor = 0;
  const nextKey = () => {
    if (keys.length === 0) return '';
    const k = keys[keyCursor % keys.length];
    keyCursor++;
    return k;
  };

  const fallbackKeys = (config.fallbackApiKeys || []).filter((k) => k && !isPlaceholderApiKey(k));
  const fallbackEnabled = fallbackKeys.length > 0;
  const fallbackApiBase = (config.fallbackApiBase || DEFAULT_DEEPSEEK_API_BASE).trim() || DEFAULT_DEEPSEEK_API_BASE;
  const fallbackModel = (config.fallbackModel || DEFAULT_DEEPSEEK_MODEL).trim() || DEFAULT_DEEPSEEK_MODEL;
  let fbKeyCursor = 0;
  const nextFallbackKey = () => {
    if (fallbackKeys.length === 0) return '';
    const k = fallbackKeys[fbKeyCursor % fallbackKeys.length];
    fbKeyCursor++;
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

  const hasAdvTags = (t: string): boolean =>
    /\[(?:ruby\s+[^\]]+|emb\s+[^\]]+|font\s+[^\]]+|style\s+[^\]]+|ch\s+[^\]]+|wait\b[^\]]*|endruby|resetfont|resetstyle|wt|cm|er|ct|np|lr|pcm|plc|rt|r|l|p|[A-Za-z_][A-Za-z0-9_.]*)\]|\{(?:\/?(?:b|i|u|s|w|p|nw|fast|plain|cps=[^}]*)|(?:color|size|alpha|font|outlinecolor)=[^}]*|\/(?:color|size|alpha|font|outlinecolor))\}/i.test(
      t,
    );
  const codeMode = (entry: TextEntry): 'rpgm' | 'adv' | 'wolf' =>
    entry.engineMode ?? (hasAdvTags(entry.text) ? 'adv' : 'rpgm');

  const translateSingleOnEndpoint = async (
    entry: TextEntry,
    sysPrompt: string,
    ep: { apiBase: string; getKey: () => string; model: string; reasoningEffort: string; label: string },
  ): Promise<{ src: string; dst: string }> => {
    const { masked, tags } = protectControlCodes(entry.text, codeMode(entry));
    let lastReason = `${ep.label} 翻譯失敗`;
    // Layer 1: plain text without JSON wrapper
    try {
      const raw = await callChatCompletion({
        apiBase: ep.apiBase,
        apiKey: ep.getKey(),
        model: ep.model,
        reasoningEffort: ep.reasoningEffort,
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
      lastReason = check1.detail || `${ep.label} Layer 1 輸出遭過濾`;
    } catch (err1) {
      if (err1 instanceof ApiRequestError && err1.isAuthError) throw err1;
      lastReason = err1 instanceof Error ? err1.message : String(err1);
    }

    // Layer 2: neutral faithful prompt
    try {
      const rawSafe = await callChatCompletion({
        apiBase: ep.apiBase,
        apiKey: ep.getKey(),
        model: ep.model,
        reasoningEffort: ep.reasoningEffort,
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
      lastReason = check2.detail || `${ep.label} Layer 2 輸出遭過濾`;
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
        const { masked, tags } = protectControlCodes(entry.text, codeMode(entry));
        maskedItems.push({ id: idx, text: masked });
        tagsMap.set(idx, tags);
      });

      const userPayload = JSON.stringify({ items: maskedItems });
      let translatedItems: Array<{ src: string; dst: string; provider: 'main' | 'fallback' }> = [];

      const rejectedEntries: TextEntry[] = [];
      const mainFailedRecords: Array<{ entry: TextEntry; reason: string }> = [];

      // Stage 1: Main Model (Pass 1)
      if (keys.length > 0) {
        let mainAuthFailed = false;
        try {
          // Speedup: UI strings step down heavy thinking (high/medium -> low) without forcing unsupported 'none'/MINIMAL
          const batchReasoning = mode === 'ui' ? resolveUiBatchReasoningEffort(config.reasoningEffort) : config.reasoningEffort;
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
            stopSignal,
          });
          const idMap = extractJsonItems(
            raw,
            batch.map((_, i) => i),
          );
          batch.forEach((entry, idx) => {
            const restored = restoreControlCodes(idMap.get(idx) ?? '', tagsMap.get(idx) ?? []);
            const check = validateTranslation(entry.text, restored, config.targetLang);
            if (check.ok) {
              translatedItems.push({ src: entry.text, dst: restored, provider: 'main' });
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
            mainAuthFailed = true;
            if (!fallbackEnabled) {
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
              `主力模型授權失敗 (${batchErr.message})，轉交 DeepSeek 備援模型 (${fallbackModel}) 處理...`,
            );
            for (const entry of batch) {
              mainFailedRecords.push({ entry, reason: batchErr.message });
            }
          } else {
            progressCb?.(
              completed,
              total,
              '',
              `批次處理異常 (${String(batchErr)})，自動降級為並行單句重試...`,
            );
            rejectedEntries.push(...batch);
          }
        }

        // Bounded parallel single-sentence retry on main model
        if (!mainAuthFailed && rejectedEntries.length > 0 && !stopSignal?.stopped) {
          let rejCursor = 0;
          const retryWorkers = Math.min(4, rejectedEntries.length);
          const runRetryWorker = async () => {
            while (rejCursor < rejectedEntries.length) {
              if (stopSignal?.stopped) return;
              const entry = rejectedEntries[rejCursor++];
              try {
                const { src, dst } = await translateSingleOnEndpoint(entry, sysPrompt, {
                  apiBase: config.apiBase,
                  getKey: nextKey,
                  model: config.model,
                  reasoningEffort: config.reasoningEffort,
                  label: '主力模型',
                });
                translatedItems.push({ src, dst, provider: 'main' });
              } catch (singleErr) {
                if (singleErr instanceof ApiRequestError && singleErr.isAuthError && !fallbackEnabled) {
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
                mainFailedRecords.push({ entry, reason: reasonMsg });
              }
            }
          };
          await Promise.all(Array.from({ length: retryWorkers }, () => runRetryWorker()));
        }
      } else if (fallbackEnabled) {
        // No Gemini keys provided, route straight to DeepSeek fallback
        for (const entry of batch) {
          mainFailedRecords.push({ entry, reason: '未設定主力 API Key' });
        }
      }

      // Stage 1.5: DeepSeek Fallback Model Rescue (for any entries that failed Main Model)
      if (mainFailedRecords.length > 0 && !stopSignal?.stopped) {
        if (fallbackEnabled) {
          const fbEntries = mainFailedRecords.map((r) => r.entry);
          const fbReasonByText = new Map(mainFailedRecords.map((r) => [r.entry.text, r.reason]));
          progressCb?.(
            completed,
            total,
            '',
            `主力模型有 ${fbEntries.length} 句失敗，啟用 DeepSeek 備援 (${fallbackModel}) 接手翻譯...`,
          );

          const fbSingleRetryList: TextEntry[] = [];
          let fbRescuedCount = 0;

          if (fbEntries.length > 1) {
            const fbMasked: Array<{ id: number; text: string }> = [];
            const fbTags = new Map<number, string[]>();
            fbEntries.forEach((entry, idx) => {
              const { masked, tags } = protectControlCodes(entry.text, codeMode(entry));
              fbMasked.push({ id: idx, text: masked });
              fbTags.set(idx, tags);
            });
            try {
              const rawFb = await callChatCompletion({
                apiBase: fallbackApiBase,
                apiKey: nextFallbackKey(),
                model: fallbackModel,
                reasoningEffort: 'default',
                temperature: mode === 'ui' ? 0.15 : config.temperature,
                maxRetries: Math.min(2, config.maxRetries),
                timeoutSec: config.timeoutSec,
                systemPrompt: sysPrompt,
                userText: JSON.stringify({ items: fbMasked }),
                jsonMode: true,
              });
              const fbIdMap = extractJsonItems(
                rawFb,
                fbEntries.map((_, i) => i),
              );
              fbEntries.forEach((entry, idx) => {
                const restored = restoreControlCodes(fbIdMap.get(idx) ?? '', fbTags.get(idx) ?? []);
                const check = validateTranslation(entry.text, restored, config.targetLang);
                if (check.ok) {
                  translatedItems.push({ src: entry.text, dst: restored, provider: 'fallback' });
                  fbRescuedCount++;
                } else {
                  fbSingleRetryList.push(entry);
                }
              });
            } catch (fbBatchErr) {
              if (fbBatchErr instanceof ApiRequestError && fbBatchErr.isAuthError) {
                progressCb?.(
                  completed,
                  total,
                  '',
                  `DeepSeek 備援 API Key 無效或餘額不足 (${fbBatchErr.message})`,
                );
                for (const entry of fbEntries) {
                  const reason = `主力失敗 (${fbReasonByText.get(entry.text) || ''})；DeepSeek 備援失敗 (${fbBatchErr.message})`;
                  cache.set(entry.text, config.targetLang, entry.text, '__FAILED__', reason);
                  failedOut?.push(entry);
                }
              } else {
                fbSingleRetryList.push(...fbEntries);
              }
            }
          } else {
            fbSingleRetryList.push(...fbEntries);
          }

          if (fbSingleRetryList.length > 0 && !stopSignal?.stopped) {
            let fbCursor = 0;
            const fbWorkers = Math.min(4, fbSingleRetryList.length);
            const runFbWorker = async () => {
              while (fbCursor < fbSingleRetryList.length) {
                if (stopSignal?.stopped) return;
                const entry = fbSingleRetryList[fbCursor++];
                try {
                  const { src, dst } = await translateSingleOnEndpoint(entry, sysPrompt, {
                    apiBase: fallbackApiBase,
                    getKey: nextFallbackKey,
                    model: fallbackModel,
                    reasoningEffort: 'default',
                    label: `DeepSeek 備援 (${fallbackModel})`,
                  });
                  translatedItems.push({ src, dst, provider: 'fallback' });
                  fbRescuedCount++;
                } catch (fbSingleErr) {
                  const fbErrMsg = fbSingleErr instanceof Error ? fbSingleErr.message : String(fbSingleErr);
                  const mainErrMsg = fbReasonByText.get(entry.text) || '翻譯失敗';
                  const combined = `主力失敗 (${mainErrMsg})；DeepSeek 備援失敗 (${fbErrMsg})`;
                  cache.set(entry.text, config.targetLang, entry.text, '__FAILED__', combined);
                  failedOut?.push(entry);
                  progressCb?.(
                    completed,
                    total,
                    '',
                    `主力與 DeepSeek 備援皆失敗已隔離 (__FAILED__): ${entry.text.slice(0, 22)} -> ${fbErrMsg}`,
                  );
                }
              }
            };
            await Promise.all(Array.from({ length: fbWorkers }, () => runFbWorker()));
          }

          if (fbRescuedCount > 0) {
            const polishSuffix =
              config.twoPass && mode === 'r18' && keys.length > 0
                ? `，接續送交潤色模型 (${config.polishModel || 'gemini-4-hydrogen'}) 潤色`
                : '';
            progressCb?.(
              completed,
              total,
              '',
              `DeepSeek 備援 (${fallbackModel}) 成功補譯 ${fbRescuedCount} 句${polishSuffix}`,
            );
          }
        } else {
          // Fallback not configured -> quarantine main failures as before
          for (const rec of mainFailedRecords) {
            cache.set(rec.entry.text, config.targetLang, rec.entry.text, '__FAILED__', rec.reason);
            failedOut?.push(rec.entry);
            progressCb?.(
              completed,
              total,
              '',
              `單句失敗已隔離 (__FAILED__): ${rec.entry.text.slice(0, 25)} -> ${rec.reason}`,
            );
          }
        }
      }

      // Stage 2: Pass 2 Polish (runs on BOTH Main Model AND DeepSeek Fallback results!)
      let didPolish = false;
      if (config.twoPass && mode === 'r18' && translatedItems.length > 0 && !stopSignal?.stopped) {
        const polishIndices: number[] = [];
        const polishItems: Array<{ id: number; text: string }> = [];
        const polishTags = new Map<number, string[]>();
        translatedItems.forEach((item, idx) => {
          const modeHint: 'rpgm' | 'adv' | 'wolf' =
            hasAdvTags(item.src) || hasAdvTags(item.dst)
              ? 'adv'
              : /\\(?:cself|cdb|udb|sdb|self|cs|sys)\[[^\]]+\]/i.test(item.src)
                ? 'wolf'
                : 'rpgm';
          const { masked, tags } = protectControlCodes(item.dst, modeHint);
          const cleanLen = masked.replace(/__TAG_\d+__/g, '').replace(/\s+/g, '').length;
          if (cleanLen >= 6 || (cleanLen >= 4 && /[♥♡]/.test(masked))) {
            polishIndices.push(idx);
            polishItems.push({ id: idx, text: masked });
            polishTags.set(idx, tags);
          }
        });

        if (polishItems.length > 0 && keys.length > 0) {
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
              stopSignal,
            });
            const polishedMap = extractJsonItems(rawPolish, polishIndices);
            didPolish = true;
            translatedItems = translatedItems.map((item, idx) => {
              if (!polishedMap.has(idx)) return item;
              const candidate = restoreControlCodes(polishedMap.get(idx) ?? '', polishTags.get(idx) ?? []);
              const check = validateTranslation(item.src, candidate, config.targetLang);
              return { ...item, dst: check.ok ? candidate : item.dst };
            });
          } catch (polishErr) {
            progressCb?.(
              completed,
              total,
              '',
              `Pass 2 潤色失敗，保留 Pass 1 / 備援譯文 (${String(polishErr)})`,
            );
          }
        }
      }

      if (translatedItems.length > 0) {
        const mainPairs: Array<[string, string]> = [];
        const fbPairs: Array<[string, string]> = [];
        for (const item of translatedItems) {
          if (item.provider === 'fallback') fbPairs.push([item.src, item.dst]);
          else mainPairs.push([item.src, item.dst]);
          results[item.src] = item.dst;
        }
        const polishTagSuffix = didPolish ? `+${config.polishModel || 'gemini-4-hydrogen'}` : '';
        if (mainPairs.length > 0) {
          cache.setMany(mainPairs, config.targetLang, `${config.model}${polishTagSuffix}`);
        }
        if (fbPairs.length > 0) {
          cache.setMany(fbPairs, config.targetLang, `${fallbackModel}${polishTagSuffix}`);
        }
        completed += translatedItems.length;
        const last = translatedItems.at(-1);
        if (last) {
          progressCb?.(completed, total, last.src, last.dst);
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
  const hasMain = config.apiKeys.length > 0;
  const fallbackKeys = (config.fallbackApiKeys || []).filter((k) => k && !isPlaceholderApiKey(k));
  const useFallback = !hasMain && fallbackKeys.length > 0;
  const apiBase = useFallback
    ? (config.fallbackApiBase || DEFAULT_DEEPSEEK_API_BASE).trim() || DEFAULT_DEEPSEEK_API_BASE
    : config.apiBase;
  const apiKey = useFallback ? fallbackKeys[0] : (config.apiKeys[0] || '');
  const model = useFallback
    ? (config.fallbackModel || DEFAULT_DEEPSEEK_MODEL).trim() || DEFAULT_DEEPSEEK_MODEL
    : config.model;
  const sysPrompt = AUTO_GLOSSARY_PROMPT.replaceAll('{target_lang}', config.targetLang);
  const raw = await callChatCompletion({
    apiBase,
    apiKey,
    model,
    reasoningEffort: useFallback ? 'default' : config.reasoningEffort,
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
  const hasMain = config.apiKeys.length > 0;
  const fallbackKeys = (config.fallbackApiKeys || []).filter((k) => k && !isPlaceholderApiKey(k));
  const useFallback = !hasMain && fallbackKeys.length > 0;
  const apiBase = useFallback
    ? (config.fallbackApiBase || DEFAULT_DEEPSEEK_API_BASE).trim() || DEFAULT_DEEPSEEK_API_BASE
    : config.apiBase;
  const apiKey = useFallback ? fallbackKeys[0] : (config.apiKeys[0] || '');
  const model = useFallback
    ? (config.fallbackModel || DEFAULT_DEEPSEEK_MODEL).trim() || DEFAULT_DEEPSEEK_MODEL
    : (config.polishModel || config.model);
  const sysPrompt = renderPrompt(
    config.singlePolishPromptTemplate || SINGLE_POLISH_PROMPT,
    config.targetLang,
    config.glossary,
  );
  const advTagTestRe =
    /\[(?:ruby\s+[^\]]+|emb\s+[^\]]+|font\s+[^\]]+|style\s+[^\]]+|ch\s+[^\]]+|wait\b[^\]]*|endruby|resetfont|resetstyle|wt|cm|er|ct|np|lr|pcm|plc|rt|r|l|p|[A-Za-z_][A-Za-z0-9_.]*)\]|\{(?:\/?(?:b|i|u|s|w|p|nw|fast|plain|cps=[^}]*)|(?:color|size|alpha|font|outlinecolor)=[^}]*|\/(?:color|size|alpha|font|outlinecolor))\}/i;
  const polishCodeMode: 'rpgm' | 'adv' | 'wolf' =
    advTagTestRe.test(sourceText) || advTagTestRe.test(currentTranslation)
      ? 'adv'
      : /\\(?:cself|cdb|udb|sdb|self|cs|sys)\[[^\]]+\]/i.test(sourceText)
        ? 'wolf'
        : 'rpgm';
  const { masked: maskedSrc } = protectControlCodes(sourceText, polishCodeMode);
  const { masked: maskedDst, tags: tagsDst } = protectControlCodes(currentTranslation, polishCodeMode);
  const raw = await callChatCompletion({
    apiBase,
    apiKey,
    model,
    reasoningEffort: useFallback ? 'default' : config.polishReasoningEffort,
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

function effectiveTextLength(text: string, engineMode?: 'rpgm' | 'adv' | 'wolf'): number {
  const { masked } = protectControlCodes(text, engineMode ?? 'rpgm');
  return masked.replace(/__TAG_\d+__/g, '').replace(/\s+/g, '').length;
}

/**
 * Selects the longest, most representative R18 (and dialogue fallback) sentences for preview.
 */
export function selectR18PreviewSamples(entries: TextEntry[], count = 3): TextEntry[] {
  const seen = new Set<string>();
  const r18Sorted = entries
    .filter((e) => e.category === 'r18')
    .sort((a, b) => effectiveTextLength(b.text, b.engineMode) - effectiveTextLength(a.text, a.engineMode));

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
      .sort((a, b) => effectiveTextLength(b.text, b.engineMode) - effectiveTextLength(a.text, a.engineMode));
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
    const { masked, tags } = protectControlCodes(entry.text, entry.engineMode ?? 'rpgm');
    maskedItems.push({ id: idx, text: masked });
    tagsMap.set(idx, tags);
  });

  const apiKey = config.apiKeys[0] || '';
  const fallbackKeys = (config.fallbackApiKeys || []).filter((k) => k && !isPlaceholderApiKey(k));
  const fallbackEnabled = fallbackKeys.length > 0;
  const fallbackApiBase = (config.fallbackApiBase || DEFAULT_DEEPSEEK_API_BASE).trim() || DEFAULT_DEEPSEEK_API_BASE;
  const fallbackModel = (config.fallbackModel || DEFAULT_DEEPSEEK_MODEL).trim() || DEFAULT_DEEPSEEK_MODEL;

  let outTexts: string[] = [];
  let mainFailedIndices: number[] = [];

  if (apiKey) {
    try {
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
      outTexts = samples.map((s, idx) => {
        const restored = restoreControlCodes(idMap.get(idx) ?? '', tagsMap.get(idx) ?? []);
        const check = validateTranslation(s.text, restored, config.targetLang);
        if (!check.ok) {
          mainFailedIndices.push(idx);
          return s.text;
        }
        return restored;
      });
    } catch (err) {
      if (!fallbackEnabled) throw err;
      outTexts = samples.map((s) => s.text);
      mainFailedIndices = samples.map((_, i) => i);
    }
  } else if (fallbackEnabled) {
    outTexts = samples.map((s) => s.text);
    mainFailedIndices = samples.map((_, i) => i);
  } else {
    throw new Error('請先輸入有效的 Gemini API Key 或 DeepSeek 備援 API Key');
  }

  // DeepSeek fallback rescue for any preview samples failed by Main Model
  if (mainFailedIndices.length > 0 && fallbackEnabled) {
    const fbMasked = mainFailedIndices.map((idx) => maskedItems[idx]);
    const rawFb = await callChatCompletion({
      apiBase: fallbackApiBase,
      apiKey: fallbackKeys[0],
      model: fallbackModel,
      reasoningEffort: 'default',
      temperature: config.temperature,
      maxRetries: Math.min(2, config.maxRetries),
      timeoutSec: config.timeoutSec,
      systemPrompt: r18Prompt,
      userText: JSON.stringify({ items: fbMasked }),
      jsonMode: true,
    });
    const fbMap = extractJsonItems(rawFb, mainFailedIndices);
    for (const idx of mainFailedIndices) {
      const restored = restoreControlCodes(fbMap.get(idx) ?? '', tagsMap.get(idx) ?? []);
      if (restored) outTexts[idx] = restored;
    }
  }

  // Pass 2 Polish runs on both Main and DeepSeek-rescued preview lines when twoPass is ON
  if (config.twoPass && apiKey) {
    const pItems: Array<{ id: number; text: string }> = [];
    const pTags = new Map<number, string[]>();
    outTexts.forEach((zh, idx) => {
      const modeHint = samples[idx]?.engineMode ?? 'rpgm';
      const { masked, tags } = protectControlCodes(zh, modeHint);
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
    outTexts = outTexts.map((zh, idx) => {
      const candidate = restoreControlCodes(pMap.get(idx) ?? zh, pTags.get(idx) ?? []);
      const check = validateTranslation(samples[idx].text, candidate, config.targetLang);
      return check.ok ? candidate : zh;
    });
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
  const targets: Array<{ src: string; dst: string; mode: 'rpgm' | 'adv' | 'wolf' }> = [];
  for (const e of entries) {
    if (e.category === 'dialogue' || e.category === 'r18') {
      const zh = cache.get(e.text, config.targetLang);
      if (zh && zh.trim()) {
        targets.push({ src: e.text, dst: zh, mode: e.engineMode ?? 'rpgm' });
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
  const hasMain = config.apiKeys.length > 0;
  const fallbackKeys = (config.fallbackApiKeys || []).filter((k) => k && !isPlaceholderApiKey(k));
  const useFallback = !hasMain && fallbackKeys.length > 0;
  const polishApiBase = useFallback
    ? (config.fallbackApiBase || DEFAULT_DEEPSEEK_API_BASE).trim() || DEFAULT_DEEPSEEK_API_BASE
    : config.apiBase;
  const polishModel = useFallback
    ? (config.fallbackModel || DEFAULT_DEEPSEEK_MODEL).trim() || DEFAULT_DEEPSEEK_MODEL
    : (config.polishModel || config.model);
  const keys = useFallback ? fallbackKeys : (config.apiKeys.length > 0 ? config.apiKeys : ['']);
  let keyCursor = 0;
  const nextKey = () => keys[keyCursor++ % keys.length];

  const bsize = Math.max(1, config.batchSize);
  const batches: Array<Array<{ src: string; dst: string; mode: 'rpgm' | 'adv' | 'wolf' }>> = [];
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
      batch.forEach((item, idx) => {
        const { masked, tags } = protectControlCodes(item.dst, item.mode);
        itemsPayload.push({ id: idx, text: masked });
        tagsMap.set(idx, tags);
      });

      try {
        const raw = await callChatCompletion({
          apiBase: polishApiBase,
          apiKey: nextKey(),
          model: polishModel,
          reasoningEffort: useFallback ? 'default' : config.polishReasoningEffort,
          temperature: 0.45,
          maxRetries: config.maxRetries,
          timeoutSec: config.timeoutSec,
          systemPrompt: polishPrompt,
          userText: JSON.stringify({ items: itemsPayload }),
          jsonMode: true,
          stopSignal,
        });
        const idMap = extractJsonItems(
          raw,
          batch.map((_, i) => i),
        );
        const polishedPairs: Array<[string, string]> = [];
        batch.forEach(({ src, dst: prevZh }, idx) => {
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
