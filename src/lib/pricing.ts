/**
 * Multi-provider AI model catalog (Gemini, OpenAI, Claude, DeepSeek, Grok, Qwen, OpenRouter, Ollama),
 * provider presets, live model discovery, recommended reasoning_effort, and cost/time estimator.
 */

import { TranslationCache } from './cache';
import { STATIC_UI_DICT } from './prompts';
import type { TextEntry } from './rpgmParser';
import type { TranslatorConfig } from './translator';

export type ProviderId =
  | 'gemini'
  | 'openai'
  | 'anthropic'
  | 'deepseek'
  | 'xai'
  | 'qwen'
  | 'openrouter'
  | 'ollama'
  | 'custom';

export interface ProviderPreset {
  id: ProviderId;
  label: string;
  api_base: string;
  key_placeholder: string;
  default_main_model: string;
  default_polish_model: string;
  default_fallback_model: string;
  requires_key: boolean;
  note: string;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'gemini',
    label: 'Google Gemini',
    api_base: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    key_placeholder: 'AIzaSy...（支援多組換行）',
    default_main_model: 'gemini-3.8-flash',
    default_polish_model: 'gemini-4-hydrogen',
    default_fallback_model: 'gemini-2.5-flash',
    requires_key: true,
    note: 'Google 官方 OpenAI 相容端點，高速低費且支援思考深度',
  },
  {
    id: 'openai',
    label: 'OpenAI (GPT / o4)',
    api_base: 'https://api.openai.com/v1',
    key_placeholder: 'sk-proj-...（支援多組換行）',
    default_main_model: 'gpt-4.1-mini',
    default_polish_model: 'gpt-4.1',
    default_fallback_model: 'gpt-4o-mini',
    requires_key: true,
    note: 'OpenAI 官方 API，支援 GPT-5 / GPT-4.1 / GPT-4o / o4-mini',
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude',
    api_base: 'https://api.anthropic.com/v1',
    key_placeholder: 'sk-ant-...（支援多組換行）',
    default_main_model: 'claude-sonnet-4-5',
    default_polish_model: 'claude-opus-4-1',
    default_fallback_model: 'claude-3-5-haiku-latest',
    requires_key: true,
    note: 'Anthropic 原生 Messages API，長篇文學與細膩潤色表現頂尖',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    api_base: 'https://api.deepseek.com',
    key_placeholder: 'sk-...（支援多組換行）',
    default_main_model: 'deepseek-chat',
    default_polish_model: 'deepseek-chat',
    default_fallback_model: 'deepseek-chat',
    requires_key: true,
    note: '極高性價比、中文自然且極少誤觸拒答，主力與備援皆宜',
  },
  {
    id: 'xai',
    label: 'xAI Grok',
    api_base: 'https://api.x.ai/v1',
    key_placeholder: 'xai-...（支援多組換行）',
    default_main_model: 'grok-3',
    default_polish_model: 'grok-4',
    default_fallback_model: 'grok-3-mini',
    requires_key: true,
    note: 'xAI 官方端點，自由度高、口語與成人劇情還原度極佳',
  },
  {
    id: 'qwen',
    label: 'Alibaba Qwen (通義千問)',
    api_base: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    key_placeholder: 'sk-...（DashScope API Key）',
    default_main_model: 'qwen-plus',
    default_polish_model: 'qwen-max',
    default_fallback_model: 'qwen-turbo',
    requires_key: true,
    note: '阿里雲 DashScope 國際相容端點，中日雙語語感優秀',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter（全廠牌聚合）',
    api_base: 'https://openrouter.ai/api/v1',
    key_placeholder: 'sk-or-v1-...（一組 Key 通吃全廠牌）',
    default_main_model: 'google/gemini-2.5-flash',
    default_polish_model: 'anthropic/claude-sonnet-4-5',
    default_fallback_model: 'deepseek/deepseek-chat-v3-0324',
    requires_key: true,
    note: '單一金鑰即可混用 Gemini / Claude / GPT / DeepSeek / Grok',
  },
  {
    id: 'ollama',
    label: '本機 Ollama（離線免費）',
    api_base: 'http://127.0.0.1:11434/v1',
    key_placeholder: 'ollama（本機免填金鑰，直接偵測模型）',
    default_main_model: 'qwen2.5:14b',
    default_polish_model: 'qwen2.5:14b',
    default_fallback_model: 'gemma3:12b',
    requires_key: false,
    note: '連線本機 Ollama OpenAI 相容端點，無需外部金鑰與費用',
  },
];

