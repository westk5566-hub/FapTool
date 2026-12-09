/**
 * Gemini model catalog, recommended reasoning_effort, and cost/time estimator.
 */

import { TranslationCache } from './cache';
import { STATIC_UI_DICT } from './prompts';
import type { TextEntry } from './rpgmParser';
import type { TranslatorConfig } from './translator';

export interface ModelSpec {
  model_id: string;
  label: string;
  input_per_1m: number;
  output_per_1m: number;
  recommended_reasoning: string;
  note: string;
  recommended?: boolean;
  discovered?: boolean;
}

export const GEMINI_MODEL_CATALOG: ModelSpec[] = [
  {
    model_id: 'gemini-3.8-flash',
    label: 'gemini-3.8-flash（預設主力 · $0.75 / $3.75）',
    input_per_1m: 0.75,
    output_per_1m: 3.75,
    recommended_reasoning: 'low',
    note: '速度與文筆最平衡，日常主力 Pass 1 首選',
    recommended: true,
  },
  {
    model_id: 'gemini-4-hydrogen',
    label: 'gemini-4-hydrogen（潤色首選 · $1.50 / $7.50）',
    input_per_1m: 1.5,
    output_per_1m: 7.5,
    recommended_reasoning: 'low',
    note: '語氣細膩自然，Pass 2 色氣潤色首選',
    recommended: true,
  },
  {
    model_id: 'gemini-3.1-flash-lite',
    label: 'gemini-3.1-flash-lite（極致省錢 · $0.25 / $1.50）',
    input_per_1m: 0.25,
    output_per_1m: 1.5,
    recommended_reasoning: 'none',
    note: '超大字數初翻或純介面翻譯最省錢',
    recommended: true,
  },
  {
    model_id: 'gemini-3.5-flash-lite',
    label: 'gemini-3.5-flash-lite（經濟平衡 · $0.30 / $2.50）',
    input_per_1m: 0.3,
    output_per_1m: 2.5,
    recommended_reasoning: 'none',
    note: '預算有限時的經濟型翻譯選擇',
    recommended: true,
  },
  {
    model_id: 'gemini-4-neon',
    label: 'gemini-4-neon（旗艦頂級 · $3.00 / $15.00）',
    input_per_1m: 3.0,
    output_per_1m: 15.0,
    recommended_reasoning: 'low',
    note: '追求極致小說級描寫',
    recommended: true,
  },
  {
    model_id: 'gemini-4-carbon',
    label: 'gemini-4-carbon（深度語境 · $3.00 / $15.00）',
    input_per_1m: 3.0,
    output_per_1m: 15.0,
    recommended_reasoning: 'low',
    note: '高難度專有名詞與深層劇情推理',
    recommended: true,
  },
];

export const DEEPSEEK_MODEL_CATALOG: ModelSpec[] = [
  {
    model_id: 'deepseek-chat',
    label: 'deepseek-chat（推薦預設 · DeepSeek V3 通用備援 · $0.28 / $0.42）',
    input_per_1m: 0.28,
    output_per_1m: 0.42,
    recommended_reasoning: 'none',
    note: '主力翻譯失敗時自動接手翻譯，速度快、支援 JSON 模式且極少誤觸拒答，翻完自動送潤色',
    recommended: true,
  },
  {
    model_id: 'deepseek-reasoner',
    label: 'deepseek-reasoner（深度推理 · DeepSeek 思考模式 · $0.28 / $0.42）',
    input_per_1m: 0.28,
    output_per_1m: 0.42,
    recommended_reasoning: 'high',
    note: '附帶深度推理過程，適合複雜長句與難譯語境備援，翻完同樣自動送交潤色模型',
    recommended: true,
  },
];

const MODEL_MAP = new Map<string, ModelSpec>(
  [...GEMINI_MODEL_CATALOG, ...DEEPSEEK_MODEL_CATALOG].map((m) => [m.model_id, m]),
);

const THINKING_MULTIPLIER: Record<string, number> = {
  default: 1.2,
  none: 1.0,
  minimal: 1.05,
  low: 1.15,
  medium: 1.45,
  high: 2.0,
};

