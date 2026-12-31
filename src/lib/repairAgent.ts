/**
 * Local AI Repair Agent Orchestrator & Diagnostic Incident Queue.
 *
 * Powers multi-turn read-only codebase/cache investigation across all FapTool-supported
 * providers (Google Gemini, OpenAI, Anthropic Claude, DeepSeek Reasoner, Grok, Qwen,
 * OpenRouter, and local Ollama), followed by deterministic syntax validation and
 * automatic 1-turn self-correction before presenting a human-approved RepairProposal.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { TranslationCache } from './cache';
import type { AppConfig } from './configManager';
import { detectEngine } from './library';
import { loadAgentRuntimeDict } from './menuHookPlugin';
import {
  listEditableGameFiles,
  readConfinedFileLines,
  type RepairHunk,
  type RepairProposal,
  runStaticIssuePreScan,
  searchInGameFiles,
  type StaticPreScanReport,
  validateRepairProposal,
} from './repairSandbox';
import { inspectRpgmGameDiagnostics } from './rpgmExtraDocs';
import { detectRpgmEngine, findDataDir } from './rpgmParser';
import {
  callAgentCompletion,
  DEFAULT_DEEPSEEK_API_BASE,
  DEFAULT_DEEPSEEK_MODEL,
  isDeepSeekEndpoint,
  isLocalOllamaEndpoint,
  type StopSignal,
  type TranslatorConfig,
} from './translator';

export type IncidentSource = 'play_shell_local' | 'play_shell_remote' | 'workbench';
export type IncidentStatus = 'pending' | 'diagnosed' | 'applied' | 'dismissed';

export interface RepairIncident {
  id: string;
  created_at: string;
  updated_at: string;
  source: IncidentSource;
  game_id: string;
  game_title: string;
  game_dir: string;
  error_title: string;
  error_report: string;
  untranslated_samples: string[];
  status: IncidentStatus;
  last_proposal_id?: string;
}

export interface AgentTraceStep {
  step_index: number;
  kind: 'prescan' | 'thinking' | 'tool_call' | 'tool_result' | 'validation' | 'done' | 'error';
  title: string;
  detail?: string;
  timestamp: string;
}

export interface ResolvedAgentEndpoint {
  apiBase: string;
  apiKeys: string[];
  model: string;
  reasoningEffort: string;
  keySourceLabel: string;
  fallback?: {
    apiBase: string;
    apiKeys: string[];
    model: string;
  };
}

export type AgentCompletionCaller = (opts: {
  apiBase: string;
  apiKeys: string[];
  model: string;
  reasoningEffort: string;
  systemPrompt: string;
  userText: string;
  stopSignal?: StopSignal;
}) => Promise<string>;

// ============================================================================
// Persistent Diagnostic Incident Store (<dataDir>/repair_incidents.json)
// ============================================================================

export class RepairIncidentStore {
  private readonly filePath: string;
  private items: RepairIncident[] = [];

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
    this.load();
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (Array.isArray(parsed)) {
        this.items = parsed.filter((x) => x && typeof x.id === 'string');
      }
    } catch {
      this.items = [];
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(this.items.slice(0, 50), null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch {
      // ignore read-only fs errors
    }
  }

  private static normalizeDirKey(dir: string): string {
    const resolved = path.resolve(String(dir || ''));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  createIncident(input: {
    source: IncidentSource;
    game_id: string;
    game_title: string;
    game_dir: string;
    error_title: string;
    error_report: string;
    untranslated_samples?: string[];
  }): RepairIncident {
    const now = new Date().toISOString();
    const resolvedGameDir = path.resolve(String(input.game_dir || ''));
    const normGameDirKey = RepairIncidentStore.normalizeDirKey(resolvedGameDir);
    const samples = Array.isArray(input.untranslated_samples)
      ? input.untranslated_samples
          .map((s) => String(s || '').trim().slice(0, 220))
          .filter(Boolean)
          .slice(0, 40)
      : [];
    const errorTitle = String(input.error_title || '遊戲執行期診斷回報').trim().slice(0, 180);
    const errorReport = String(input.error_report || '').trim().slice(0, 16_000);

    // Deduplicate identical pending incident for the same game within the last 60 seconds
    const existing = this.items.find(
      (it) =>
        it.status === 'pending' &&
        RepairIncidentStore.normalizeDirKey(it.game_dir) === normGameDirKey &&
        it.error_title === errorTitle &&
        Date.now() - Date.parse(it.updated_at) < 60_000,
    );
    if (existing) {
      existing.updated_at = now;
      if (errorReport.length >= existing.error_report.length) {
        existing.error_report = errorReport;
      }
      if (samples.length > 0) {
        existing.untranslated_samples = Array.from(
          new Set([...existing.untranslated_samples, ...samples]),
        ).slice(0, 40);
      }
      this.save();
      return { ...existing };
    }

    const record: RepairIncident = {
      id: `inc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      created_at: now,
      updated_at: now,
      source: input.source,
      game_id: String(input.game_id || '').trim().slice(0, 64),
      game_title: String(input.game_title || '未命名遊戲').trim().slice(0, 120),
      game_dir: resolvedGameDir,
      error_title: errorTitle,
      error_report: errorReport,
      untranslated_samples: samples,
      status: 'pending',
    };
    this.items = [record, ...this.items].slice(0, 50);
    this.save();
    return { ...record };
  }

  listIncidents(gameDirFilter?: string): RepairIncident[] {
    const normFilter = gameDirFilter ? RepairIncidentStore.normalizeDirKey(gameDirFilter) : '';
    return this.items
      .filter(
        (it) =>
          it.status !== 'dismissed' &&
          (!normFilter || RepairIncidentStore.normalizeDirKey(it.game_dir) === normFilter),
      )
      .map((it) => ({ ...it }));
  }

  countPending(gameDirFilter?: string): number {
    const normFilter = gameDirFilter ? RepairIncidentStore.normalizeDirKey(gameDirFilter) : '';
    return this.items.filter(
      (it) =>
        it.status === 'pending' &&
        (!normFilter || RepairIncidentStore.normalizeDirKey(it.game_dir) === normFilter),
    ).length;
  }

  getIncident(id: string): RepairIncident | null {
    const hit = this.items.find((it) => it.id === id);
    return hit ? { ...hit } : null;
  }

  updateStatus(id: string, status: IncidentStatus, proposalId?: string): RepairIncident | null {
    const hit = this.items.find((it) => it.id === id);
    if (!hit) return null;
    hit.status = status;
    hit.updated_at = new Date().toISOString();
    if (proposalId) {
      hit.last_proposal_id = proposalId;
    }
    this.save();
    return { ...hit };
  }
}

// ============================================================================
// Shared Key Pool & High-Reasoning Model Resolver
// ============================================================================

export function resolveAgentEndpoint(
  cfg: Partial<AppConfig>,
  tCfg: TranslatorConfig,
): ResolvedAgentEndpoint {
  const explicitModel = String(cfg.agent_model || '').trim();
  const effort = String(cfg.agent_reasoning_effort || 'high').trim() || 'high';

  const hasMain = tCfg.apiKeys.length > 0 || isLocalOllamaEndpoint(tCfg.apiBase);
  const polishBase = (tCfg.polishApiBase || '').trim() || tCfg.apiBase;
  const polishKeys =
    tCfg.polishApiKeys && tCfg.polishApiKeys.length > 0 ? tCfg.polishApiKeys : tCfg.apiKeys;
  const hasPolish = polishKeys.length > 0 || isLocalOllamaEndpoint(polishBase);

  const fbBase = (tCfg.fallbackApiBase || DEFAULT_DEEPSEEK_API_BASE).trim();
  const fbKeys = tCfg.fallbackApiKeys || [];
  const hasFallback = fbKeys.length > 0 || isLocalOllamaEndpoint(fbBase);

  const fallbackBlock = hasFallback
    ? {
        apiBase: fbBase,
        apiKeys: fbKeys,
        model: tCfg.fallbackModel || DEFAULT_DEEPSEEK_MODEL,
      }
    : undefined;

  // 1. If user explicitly picked a DeepSeek model and fallback keys are configured for DeepSeek
  if (explicitModel && /^deepseek-/i.test(explicitModel) && hasFallback && isDeepSeekEndpoint(fbBase, explicitModel)) {
    return {
      apiBase: fbBase,
      apiKeys: fbKeys,
      model: explicitModel,
      reasoningEffort: effort,
      keySourceLabel: '共用備援金鑰池',
    };
  }

  // 2. If user explicitly picked a model matching independent Polish API (e.g. Claude / OpenAI polish endpoint)
  if (
    explicitModel &&
    tCfg.polishApiBase &&
    tCfg.polishApiKeys &&
    tCfg.polishApiKeys.length > 0 &&
    ((/^claude-/i.test(explicitModel) && /anthropic/i.test(tCfg.polishApiBase)) ||
      (/^(?:gpt-|o1|o3|o4)/i.test(explicitModel) && /openai\.com/i.test(tCfg.polishApiBase)) ||
      explicitModel === tCfg.polishModel)
  ) {
    return {
      apiBase: polishBase,
      apiKeys: polishKeys,
      model: explicitModel,
      reasoningEffort: effort,
      keySourceLabel: '共用獨立潤色金鑰池',
      fallback: fallbackBlock,
    };
  }

  // 3. Auto model selection (or explicit model on main/polish shared key pool)
  if (!explicitModel) {
    if (hasPolish && tCfg.polishModel) {
      return {
        apiBase: polishBase,
        apiKeys: polishKeys,
        model: tCfg.polishModel,
        reasoningEffort: effort,
        keySourceLabel:
          tCfg.polishApiKeys && tCfg.polishApiKeys.length > 0 ? '共用獨立潤色金鑰池' : '共用主力金鑰池（潤色高推理模型）',
        fallback: fallbackBlock,
      };
    }
    if (hasMain) {
      return {
        apiBase: tCfg.apiBase,
        apiKeys: tCfg.apiKeys,
        model: tCfg.model,
        reasoningEffort: effort,
        keySourceLabel: '共用主力金鑰池',
        fallback: fallbackBlock,
      };
    }
    if (hasFallback) {
      return {
        apiBase: fbBase,
        apiKeys: fbKeys,
        model: tCfg.fallbackModel || DEFAULT_DEEPSEEK_MODEL,
        reasoningEffort: effort,
        keySourceLabel: '共用備援金鑰池',
      };
    }
  }

  // 4. Explicit model using Main API (or Polish/Fallback if Main is unconfigured)
  if (hasMain) {
    return {
      apiBase: tCfg.apiBase,
      apiKeys: tCfg.apiKeys,
      model: explicitModel || tCfg.model,
      reasoningEffort: effort,
      keySourceLabel: '共用主力金鑰池',
      fallback: fallbackBlock,
    };
  }
  if (hasPolish) {
    return {
      apiBase: polishBase,
      apiKeys: polishKeys,
      model: explicitModel || tCfg.polishModel,
      reasoningEffort: effort,
      keySourceLabel: '共用獨立潤色金鑰池',
      fallback: fallbackBlock,
    };
  }
  if (hasFallback) {
    return {
      apiBase: fbBase,
      apiKeys: fbKeys,
      model: explicitModel || tCfg.fallbackModel || DEFAULT_DEEPSEEK_MODEL,
      reasoningEffort: effort,
      keySourceLabel: '共用備援金鑰池',
    };
  }

  return {
    apiBase: tCfg.apiBase,
    apiKeys: [],
    model: explicitModel || tCfg.polishModel || tCfg.model,
    reasoningEffort: effort,
    keySourceLabel: '尚未設定金鑰',
  };
}

// ============================================================================
// Structured JSON Action Parser (handles `<think>...</think>` & Markdown fences)
// ============================================================================

interface AgentToolCallSpec {
  tool: string;
  args?: Record<string, unknown>;
}

interface ParsedAgentDecision {
  thought_summary: string;
  action: 'call_tools' | 'propose_repair';
  tool_calls?: AgentToolCallSpec[];
  root_cause?: string;
  summary?: string;
  severity?: 'high' | 'medium' | 'low';
  hunks?: RepairHunk[];
}

export function parseAgentJsonDecision(rawOutput: string): ParsedAgentDecision {
  // Strip `<think>...</think>` reasoning prefixes emitted by DeepSeek R1 / QwQ / local Ollama models
  let cleaned = String(rawOutput || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();

  const fenceMatch = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(cleaned);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (firstErr) {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    } else {
      throw firstErr;
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('AI 回傳內容不是有效的 JSON 物件');
  }
  const obj = parsed as Record<string, unknown>;
  const thought = String(obj.thought_summary || obj.thought || '').trim();
  const actionRaw = String(obj.action || '').trim();

  if (actionRaw === 'call_tools' || (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0 && !Array.isArray(obj.hunks))) {
    const rawCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
    const calls: AgentToolCallSpec[] = rawCalls
      .filter((c) => c && typeof c === 'object' && typeof (c as { tool?: unknown }).tool === 'string')
      .slice(0, 4)
      .map((c) => {
        const rec = c as { tool: string; args?: unknown };
        return {
          tool: rec.tool.trim(),
          args: rec.args && typeof rec.args === 'object' && !Array.isArray(rec.args) ? (rec.args as Record<string, unknown>) : {},
        };
      });
    return {
      thought_summary: thought || '正在調閱遊戲檔案與快取結構...',
      action: 'call_tools',
      tool_calls: calls,
    };
  }

  const rawHunks = Array.isArray(obj.hunks) ? obj.hunks : [];
  const hunks: RepairHunk[] = rawHunks
    .filter((h) => h && typeof h === 'object' && typeof (h as { type?: unknown }).type === 'string')
    .slice(0, 12)
    .map((h, i) => {
      const rec = h as Record<string, unknown>;
      return {
        id: String(rec.id || `hunk_${i + 1}`),
        type: String(rec.type) as RepairHunk['type'],
        description: String(rec.description || `修復項目 #${i + 1}`),
        ...(typeof rec.target_file === 'string' ? { target_file: rec.target_file } : {}),
        ...(typeof rec.search_block === 'string' ? { search_block: rec.search_block } : {}),
        ...(typeof rec.replace_block === 'string' ? { replace_block: rec.replace_block } : {}),
        ...(Array.isArray(rec.entries) ? { entries: rec.entries as RepairHunk['entries'] } : {}),
        ...(rec.dict_entries && typeof rec.dict_entries === 'object' && !Array.isArray(rec.dict_entries)
          ? { dict_entries: rec.dict_entries as Record<string, string> }
          : {}),
        ...(typeof rec.repatch_after === 'boolean' ? { repatch_after: rec.repatch_after } : {}),
      };
    });

  const sevRaw = String(obj.severity || 'medium').toLowerCase();
  const severity: 'high' | 'medium' | 'low' =
    sevRaw === 'high' || sevRaw === 'low' ? sevRaw : 'medium';

  return {
    thought_summary: thought || '已完成根因定位與修復方案擬定',
    action: 'propose_repair',
    root_cause: String(obj.root_cause || thought || '已完成問題診斷').trim(),
    summary: String(obj.summary || 'AI 自動診斷修復方案').trim(),
    severity,
    hunks,
  };
}

// ============================================================================
// Read-Only Tool Executor
// ============================================================================

function executeReadOnlyAgentTool(
  call: AgentToolCallSpec,
  env: {
    gameDir: string;
    cache: TranslationCache;
    targetLang: string;
    appVersion?: string;
  },
): { summaryTitle: string; outputJson: string } {
  const args = call.args || {};
  switch (call.tool) {
    case 'get_game_overview': {
      const engine = detectEngine(env.gameDir);
      const rpgm = detectRpgmEngine(env.gameDir);
      let rpgmDiag: unknown = null;
      if (rpgm !== 'Unknown') {
        try {
          const webRoot = path.dirname(findDataDir(env.gameDir));
          rpgmDiag = inspectRpgmGameDiagnostics(webRoot, env.appVersion || '3.0.17');
        } catch {
          rpgmDiag = null;
        }
      }
      const cacheMap = env.cache.getAllMap(env.targetLang);
      const runtimeDict = loadAgentRuntimeDict(env.gameDir);
      return {
        summaryTitle: `檢視遊戲架構概況 (${engine})`,
        outputJson: JSON.stringify({
          engine,
          rpgm_sub_engine: rpgm,
          cached_translation_count: Object.keys(cacheMap).length,
          agent_runtime_dict_count: Object.keys(runtimeDict).length,
          rpgm_diagnostics: rpgmDiag,
        }),
      };
    }

    case 'list_game_files': {
      const filter = String(args.filter || '').trim().toLowerCase();
      let files = listEditableGameFiles(env.gameDir, 250);
      if (filter) {
        files = files.filter((f) => f.rel_path.toLowerCase().includes(filter));
      }
      return {
        summaryTitle: `列出遊戲文字與外掛檔案${filter ? ` (篩選: ${filter})` : ''} · 共 ${files.length} 檔`,
        outputJson: JSON.stringify(files.slice(0, 120)),
      };
    }

    case 'search_in_game': {
      const query = String(args.query || '').trim();
      const subPathFilter = String(args.sub_path || '').trim();
      const isRegex = Boolean(args.is_regex);
      const hits = searchInGameFiles(env.gameDir, query, {
        subPathFilter,
        isRegex,
        maxMatches: 25,
      });
      return {
        summaryTitle: `搜尋遊戲檔案關鍵字「${query.slice(0, 32)}」· 找到 ${hits.length} 處`,
        outputJson: JSON.stringify(hits),
      };
    }

    case 'read_file_lines': {
      const relPath = String(args.file || args.rel_path || '').trim();
      const startLine = Number(args.start_line || 1);
      const endLine = Number(args.end_line || startLine + 80);
      const compareBackup = args.compare_with_backup !== false;
      const res = readConfinedFileLines(env.gameDir, relPath, startLine, endLine, compareBackup);
      return {
        summaryTitle: `讀取 ${res.rel_path} (第 ${res.start_line}–${res.end_line} 行${res.backup_exists && compareBackup ? ' · 含原檔對照' : ''})`,
        outputJson: JSON.stringify(res),
      };
    }

    case 'query_translation_cache': {
      const keyword = String(args.keyword || '').trim();
      const onlyFailed = Boolean(args.only_failed);
      const results = env.cache.search(env.targetLang, keyword, 25, onlyFailed);
      return {
        summaryTitle: `查詢翻譯快取${keyword ? `「${keyword.slice(0, 28)}」` : onlyFailed ? '（僅失敗／異常項）' : ''} · 回傳 ${results.length} 筆`,
        outputJson: JSON.stringify(results),
      };
    }

    default:
      return {
        summaryTitle: `未知的探勘工具 (${call.tool})`,
        outputJson: JSON.stringify({
          error: `不支援的工具名稱 ${call.tool}，僅可使用 get_game_overview, list_game_files, search_in_game, read_file_lines, query_translation_cache`,
        }),
      };
  }
}

// ============================================================================
// System Prompt & Multi-Turn Investigation Loop
// ============================================================================

const AGENT_SYSTEM_PROMPT = `你是 FapTool 本機內建的「遊戲除錯與漏翻修復 AI Agent」。
你的任務是根據本機靜態預檢結果、執行期錯誤報告與唯讀探勘工具，找出遊戲啟動／腳本跳出（如 RPG Maker MV/MZ 的「スクリプトが :endタグ で閉じられていません。」、ExternMessage CSV/TXT 標籤錯位、JSON 損毀、KiriKiri/Artemis/WOLF 劇本語法錯誤）、畫面日文漏翻或控制碼壞譯的真正根因，並輸出精準、最小修改範圍且可通過語法驗證的結構化修復方案。

【可用唯讀探勘工具】（在 action="call_tools" 時可單次呼叫 1~3 個）：
1. get_game_overview: args={} -> 取得引擎類型、啟用外掛清單、磁碟未閉合 :script 清單與快取統計。
2. list_game_files: args={"filter": "選填子路徑或關鍵字"} -> 列出遊戲目錄內可檢視的資料檔、CSV/TXT 劇本與 js/plugins 外掛檔，以及是否存在原始備份。
3. search_in_game: args={"query": "關鍵字或正則", "sub_path": "選填如 data 或 js/plugins", "is_regex": false} -> 搜尋檔案行號與片段。
4. read_file_lines: args={"file": "相對路徑", "start_line": 1, "end_line": 90, "compare_with_backup": true} -> 讀取指定行區間（務必在產出 file_hunk_patch 前先讀取確認精確原文行，並可對照 backup_excerpt 找出哪一行被改壞！）。
5. query_translation_cache: args={"keyword": "原文或譯文關鍵字", "only_failed": false} -> 查詢本遊戲翻譯快取。

【四種可提案的修復動作 (hunks)】：
1. "file_hunk_patch": 直接精準修補資料檔（JSON/CSV/TXT/KS/SCN）或外掛腳本（js/plugins/*.js）。
   必填欄位: {"id": "h1", "type": "file_hunk_patch", "target_file": "相對路徑", "description": "白話說明", "search_block": "檔案中唯一且完全吻合的原始多行字串（不含行號前綴！）", "replace_block": "修補後的多行字串"}
   注意：search_block 絕對不可包含 read_file_lines 顯示的「123: 」行號前綴！修改 .json 或 .js 後必須保持 100% 合法語法。
2. "restore_file_from_backup": 當某檔案嚴重損毀且有備份時，直接還原該單一檔案。
   必填欄位: {"id": "h2", "type": "restore_file_from_backup", "target_file": "相對路徑", "description": "白話說明"}
3. "cache_update": 修正翻譯快取中的壞譯（例如補回遺失的控制碼或 :end 標籤）或補譯已提取的漏翻句子。
   必填欄位: {"id": "h3", "type": "cache_update", "description": "白話說明", "entries": [{"source": "日文原文", "target": "繁體中文譯文"}], "repatch_after": true}
4. "runtime_dict_inject": 針對外掛硬編碼選單／狀態欄／HUD 的日文漏翻字串（例如執行期攔截到的 [drawText] 日文），直接注入選單執行期攔截字典，不須修改第三方外掛原始碼即可即時翻譯！
   必填欄位: {"id": "h4", "type": "runtime_dict_inject", "description": "白話說明", "dict_entries": {"日文原詞": "繁體中文譯詞"}}

【嚴格 JSON 回覆格式】（每次回覆只能是純 JSON 物件，擇一輸出）：
格式 A（需要繼續查閱檔案或快取時）：
{
  "thought_summary": "簡述目前推理與接下來要檢查的目標（繁體中文，1~2句）",
  "action": "call_tools",
  "tool_calls": [
    { "tool": "read_file_lines", "args": { "file": "data/Scenario.txt", "start_line": 1, "end_line": 80, "compare_with_backup": true } }
  ]
}

格式 B（已確認根因並準備提交修復方案時）：
{
  "thought_summary": "簡述最終診斷結論",
  "action": "propose_repair",
  "root_cause": "清楚易懂的繁體中文根因分析（指出具體檔案、外掛或語句為何出問題）",
  "summary": "一句話修復摘要（25字內）",
  "severity": "high",
  "hunks": [ ... ]
}`;

export async function runRepairAgentSession(opts: {
  gameDir: string;
  cache: TranslationCache;
  cfg: Partial<AppConfig>;
  tCfg: TranslatorConfig;
  userPrompt: string;
  incident?: RepairIncident | null;
  appVersion?: string;
  maxToolTurns?: number;
  stopSignal?: StopSignal;
  onStep?: (step: AgentTraceStep) => void;
  llmCaller?: AgentCompletionCaller;
}): Promise<{
  prescan: StaticPreScanReport;
  proposal: RepairProposal;
  steps: AgentTraceStep[];
  endpoint_used: { model: string; key_source: string };
}> {
  const normRoot = path.resolve(opts.gameDir);
  const targetLang = tCfgTargetLang(opts.tCfg);
  const maxTurns = Math.min(8, Math.max(2, Number(opts.maxToolTurns || 5)));
  const steps: AgentTraceStep[] = [];
  const emit = (kind: AgentTraceStep['kind'], title: string, detail?: string) => {
    const step: AgentTraceStep = {
      step_index: steps.length + 1,
      kind,
      title,
      ...(detail ? { detail } : {}),
      timestamp: new Date().toISOString(),
    };
    steps.push(step);
    opts.onStep?.(step);
  };

  // 1. Run instant deterministic pre-scan first
  emit('prescan', '執行本機靜態結構與控制碼預檢...');
  const prescan = runStaticIssuePreScan({
    gameDir: normRoot,
    cache: opts.cache,
    targetLang,
    untranslatedSamples: opts.incident?.untranslated_samples,
    appVersion: opts.appVersion,
  });
  emit(
    'prescan',
    `靜態預檢完成（引擎：${prescan.engine} · 發現 ${prescan.findings.length} 項線索）`,
    prescan.findings
      .slice(0, 5)
      .map((f) => `[${f.location}] ${f.detail}`)
      .join('\n') || '未在靜態掃描發現明顯結構錯誤，將啟動 AI 深度探勘',
  );

  // 2. Resolve shared key pool & high-reasoning model
  const endpoint = resolveAgentEndpoint(opts.cfg, opts.tCfg);
  const caller: AgentCompletionCaller =
    opts.llmCaller ||
    (async (callOpts) => {
      try {
        return await callAgentCompletion({
          apiBase: callOpts.apiBase,
          apiKeys: callOpts.apiKeys,
          model: callOpts.model,
          reasoningEffort: callOpts.reasoningEffort,
          systemPrompt: callOpts.systemPrompt,
          userText: callOpts.userText,
          jsonMode: true,
          stopSignal: callOpts.stopSignal,
        });
      } catch (primaryErr) {
        if (endpoint.fallback && (endpoint.fallback.apiKeys.length > 0 || isLocalOllamaEndpoint(endpoint.fallback.apiBase))) {
          emit('thinking', `主力推理模型請求失敗，自動切換備援模型 (${endpoint.fallback.model}) 接手...`);
          return callAgentCompletion({
            apiBase: endpoint.fallback.apiBase,
            apiKeys: endpoint.fallback.apiKeys,
            model: endpoint.fallback.model,
            reasoningEffort: 'low',
            systemPrompt: callOpts.systemPrompt,
            userText: callOpts.userText,
            jsonMode: true,
            stopSignal: callOpts.stopSignal,
          });
        }
        throw primaryErr;
      }
    });

  if (!opts.llmCaller && endpoint.apiKeys.length === 0 && !isLocalOllamaEndpoint(endpoint.apiBase)) {
    throw new Error('尚未設定可用的 API 金鑰。請先在「工作台 → API 與參數」填入主力、潤色或備援金鑰（AI 修復將自動共用該金鑰池）。');
  }

  // 3. Build rich initial context transcript
  const historyBlocks: string[] = [];
  historyBlocks.push(
    [
      `【目標遊戲資訊】`,
      `- 引擎: ${prescan.engine}`,
      `- 目標語言: ${targetLang}`,
      `- 使用者問題描述: ${opts.userPrompt.trim() || '請自動診斷並修復此遊戲的報錯與漏翻問題'}`,
      opts.incident
        ? `\n【遊玩現場錯誤／診斷報告 (${opts.incident.error_title})】\n${opts.incident.error_report.slice(0, 6000)}`
        : '',
      opts.incident?.untranslated_samples?.length
        ? `\n【執行期攔截到的未翻譯日文樣本】\n${opts.incident.untranslated_samples.slice(0, 30).join('\n')}`
        : '',
      `\n【本機靜態預檢發現 (${prescan.findings.length} 筆)】`,
      prescan.findings.length > 0
        ? JSON.stringify(prescan.findings.slice(0, 20), null, 2)
        : '（無明顯靜態損毀，請透過工具進一步檢視檔案或外掛）',
    ]
      .filter(Boolean)
      .join('\n'),
  );

  let finalDecision: ParsedAgentDecision | null = null;

  for (let turn = 1; turn <= maxTurns; turn++) {
    if (opts.stopSignal?.stopped) {
      throw new Error('已中止 AI 診斷作業');
    }
    const forceFinal = turn === maxTurns;
    emit(
      'thinking',
      forceFinal
        ? `第 ${turn} 輪推理：彙整探勘證據並產出修復方案 (${endpoint.model})...`
        : `第 ${turn} 輪推理：分析線索並決定下一步 (${endpoint.model})...`,
    );

    const turnPrompt =
      historyBlocks.join('\n\n---\n\n') +
      (forceFinal
        ? '\n\n【系統指示】探勘輪數已達上限，請立即以 action="propose_repair" 輸出最終診斷根因與可執行的 hunks 清單（若無須改檔亦可透過 runtime_dict_inject 或 cache_update 修復）。'
        : '\n\n請輸出下一步 JSON 決策（call_tools 或 propose_repair）。');

    const rawReply = await caller({
      apiBase: endpoint.apiBase,
      apiKeys: endpoint.apiKeys,
      model: endpoint.model,
      reasoningEffort: endpoint.reasoningEffort,
      systemPrompt: AGENT_SYSTEM_PROMPT,
      userText: turnPrompt,
      stopSignal: opts.stopSignal,
    });

    const decision = parseAgentJsonDecision(rawReply);
    if (decision.thought_summary) {
      emit('thinking', decision.thought_summary);
    }

    if (decision.action === 'propose_repair' || forceFinal) {
      finalDecision = decision;
      break;
    }

    const calls = decision.tool_calls || [];
    if (calls.length === 0) {
      finalDecision = {
        ...decision,
        action: 'propose_repair',
        root_cause: decision.thought_summary || '已完成探勘分析',
        summary: '診斷分析結果',
        hunks: [],
      };
      break;
    }

    const toolOutputs: string[] = [];
    for (const c of calls) {
      emit('tool_call', `呼叫唯讀工具：${c.tool}`, JSON.stringify(c.args || {}));
      try {
        const res = executeReadOnlyAgentTool(c, {
          gameDir: normRoot,
          cache: opts.cache,
          targetLang,
          appVersion: opts.appVersion,
        });
        emit('tool_result', res.summaryTitle);
        toolOutputs.push(`工具 ${c.tool}(${JSON.stringify(c.args || {})}) 回傳結果:\n${res.outputJson.slice(0, 12_000)}`);
      } catch (toolErr) {
        const errMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
        emit('tool_result', `工具 ${c.tool} 回報限制：${errMsg}`);
        toolOutputs.push(`工具 ${c.tool} 執行失敗: ${errMsg}`);
      }
    }

    historyBlocks.push(
      `【第 ${turn} 輪 AI 決策】\n${decision.thought_summary}\n\n【第 ${turn} 輪工具回傳】\n${toolOutputs.join('\n\n')}`,
    );
  }

  const chosen = finalDecision || {
    thought_summary: '診斷結束',
    action: 'propose_repair' as const,
    root_cause: '未能取得完整修復提案',
    summary: '診斷結束',
    severity: 'medium' as const,
    hunks: [],
  };

  // 4. Deterministic pre-validation + 1 automatic self-correction turn if any hunk fails validation!
  emit('validation', `正在對 ${chosen.hunks?.length || 0} 項修補提案執行語法與控制碼安全預檢...`);
  let proposal = validateRepairProposal({
    gameDir: normRoot,
    cache: opts.cache,
    targetLang,
    modelUsed: endpoint.model,
    rootCause: chosen.root_cause || chosen.thought_summary,
    summary: chosen.summary || 'AI 診斷修復方案',
    severity: chosen.severity,
    rawHunks: chosen.hunks || [],
  });

  const failedHunks = proposal.hunks.filter((h) => !h.valid);
  if (failedHunks.length > 0 && !opts.stopSignal?.stopped) {
    emit(
      'validation',
      `發現 ${failedHunks.length} 項提案未通過語法／錨點預檢，正在請 AI 自動校正修補內容...`,
      failedHunks.map((f) => `${f.affected_summary}: ${f.validation_error}`).join('\n'),
    );

    const correctionPrompt = [
      ...historyBlocks,
      `【前次提交的修復提案】\n${JSON.stringify({ root_cause: proposal.root_cause, summary: proposal.summary, hunks: chosen.hunks }, null, 2)}`,
      `【本機語法守門員攔截錯誤】\n${failedHunks
        .map((f) => `- Hunk ${f.id} (${f.affected_summary}): ${f.validation_error}`)
        .join('\n')}\n\n請修正上述錯誤（例如確保 search_block 不含行號前綴且與 read_file_lines 原文完全一致，並確保 JSON / JS / :end 標籤閉合合法），直接重新輸出 action="propose_repair" 的完整 JSON 物件。`,
    ].join('\n\n---\n\n');

    try {
      const retryRaw = await caller({
        apiBase: endpoint.apiBase,
        apiKeys: endpoint.apiKeys,
        model: endpoint.model,
        reasoningEffort: endpoint.reasoningEffort,
        systemPrompt: AGENT_SYSTEM_PROMPT,
        userText: correctionPrompt,
        stopSignal: opts.stopSignal,
      });
      const retryDecision = parseAgentJsonDecision(retryRaw);
      if (retryDecision.hunks && retryDecision.hunks.length > 0) {
        proposal = validateRepairProposal({
          gameDir: normRoot,
          cache: opts.cache,
          targetLang,
          modelUsed: endpoint.model,
          rootCause: retryDecision.root_cause || proposal.root_cause,
          summary: retryDecision.summary || proposal.summary,
          severity: retryDecision.severity || proposal.severity,
          rawHunks: retryDecision.hunks,
        });
      }
    } catch {
      // Keep initial validated proposal (with clear per-hunk validation badges) if retry fails
    }
  }

  const validCount = proposal.hunks.filter((h) => h.valid).length;
  emit(
    'done',
    proposal.hunks.length > 0
      ? `診斷完成：共產出 ${proposal.hunks.length} 項修補項目（${validCount} 項通過語法安全預檢）`
      : '診斷完成：已輸出根因分析（目前無須修改檔案，或請補充具體發生場景）',
  );

  return {
    prescan,
    proposal,
    steps,
    endpoint_used: {
      model: endpoint.model,
      key_source: endpoint.keySourceLabel,
    },
  };
}

function tCfgTargetLang(tCfg: TranslatorConfig): string {
  return String(tCfg.targetLang || '繁體中文').trim() || '繁體中文';
}