export interface ModelSpec {
  model_id: string;
  label: string;
  input_per_1m: number;
  output_per_1m: number;
  recommended_reasoning: string;
  note: string;
  provider?: ProviderId;
  provider_label?: string;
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
    provider: 'gemini',
    provider_label: 'Google Gemini',
    recommended: true,
  },
  {
    model_id: 'gemini-4-hydrogen',
    label: 'gemini-4-hydrogen（潤色首選 · $1.50 / $7.50）',
    input_per_1m: 1.5,
    output_per_1m: 7.5,
    recommended_reasoning: 'low',
    note: '語氣細膩自然，Pass 2 色氣潤色首選',
    provider: 'gemini',
    provider_label: 'Google Gemini',
    recommended: true,
  },
  {
    model_id: 'gemini-3.1-flash-lite',
    label: 'gemini-3.1-flash-lite（極致省錢 · $0.25 / $1.50）',
    input_per_1m: 0.25,
    output_per_1m: 1.5,
    recommended_reasoning: 'none',
    note: '超大字數初翻或純介面翻譯最省錢',
    provider: 'gemini',
    provider_label: 'Google Gemini',
    recommended: true,
  },
  {
    model_id: 'gemini-3.5-flash-lite',
    label: 'gemini-3.5-flash-lite（經濟平衡 · $0.30 / $2.50）',
    input_per_1m: 0.3,
    output_per_1m: 2.5,
    recommended_reasoning: 'none',
    note: '預算有限時的經濟型翻譯選擇',
    provider: 'gemini',
    provider_label: 'Google Gemini',
    recommended: true,
  },
  {
    model_id: 'gemini-4-neon',
    label: 'gemini-4-neon（旗艦頂級 · $3.00 / $15.00）',
    input_per_1m: 3.0,
    output_per_1m: 15.0,
    recommended_reasoning: 'low',
    note: '追求極致小說級描寫',
    provider: 'gemini',
    provider_label: 'Google Gemini',
    recommended: true,
  },
  {
    model_id: 'gemini-4-carbon',
    label: 'gemini-4-carbon（深度語境 · $3.00 / $15.00）',
    input_per_1m: 3.0,
    output_per_1m: 15.0,
    recommended_reasoning: 'low',
    note: '高難度專有名詞與深層劇情推理',
    provider: 'gemini',
    provider_label: 'Google Gemini',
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
    provider: 'deepseek',
    provider_label: 'DeepSeek',
    recommended: true,
  },
  {
    model_id: 'deepseek-reasoner',
    label: 'deepseek-reasoner（深度推理 · DeepSeek 思考模式 · $0.28 / $0.42）',
    input_per_1m: 0.28,
    output_per_1m: 0.42,
    recommended_reasoning: 'high',
    note: '附帶深度推理過程，適合複雜長句與難譯語境備援，翻完同樣自動送交潤色模型',
    provider: 'deepseek',
    provider_label: 'DeepSeek',
    recommended: true,
  },
];