export function getModelSpec(modelId: string): ModelSpec {
  const cleanId = modelId.replace(/^models\//i, '').trim();
  return (
    MODEL_MAP.get(cleanId) ?? {
      model_id: cleanId,
      label: `${cleanId}（API 可用模型）`,
      input_per_1m: 1.0,
      output_per_1m: 5.0,
      recommended_reasoning: 'low',
      note: '由 API 偵測到的可用模型（成本以預設費率估算）',
    }
  );
}

const ROLE_RECOMMENDATIONS: Record<'main' | 'polish', Array<{ id: string; tag: string; note?: string }>> = {
  main: [
    { id: 'gemini-3.8-flash', tag: '推薦預設 · 主力平衡' },
    { id: 'gemini-3.1-flash-lite', tag: '推薦省費 · 高速初翻' },
    { id: 'gemini-3.5-flash-lite', tag: '推薦經濟 · 單階段' },
    { id: 'gemini-4-hydrogen', tag: '推薦高質 · 細膩文筆' },
    { id: 'gemini-4-neon', tag: '推薦旗艦 · 小說級' },
  ],
  polish: [
    { id: 'gemini-4-hydrogen', tag: '推薦預設 · 潤色首選' },
    { id: 'gemini-4-neon', tag: '推薦旗艦 · 極致潤色' },
    { id: 'gemini-3.8-flash', tag: '推薦省費 · 快速潤色' },
    { id: 'gemini-4-carbon', tag: '推薦深層 · 語境精修' },
  ],
};

const NON_TEXT_MODEL_RE =
  /(embedding|imagen|veo|lyria|aqa|tts|transcribe|live-translate|-live$|audio|image|robotics|computer-use|decision|genie|bison|gecko|learnlm|vision-only)/i;

export function isUsableTextModelId(rawId: string): boolean {
  const id = rawId.replace(/^models\//i, '').trim();
  if (!id) return false;
  if (NON_TEXT_MODEL_RE.test(id)) return false;
  return true;
}

export interface RoleModelCatalog {
  recommended: ModelSpec[];
  available: ModelSpec[];
  default_model: string;
}

export interface AllRoleCatalogs {
  main: RoleModelCatalog;
  polish: RoleModelCatalog;
  fallback: RoleModelCatalog;
  discovered_count: number;
  all_discovered: string[];
}

export function buildRoleModelCatalogs(discoveredRawIds: string[]): AllRoleCatalogs {
  const cleanDiscovered = Array.from(
    new Set(
      discoveredRawIds
        .map((id) => String(id || '').replace(/^models\//i, '').trim())
        .filter((id) => isUsableTextModelId(id)),
    ),
  ).sort((a, b) => a.localeCompare(b));

  const discoveredSet = new Set(cleanDiscovered);

  const buildForRole = (role: 'main' | 'polish', defaultModel: string): RoleModelCatalog => {
    const recDefs = ROLE_RECOMMENDATIONS[role];
    const recIds = new Set(recDefs.map((r) => r.id));

    const recommended: ModelSpec[] = recDefs.map((r) => {
      const base = getModelSpec(r.id);
      const liveMark = discoveredSet.has(r.id) ? ' ✓' : '';
      return {
        ...base,
        label: `${base.model_id}（${r.tag} · $${base.input_per_1m.toFixed(2)} / $${base.output_per_1m.toFixed(2)}）${liveMark}`,
        recommended: true,
        discovered: discoveredSet.has(r.id),
      };
    });

    const available: ModelSpec[] = cleanDiscovered
      .filter((id) => !recIds.has(id))
      .map((id) => {
        const known = MODEL_MAP.get(id);
        if (known) {
          return {
            ...known,
            label: `${known.model_id}（$${known.input_per_1m.toFixed(2)} / $${known.output_per_1m.toFixed(2)}）`,
            recommended: false,
            discovered: true,
          };
        }
        return {
          model_id: id,
          label: id,
          input_per_1m: 1.0,
          output_per_1m: 5.0,
          recommended_reasoning: 'low',
          note: '由 Gemini API 偵測到的可用模型',
          recommended: false,
          discovered: true,
        };
      });

    return {
      recommended,
      available,
      default_model: defaultModel,
    };
  };

  return {
    main: buildForRole('main', 'gemini-3.8-flash'),
    polish: buildForRole('polish', 'gemini-4-hydrogen'),
    fallback: {
      recommended: DEEPSEEK_MODEL_CATALOG.map((m) => ({ ...m })),
      available: [],
      default_model: 'deepseek-chat',
    },
    discovered_count: cleanDiscovered.length,
    all_discovered: cleanDiscovered,
  };
}

export async function discoverGeminiModels(
  apiBase: string,
  apiKey: string,
): Promise<{ models: string[]; source: string; warning?: string }> {
  const base = (apiBase || 'https://generativelanguage.googleapis.com/v1beta/openai/').replace(/\/+$/, '');
  const key = apiKey.trim();
  if (!key) {
    return { models: [], source: 'catalog_only', warning: '未提供有效的 Gemini API 金鑰' };
  }

  // Attempt 1: OpenAI-compatible GET <apiBase>/models
  const attempts: Array<{ url: string; headers: Record<string, string>; label: string }> = [
    {
      url: base.endsWith('/models') ? base : `${base}/models`,
      headers: { Authorization: `Bearer ${key}`, 'User-Agent': 'aistudio-build' },
      label: 'openai_compat',
    },
  ];

  // Attempt 2: Native Google Generative Language endpoint fallback if base is Google's API
  if (/generativelanguage\.googleapis\.com/i.test(base)) {
    const nativeRoot = base.replace(/\/openai$/i, '');
    attempts.push({
      url: `${nativeRoot}/models?key=${encodeURIComponent(key)}&pageSize=200`,
      headers: { 'User-Agent': 'aistudio-build' },
      label: 'google_native',
    });
  }

  let lastErr = '';
  for (const att of attempts) {
    try {
      const resp = await fetch(att.url, {
        method: 'GET',
        headers: att.headers,
        signal: AbortSignal.timeout(10000),
      });
      if (!resp.ok) {
        const txt = await resp.text();
        lastErr = `HTTP ${resp.status}: ${txt.slice(0, 140)}`;
        continue;
      }
      const data = (await resp.json()) as {
        data?: Array<{ id?: string }>;
        models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
      };
      const ids: string[] = [];
      if (Array.isArray(data?.data)) {
        for (const item of data.data) {
          if (item?.id) ids.push(String(item.id));
        }
      }
      if (Array.isArray(data?.models)) {
        for (const item of data.models) {
          if (!item?.name) continue;
          if (
            Array.isArray(item.supportedGenerationMethods) &&
            !item.supportedGenerationMethods.includes('generateContent')
          ) {
            continue;
          }
          ids.push(String(item.name));
        }
      }
      const filtered = Array.from(
        new Set(ids.map((x) => x.replace(/^models\//i, '').trim()).filter(isUsableTextModelId)),
      );
      if (filtered.length > 0) {
        return { models: filtered, source: att.label };
      }
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    models: [],
    source: 'fallback_catalog',
    warning: lastErr || '無法從 API 端點取得模型清單，已顯示內建推薦清單',
  };
}

export interface CostEstimate {
  total_entries: number;
  cached_count: number;
  pending_count: number;
  est_input_tokens: number;
  est_output_tokens: number;
  est_usd: number;
  est_twd: number;
  est_seconds: number;
  recommended_reasoning: string;
}

export function estimateCostAndTime(
  entries: TextEntry[],
  cache: TranslationCache,
  config: TranslatorConfig,
): CostEstimate {
  const uncached: TextEntry[] = [];
  for (const e of entries) {
    if (cache.get(e.text, config.targetLang) === null && !(e.text in STATIC_UI_DICT)) {
      uncached.push(e);
    }
  }

  const totalEntries = entries.length;
  const pendingCount = uncached.length;
  const cachedCount = totalEntries - pendingCount;
  const spec1 = getModelSpec(config.model);

  if (pendingCount === 0) {
    return {
      total_entries: totalEntries,
      cached_count: cachedCount,
      pending_count: 0,
      est_input_tokens: 0,
      est_output_tokens: 0,
      est_usd: 0.0,
      est_twd: 0.0,
      est_seconds: 0,
      recommended_reasoning: spec1.recommended_reasoning,
    };
  }

  const bsize = Math.max(1, config.batchSize);
  const numBatches = Math.ceil(pendingCount / bsize);
  const totalChars = uncached.reduce((sum, e) => sum + e.text.length, 0);
  const estTextTokens = Math.floor(totalChars * 1.4);
  let estInputTokens = estTextTokens + numBatches * 550;

  const thinkMult = THINKING_MULTIPLIER[config.reasoningEffort] ?? 1.2;
  let estOutputTokens = Math.floor(totalChars * 1.6 * thinkMult);

  let costUsd =
    (estInputTokens / 1_000_000) * spec1.input_per_1m +
    (estOutputTokens / 1_000_000) * spec1.output_per_1m;

  const latencyPerBatch =
    4.5 * (config.reasoningEffort === 'medium' || config.reasoningEffort === 'high' ? 1.5 : 1.0);
  const waves = Math.ceil(numBatches / Math.max(1, config.concurrency));
  let estSeconds = Math.floor(waves * latencyPerBatch);

  if (config.twoPass) {
    const storyEntries = uncached.filter(
      (e) => e.category === 'dialogue' || e.category === 'r18',
    );
    if (storyEntries.length > 0) {
      const storyChars = storyEntries.reduce((sum, e) => sum + e.text.length, 0);
      const p2Batches = Math.ceil(storyEntries.length / bsize);
      const p2In = Math.floor(storyChars * 1.5) + p2Batches * 380;
      const p2Out = Math.floor(
        storyChars * 1.7 * (THINKING_MULTIPLIER[config.polishReasoningEffort] ?? 1.15),
      );
      const spec2 = getModelSpec(config.polishModel);
      costUsd +=
        (p2In / 1_000_000) * spec2.input_per_1m +
        (p2Out / 1_000_000) * spec2.output_per_1m;
      estInputTokens += p2In;
      estOutputTokens += p2Out;
      const p2Waves = Math.ceil(p2Batches / Math.max(1, config.concurrency));
      estSeconds += Math.floor(p2Waves * 5.0);
    }
  }

  return {
    total_entries: totalEntries,
    cached_count: cachedCount,
    pending_count: pendingCount,
    est_input_tokens: estInputTokens,
    est_output_tokens: estOutputTokens,
    est_usd: Number(costUsd.toFixed(4)),
    est_twd: Number((costUsd * 32.0).toFixed(1)),
    est_seconds: Math.max(1, estSeconds),
    recommended_reasoning: spec1.recommended_reasoning,
  };
}