export const EXTRA_POPULAR_MODELS: ModelSpec[] = [
  // Google Gemini 2.5 series
  {
    model_id: 'gemini-2.5-flash',
    label: 'gemini-2.5-flash（高速穩定 · $0.30 / $2.50）',
    input_per_1m: 0.3,
    output_per_1m: 2.5,
    recommended_reasoning: 'low',
    note: 'Google 熱門高性價比主力模型，速度快且支援思考深度',
    provider: 'gemini',
    provider_label: 'Google Gemini',
  },
  {
    model_id: 'gemini-2.5-pro',
    label: 'gemini-2.5-pro（長文旗艦 · $1.25 / $10.00）',
    input_per_1m: 1.25,
    output_per_1m: 10.0,
    recommended_reasoning: 'low',
    note: 'Google 經典旗艦模型，擅長複雜語境與高品質潤色',
    provider: 'gemini',
    provider_label: 'Google Gemini',
  },
  {
    model_id: 'gemini-2.5-flash-lite',
    label: 'gemini-2.5-flash-lite（輕量低價 · $0.10 / $0.40）',
    input_per_1m: 0.1,
    output_per_1m: 0.4,
    recommended_reasoning: 'none',
    note: '超低成本高速模型，適合大量介面與初翻',
    provider: 'gemini',
    provider_label: 'Google Gemini',
  },
  // OpenAI
  {
    model_id: 'gpt-4.1',
    label: 'gpt-4.1（OpenAI 旗艦文筆 · $2.00 / $8.00）',
    input_per_1m: 2.0,
    output_per_1m: 8.0,
    recommended_reasoning: 'none',
    note: 'OpenAI 指令遵循度極高，控制碼保護與潤色表現穩定',
    provider: 'openai',
    provider_label: 'OpenAI',
  },
  {
    model_id: 'gpt-4.1-mini',
    label: 'gpt-4.1-mini（OpenAI 經濟主力 · $0.40 / $1.60）',
    input_per_1m: 0.4,
    output_per_1m: 1.6,
    recommended_reasoning: 'none',
    note: '速度與成本兼顧的 OpenAI 熱門主力模型',
    provider: 'openai',
    provider_label: 'OpenAI',
  },
  {
    model_id: 'gpt-4o',
    label: 'gpt-4o（OpenAI 經典全能 · $2.50 / $10.00）',
    input_per_1m: 2.5,
    output_per_1m: 10.0,
    recommended_reasoning: 'none',
    note: '經典多語系通用旗艦，中文口語自然流暢',
    provider: 'openai',
    provider_label: 'OpenAI',
  },
  {
    model_id: 'gpt-4o-mini',
    label: 'gpt-4o-mini（OpenAI 輕量高速 · $0.15 / $0.60）',
    input_per_1m: 0.15,
    output_per_1m: 0.6,
    recommended_reasoning: 'none',
    note: '低價穩定的日常初翻與備援選項',
    provider: 'openai',
    provider_label: 'OpenAI',
  },
  {
    model_id: 'gpt-5',
    label: 'gpt-5（OpenAI 新世代旗艦 · $1.25 / $10.00）',
    input_per_1m: 1.25,
    output_per_1m: 10.0,
    recommended_reasoning: 'low',
    note: 'OpenAI 新世代旗艦，支援 reasoning_effort 深度推理與精修',
    provider: 'openai',
    provider_label: 'OpenAI',
  },
  {
    model_id: 'gpt-5-mini',
    label: 'gpt-5-mini（OpenAI 新世代經濟 · $0.25 / $2.00）',
    input_per_1m: 0.25,
    output_per_1m: 2.0,
    recommended_reasoning: 'low',
    note: '高性價比新世代推理翻譯模型',
    provider: 'openai',
    provider_label: 'OpenAI',
  },
  {
    model_id: 'o4-mini',
    label: 'o4-mini（OpenAI 輕量推理 · $1.10 / $4.40）',
    input_per_1m: 1.1,
    output_per_1m: 4.4,
    recommended_reasoning: 'low',
    note: '適合疑難日文古語與雙關推理',
    provider: 'openai',
    provider_label: 'OpenAI',
  },
  // Anthropic Claude
  {
    model_id: 'claude-sonnet-4-5',
    label: 'claude-sonnet-4-5（Claude 文筆標竿 · $3.00 / $15.00）',
    input_per_1m: 3.0,
    output_per_1m: 15.0,
    recommended_reasoning: 'none',
    note: '繁體中文文學與劇情張力極佳，極適合主力與 Pass 2 潤色',
    provider: 'anthropic',
    provider_label: 'Anthropic Claude',
  },
  {
    model_id: 'claude-opus-4-1',
    label: 'claude-opus-4-1（Claude 旗艦精修 · $15.00 / $75.00）',
    input_per_1m: 15.0,
    output_per_1m: 75.0,
    recommended_reasoning: 'none',
    note: '頂級小說級描寫與細膩語氣精修首選',
    provider: 'anthropic',
    provider_label: 'Anthropic Claude',
  },
  {
    model_id: 'claude-3-7-sonnet-latest',
    label: 'claude-3-7-sonnet-latest（Claude 經典平衡 · $3.00 / $15.00）',
    input_per_1m: 3.0,
    output_per_1m: 15.0,
    recommended_reasoning: 'none',
    note: '長文本語氣一致度極高，翻譯品質穩定',
    provider: 'anthropic',
    provider_label: 'Anthropic Claude',
  },
  {
    model_id: 'claude-3-5-haiku-latest',
    label: 'claude-3-5-haiku-latest（Claude 高速輕量 · $0.80 / $4.00）',
    input_per_1m: 0.8,
    output_per_1m: 4.0,
    recommended_reasoning: 'none',
    note: '反應極快、成本友善的 Claude 主力/備援選擇',
    provider: 'anthropic',
    provider_label: 'Anthropic Claude',
  },
  // xAI Grok
  {
    model_id: 'grok-4',
    label: 'grok-4（xAI 旗艦 · $3.00 / $15.00）',
    input_per_1m: 3.0,
    output_per_1m: 15.0,
    recommended_reasoning: 'none',
    note: 'xAI 旗艦模型，成人與重口語境自由度高、極少拒答',
    provider: 'xai',
    provider_label: 'xAI Grok',
  },
  {
    model_id: 'grok-3',
    label: 'grok-3（xAI 主力 · $3.00 / $15.00）',
    input_per_1m: 3.0,
    output_per_1m: 15.0,
    recommended_reasoning: 'none',
    note: '口語表現力強，主力或備援翻譯皆表現亮眼',
    provider: 'xai',
    provider_label: 'xAI Grok',
  },
  {
    model_id: 'grok-3-mini',
    label: 'grok-3-mini（xAI 低價高速 · $0.30 / $0.50）',
    input_per_1m: 0.3,
    output_per_1m: 0.5,
    recommended_reasoning: 'low',
    note: '極高性價比且極少誤觸審查，非常適合作為高速主力或備援',
    provider: 'xai',
    provider_label: 'xAI Grok',
  },
  // Alibaba Qwen
  {
    model_id: 'qwen-max',
    label: 'qwen-max（通義旗艦 · $1.60 / $6.40）',
    input_per_1m: 1.6,
    output_per_1m: 6.4,
    recommended_reasoning: 'none',
    note: '日譯中語感自然，適合劇情翻譯與潤色',
    provider: 'qwen',
    provider_label: 'Alibaba Qwen',
  },
  {
    model_id: 'qwen-plus',
    label: 'qwen-plus（通義平衡 · $0.40 / $1.20）',
    input_per_1m: 0.4,
    output_per_1m: 1.2,
    recommended_reasoning: 'none',
    note: '中日翻譯性價比極高的主力選擇',
    provider: 'qwen',
    provider_label: 'Alibaba Qwen',
  },
  {
    model_id: 'qwen-turbo',
    label: 'qwen-turbo（通義高速 · $0.05 / $0.20）',
    input_per_1m: 0.05,
    output_per_1m: 0.2,
    recommended_reasoning: 'none',
    note: '極致低價超高速，適合介面與大批量初翻',
    provider: 'qwen',
    provider_label: 'Alibaba Qwen',
  },
  // OpenRouter cross-provider popular slugs
  {
    model_id: 'google/gemini-2.5-flash',
    label: 'google/gemini-2.5-flash（OpenRouter · $0.30 / $2.50）',
    input_per_1m: 0.3,
    output_per_1m: 2.5,
    recommended_reasoning: 'low',
    note: '透過 OpenRouter 呼叫 Gemini 2.5 Flash',
    provider: 'openrouter',
    provider_label: 'OpenRouter',
  },
  {
    model_id: 'anthropic/claude-sonnet-4-5',
    label: 'anthropic/claude-sonnet-4-5（OpenRouter · $3.00 / $15.00）',
    input_per_1m: 3.0,
    output_per_1m: 15.0,
    recommended_reasoning: 'none',
    note: '透過 OpenRouter 呼叫 Claude Sonnet 4.5（適合精修潤色）',
    provider: 'openrouter',
    provider_label: 'OpenRouter',
  },
  {
    model_id: 'openai/gpt-4.1',
    label: 'openai/gpt-4.1（OpenRouter · $2.00 / $8.00）',
    input_per_1m: 2.0,
    output_per_1m: 8.0,
    recommended_reasoning: 'none',
    note: '透過 OpenRouter 呼叫 OpenAI GPT-4.1',
    provider: 'openrouter',
    provider_label: 'OpenRouter',
  },
  {
    model_id: 'deepseek/deepseek-chat-v3-0324',
    label: 'deepseek/deepseek-chat-v3-0324（OpenRouter · $0.28 / $0.42）',
    input_per_1m: 0.28,
    output_per_1m: 0.42,
    recommended_reasoning: 'none',
    note: '透過 OpenRouter 呼叫 DeepSeek V3（高性價比主力／備援）',
    provider: 'openrouter',
    provider_label: 'OpenRouter',
  },
  {
    model_id: 'x-ai/grok-4',
    label: 'x-ai/grok-4（OpenRouter · $3.00 / $15.00）',
    input_per_1m: 3.0,
    output_per_1m: 15.0,
    recommended_reasoning: 'none',
    note: '透過 OpenRouter 呼叫 xAI Grok 4',
    provider: 'openrouter',
    provider_label: 'OpenRouter',
  },
];

export const POPULAR_AI_MODELS: ModelSpec[] = [
  ...GEMINI_MODEL_CATALOG,
  ...DEEPSEEK_MODEL_CATALOG,
  ...EXTRA_POPULAR_MODELS,
];

const MODEL_MAP = new Map<string, ModelSpec>(
  POPULAR_AI_MODELS.map((m) => [m.model_id, m]),
);

const THINKING_MULTIPLIER: Record<string, number> = {
  default: 1.2,
  none: 1.0,
  minimal: 1.05,
  low: 1.15,
  medium: 1.45,
  high: 2.0,
};

export function inferModelProvider(modelId: string): { id: ProviderId; label: string } {
  const id = modelId.replace(/^models\//i, '').trim().toLowerCase();
  if (id.includes('/')) {
    return { id: 'openrouter', label: 'OpenRouter' };
  }
  if (id.startsWith('gemini')) return { id: 'gemini', label: 'Google Gemini' };
  if (/^(gpt-|o1|o3|o4|chatgpt-)/.test(id)) return { id: 'openai', label: 'OpenAI' };
  if (id.startsWith('claude')) return { id: 'anthropic', label: 'Anthropic Claude' };
  if (id.startsWith('deepseek')) return { id: 'deepseek', label: 'DeepSeek' };
  if (id.startsWith('grok')) return { id: 'xai', label: 'xAI Grok' };
  if (id.startsWith('qwen')) return { id: 'qwen', label: 'Alibaba Qwen' };
  return { id: 'custom', label: '其他 / 自訂模型' };
}

export function getModelSpec(modelId: string): ModelSpec {
  const cleanId = modelId.replace(/^models\//i, '').trim();
  const exact = MODEL_MAP.get(cleanId);
  if (exact) return exact;

  // Fallback: resolve OpenRouter-style "provider/model" slugs against base model pricing
  if (cleanId.includes('/')) {
    const bare = cleanId.split('/').slice(1).join('/');
    const bareMatch = MODEL_MAP.get(bare);
    if (bareMatch) {
      return {
        ...bareMatch,
        model_id: cleanId,
        label: `${cleanId}（OpenRouter · $${bareMatch.input_per_1m.toFixed(2)} / $${bareMatch.output_per_1m.toFixed(2)}）`,
        provider: 'openrouter',
        provider_label: 'OpenRouter',
      };
    }
  }

  const prov = inferModelProvider(cleanId);
  return {
    model_id: cleanId,
    label: `${cleanId}（API 可用模型）`,
    input_per_1m: 1.0,
    output_per_1m: 5.0,
    recommended_reasoning: prov.id === 'gemini' ? 'low' : 'none',
    note: '由 API 偵測或手動指定的可用模型（成本以預設費率估算）',
    provider: prov.id,
    provider_label: prov.label,
  };
}

const ROLE_RECOMMENDATIONS: Record<
  'main' | 'polish' | 'fallback',
  Array<{ id: string; tag: string; note?: string }>
> = {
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
  fallback: [
    { id: 'deepseek-chat', tag: '推薦預設 · DeepSeek V3 通用備援' },
    { id: 'deepseek-reasoner', tag: '深度推理 · DeepSeek 思考模式' },
    { id: 'grok-3-mini', tag: '低價少拒答 · xAI 備援' },
    { id: 'gpt-4o-mini', tag: '穩定經濟 · OpenAI 備援' },
    { id: 'claude-3-5-haiku-latest', tag: '高速自然 · Claude 備援' },
  ],
};

const NON_TEXT_MODEL_RE =
  /(embedding|imagen|veo|lyria|aqa|tts|transcribe|whisper|dall-e|moderation|realtime|live-translate|-live$|audio|image|robotics|computer-use|decision|genie|bison|gecko|learnlm|vision-only)/i;

export function isUsableTextModelId(rawId: string): boolean {
  const id = rawId.replace(/^models\//i, '').trim();
  if (!id) return false;
  if (NON_TEXT_MODEL_RE.test(id)) return false;
  return true;
}

export interface RoleModelCatalog {
  recommended: ModelSpec[];
  popular: ModelSpec[];
  available: ModelSpec[];
  default_model: string;
}

export interface AllRoleCatalogs {
  main: RoleModelCatalog;
  polish: RoleModelCatalog;
  fallback: RoleModelCatalog;
  discovered_count: number;
  all_discovered: string[];
  provider_presets: ProviderPreset[];
}

export interface BuildCatalogOptions {
  polishDiscoveredIds?: string[];
  fallbackDiscoveredIds?: string[];
}

function normalizeDiscoveredList(rawIds: string[]): string[] {
  return Array.from(
    new Set(
      rawIds
        .map((id) => String(id || '').replace(/^models\//i, '').trim())
        .filter((id) => isUsableTextModelId(id)),
    ),
  ).sort((a, b) => a.localeCompare(b));
}

export function buildRoleModelCatalogs(
  discoveredRawIds: string[],
  options?: BuildCatalogOptions,
): AllRoleCatalogs {
  const cleanDiscovered = normalizeDiscoveredList(discoveredRawIds);
  const polishDiscovered = options?.polishDiscoveredIds
    ? normalizeDiscoveredList(options.polishDiscoveredIds)
    : cleanDiscovered;
  const fallbackDiscovered = options?.fallbackDiscoveredIds
    ? normalizeDiscoveredList(options.fallbackDiscoveredIds)
    : [];

  const buildForRole = (
    role: 'main' | 'polish' | 'fallback',
    defaultModel: string,
    roleDiscovered: string[],
  ): RoleModelCatalog => {
    const recDefs = ROLE_RECOMMENDATIONS[role];
    const recIds = new Set(recDefs.map((r) => r.id));
    const discoveredSet = new Set(roleDiscovered);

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

    const available: ModelSpec[] = roleDiscovered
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
        const prov = inferModelProvider(id);
        return {
          model_id: id,
          label: id,
          input_per_1m: 1.0,
          output_per_1m: 5.0,
          recommended_reasoning: prov.id === 'gemini' ? 'low' : 'none',
          note: '由 API 端點即時偵測到的可用模型',
          provider: prov.id,
          provider_label: prov.label,
          recommended: false,
          discovered: true,
        };
      });

    const popular: ModelSpec[] = POPULAR_AI_MODELS.filter(
      (m) => !recIds.has(m.model_id) && !discoveredSet.has(m.model_id),
    ).map((m) => ({
      ...m,
      recommended: false,
      discovered: false,
    }));

    return {
      recommended,
      popular,
      available,
      default_model: defaultModel,
    };
  };

  return {
    main: buildForRole('main', 'gemini-3.8-flash', cleanDiscovered),
    polish: buildForRole('polish', 'gemini-4-hydrogen', polishDiscovered),
    fallback: buildForRole('fallback', 'deepseek-chat', fallbackDiscovered),
    discovered_count: cleanDiscovered.length,
    all_discovered: cleanDiscovered,
    provider_presets: PROVIDER_PRESETS,
  };
}

export async function discoverProviderModels(
  apiBase: string,
  apiKey: string,
): Promise<{ models: string[]; source: string; warning?: string }> {
  const base = (apiBase || 'https://generativelanguage.googleapis.com/v1beta/openai/').replace(/\/+$/, '');
  const key = apiKey.trim();
  const isOllama = /(?:localhost|127\.0\.0\.1):11434/i.test(base);
  const isAnthropic = /anthropic\.com/i.test(base);

  if (!key && !isOllama) {
    return { models: [], source: 'catalog_only', warning: '未提供有效的 API 金鑰' };
  }

  const attempts: Array<{ url: string; headers: Record<string, string>; label: string }> = [];

  if (isAnthropic) {
    const modelsUrl = base.endsWith('/models')
      ? base
      : /\/v1$/i.test(base)
        ? `${base}/models`
        : `${base}/v1/models`;
    attempts.push({
      url: modelsUrl,
      headers: {
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'User-Agent': 'aistudio-build',
      },
      label: 'anthropic_native',
    });
  } else {
    // Attempt 1: OpenAI-compatible GET <apiBase>/models
    const headers: Record<string, string> = { 'User-Agent': 'aistudio-build' };
    if (key) headers.Authorization = `Bearer ${key}`;
    if (/openrouter\.ai/i.test(base)) {
      headers['HTTP-Referer'] = 'https://faptool.local';
      headers['X-Title'] = 'FapTool';
    }
    attempts.push({
      url: base.endsWith('/models') ? base : `${base}/models`,
      headers,
      label: 'openai_compat',
    });

    // Attempt 2: Native Google Generative Language endpoint fallback if base is Google's API
    if (/generativelanguage\.googleapis\.com/i.test(base) && key) {
      const nativeRoot = base.replace(/\/openai$/i, '');
      attempts.push({
        url: `${nativeRoot}/models?key=${encodeURIComponent(key)}&pageSize=200`,
        headers: { 'User-Agent': 'aistudio-build' },
        label: 'google_native',
      });
    }

    // Attempt 3: Native Ollama /api/tags fallback
    if (isOllama) {
      const ollamaRoot = base.replace(/\/v1$/i, '');
      attempts.push({
        url: `${ollamaRoot}/api/tags`,
        headers: { 'User-Agent': 'aistudio-build' },
        label: 'ollama_native',
      });
    }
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
        models?: Array<{ name?: string; model?: string; supportedGenerationMethods?: string[] }>;
      };
      const ids: string[] = [];
      if (Array.isArray(data?.data)) {
        for (const item of data.data) {
          if (item?.id) ids.push(String(item.id));
        }
      }
      if (Array.isArray(data?.models)) {
        for (const item of data.models) {
          const name = item?.name || item?.model;
          if (!name) continue;
          if (
            Array.isArray(item.supportedGenerationMethods) &&
            !item.supportedGenerationMethods.includes('generateContent')
          ) {
            continue;
          }
          ids.push(String(name));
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
    warning: lastErr || '無法從 API 端點取得模型清單，已顯示內建熱門與推薦清單',
  };
}

export const discoverGeminiModels = discoverProviderModels;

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
