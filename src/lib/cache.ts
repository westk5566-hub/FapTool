/**
 * Strictly per-game JSON-file translation cache with built-in anti-pollution filtering,
 * debounced write coalescing, and in-memory shared instance reuse.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateTranslation } from './qualityGuard';

export type FinalTranslationSource = 'main' | 'polish' | 'fallback' | 'manual' | 'static';

export interface StageTranslationMeta {
  mainTranslation?: string;
  mainModel?: string;
  polishTranslation?: string;
  polishModel?: string;
  fallbackTranslation?: string;
  fallbackModel?: string;
  finalSource?: FinalTranslationSource;
}

export interface ResolvedStageViews {
  mainTranslation: string;
  mainModel: string;
  polishTranslation: string;
  polishModel: string;
  fallbackTranslation: string;
  fallbackModel: string;
  finalSource: FinalTranslationSource | '';
}

export interface CacheRecord extends StageTranslationMeta {
  sourceHash: string;
  targetLang: string;
  sourceText: string;
  translatedText: string;
  model: string;
  updatedAt: number;
  failReason?: string;
}

export interface BatchCacheItem {
  src: string;
  dst: string;
  model?: string;
  failReason?: string;
  stages?: StageTranslationMeta;
  preserveStages?: boolean;
}

/**
 * Resolves stage-specific translation drafts for UI display with seamless
 * backward compatibility for legacy cache records created before v2.10.11.
 */
export function resolveStageViews(rec: CacheRecord | null | undefined): ResolvedStageViews {
  if (!rec) {
    return {
      mainTranslation: '',
      mainModel: '',
      polishTranslation: '',
      polishModel: '',
      fallbackTranslation: '',
      fallbackModel: '',
      finalSource: '',
    };
  }

  let mainTranslation = typeof rec.mainTranslation === 'string' ? rec.mainTranslation : '';
  let mainModel = typeof rec.mainModel === 'string' ? rec.mainModel : '';
  let polishTranslation = typeof rec.polishTranslation === 'string' ? rec.polishTranslation : '';
  let polishModel = typeof rec.polishModel === 'string' ? rec.polishModel : '';
  let fallbackTranslation = typeof rec.fallbackTranslation === 'string' ? rec.fallbackTranslation : '';
  let fallbackModel = typeof rec.fallbackModel === 'string' ? rec.fallbackModel : '';
  let finalSource: FinalTranslationSource | '' = rec.finalSource || '';

  const hasExplicitStage = Boolean(mainTranslation || polishTranslation || fallbackTranslation);
  const isFailed = rec.model === '__FAILED__';

  if (!isFailed && rec.translatedText) {
    if (!hasExplicitStage) {
      if (rec.model === 'manual_edit') {
        finalSource = finalSource || 'manual';
      } else if (rec.model === 'static_dict') {
        finalSource = finalSource || 'static';
      } else if (rec.model === 'ai_polish' || rec.model.startsWith('polish:')) {
        polishTranslation = rec.translatedText;
        polishModel = rec.model.startsWith('polish:') ? rec.model.slice(7) : 'AI 潤色';
        finalSource = finalSource || 'polish';
      } else if (rec.model.includes('+')) {
        const parts = rec.model.split('+');
        polishTranslation = rec.translatedText;
        polishModel = parts[parts.length - 1] || rec.model;
        finalSource = finalSource || 'polish';
      } else if (rec.model) {
        mainTranslation = rec.translatedText;
        mainModel = rec.model;
        finalSource = finalSource || 'main';
      }
    } else if (!finalSource) {
      if (rec.model === 'manual_edit') finalSource = 'manual';
      else if (rec.model === 'static_dict') finalSource = 'static';
      else if (polishTranslation && rec.translatedText === polishTranslation) finalSource = 'polish';
      else if (fallbackTranslation && rec.translatedText === fallbackTranslation) finalSource = 'fallback';
      else if (mainTranslation && rec.translatedText === mainTranslation) finalSource = 'main';
    }
  }

  return {
    mainTranslation,
    mainModel,
    polishTranslation,
    polishModel,
    fallbackTranslation,
    fallbackModel,
    finalSource,
  };
}

function buildCompactStageFields(
  existing: CacheRecord | undefined,
  incoming: StageTranslationMeta | undefined,
  preserveExisting: boolean,
): StageTranslationMeta {
  const base: ResolvedStageViews =
    preserveExisting && existing
      ? resolveStageViews(existing)
      : {
          mainTranslation: '',
          mainModel: '',
          polishTranslation: '',
          polishModel: '',
          fallbackTranslation: '',
          fallbackModel: '',
          finalSource: '',
        };

  const out: StageTranslationMeta = {};
  const mainT = incoming?.mainTranslation !== undefined ? incoming.mainTranslation : base.mainTranslation;
  const mainM = incoming?.mainModel !== undefined ? incoming.mainModel : base.mainModel;
  const polishT = incoming?.polishTranslation !== undefined ? incoming.polishTranslation : base.polishTranslation;
  const polishM = incoming?.polishModel !== undefined ? incoming.polishModel : base.polishModel;
  const fbT = incoming?.fallbackTranslation !== undefined ? incoming.fallbackTranslation : base.fallbackTranslation;
  const fbM = incoming?.fallbackModel !== undefined ? incoming.fallbackModel : base.fallbackModel;
  const finalSrc = incoming?.finalSource ?? (base.finalSource || undefined);

  if (mainT) out.mainTranslation = mainT;
  if (mainM && mainT) out.mainModel = mainM;
  if (polishT) out.polishTranslation = polishT;
  if (polishM && polishT) out.polishModel = polishM;
  if (fbT) out.fallbackTranslation = fbT;
  if (fbM && fbT) out.fallbackModel = fbM;
  if (finalSrc) out.finalSource = finalSrc;

  return out;
}

export interface TranslationCacheOptions {
  /**
   * When > 0, coalesces disk writes using a debounce timer (plus dirty-count threshold)
   * so high-concurrency translation batches avoid rewriting the full JSON file on every write.
   * Defaults to 0 (immediate atomic flush) for strict backward compatibility.
   */
  flushDelayMs?: number;
  /** Flush immediately once this many writes accumulate while debouncing. Default: 40. */
  maxDirtyWrites?: number;
}

const SHARED_CACHES = new Map<string, { cache: TranslationCache; mtimeMs: number; size: number }>();
const LIVE_CACHES = new Set<TranslationCache>();
let EXIT_HOOK_REGISTERED = false;

function ensureExitFlushHook(): void {
  if (EXIT_HOOK_REGISTERED) return;
  EXIT_HOOK_REGISTERED = true;
  process.on('beforeExit', () => {
    flushAllTranslationCaches();
  });
}

export function flushAllTranslationCaches(): void {
  for (const cache of LIVE_CACHES) {
    try {
      cache.flush();
    } catch {
      // ignore flush error during shutdown
    }
  }
}

export function invalidateSharedCache(cacheFilePath?: string): void {
  if (!cacheFilePath) {
    for (const entry of SHARED_CACHES.values()) {
      entry.cache.flush();
    }
    SHARED_CACHES.clear();
    return;
  }
  const resolved = path.resolve(cacheFilePath);
  const existing = SHARED_CACHES.get(resolved);
  if (existing) {
    existing.cache.flush();
    SHARED_CACHES.delete(resolved);
  }
}

/**
 * Returns a reused TranslationCache instance for the given cache file path,
 * reloading from disk only if the underlying file's mtime/size changed externally.
 */
export function getSharedTranslationCache(
  cacheFilePath: string,
  options: TranslationCacheOptions = { flushDelayMs: 250, maxDirtyWrites: 40 },
): TranslationCache {
  const resolved = path.resolve(cacheFilePath);
  let mtimeMs = 0;
  let size = 0;
  try {
    const st = fs.statSync(resolved);
    mtimeMs = st.mtimeMs;
    size = st.size;
  } catch {
    mtimeMs = 0;
    size = 0;
  }

  const cached = SHARED_CACHES.get(resolved);
  if (cached) {
    if (cached.cache.hasPendingWrites() || (cached.mtimeMs === mtimeMs && cached.size === size)) {
      return cached.cache;
    }
    cached.cache.flush();
    LIVE_CACHES.delete(cached.cache);
  }

  const instance = new TranslationCache(resolved, options);
  SHARED_CACHES.set(resolved, { cache: instance, mtimeMs, size });
  return instance;
}

export class TranslationCache {
  private readonly filePath: string;
  private readonly flushDelayMs: number;
  private readonly maxDirtyWrites: number;
  private records = new Map<string, CacheRecord>();
  private validationMemo = new WeakMap<CacheRecord, ReturnType<typeof validateTranslation>>();
  private dirty = false;
  private dirtyWrites = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private diskWritesCount = 0;

  constructor(cacheFilePath: string, options: TranslationCacheOptions = {}) {
    this.filePath = path.resolve(cacheFilePath);
    this.flushDelayMs = Math.max(0, Number(options.flushDelayMs ?? 0));
    this.maxDirtyWrites = Math.max(1, Number(options.maxDirtyWrites ?? 40));
    this.loadFromDisk();
    LIVE_CACHES.add(this);
    ensureExitFlushHook();
  }

  get path(): string {
    return this.filePath;
  }

  get flushCount(): number {
    return this.diskWritesCount;
  }

  hasPendingWrites(): boolean {
    return this.dirty;
  }

  static hashText(text: string): string {
    return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
  }

  private static makeSourceKey(sourceText: string, targetLang: string): string {
    return `${targetLang}\0${sourceText}`;
  }

  private getValidationResult(rec: CacheRecord): ReturnType<typeof validateTranslation> {
    let cached = this.validationMemo.get(rec);
    if (!cached) {
      cached = validateTranslation(rec.sourceText, rec.translatedText, rec.targetLang);
      this.validationMemo.set(rec, cached);
    }
    return cached;
  }

  private isRecordValid(rec: CacheRecord): boolean {
    if (rec.model === '__FAILED__') return false;
    const check = this.getValidationResult(rec);
    if (rec.model === 'manual_edit') {
      // Allow manual overrides unless empty or obvious refusal/tag leak
      return check.ok || (check.reason !== 'empty' && check.reason !== 'refusal' && check.reason !== 'tag_leak');
    }
    return check.ok;
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (
            item &&
            typeof item.sourceText === 'string' &&
            typeof item.targetLang === 'string' &&
            typeof item.translatedText === 'string'
          ) {
            const h =
              typeof item.sourceHash === 'string' && item.sourceHash
                ? item.sourceHash
                : TranslationCache.hashText(item.sourceText);
            this.records.set(TranslationCache.makeSourceKey(item.sourceText, item.targetLang), {
              sourceHash: h,
              targetLang: item.targetLang,
              sourceText: item.sourceText,
              translatedText: item.translatedText,
              model: typeof item.model === 'string' ? item.model : '',
              updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : Date.now() / 1000,
              ...(typeof item.failReason === 'string' && item.failReason ? { failReason: item.failReason } : {}),
              ...(typeof item.mainTranslation === 'string' && item.mainTranslation
                ? { mainTranslation: item.mainTranslation }
                : {}),
              ...(typeof item.mainModel === 'string' && item.mainModel ? { mainModel: item.mainModel } : {}),
              ...(typeof item.polishTranslation === 'string' && item.polishTranslation
                ? { polishTranslation: item.polishTranslation }
                : {}),
              ...(typeof item.polishModel === 'string' && item.polishModel ? { polishModel: item.polishModel } : {}),
              ...(typeof item.fallbackTranslation === 'string' && item.fallbackTranslation
                ? { fallbackTranslation: item.fallbackTranslation }
                : {}),
              ...(typeof item.fallbackModel === 'string' && item.fallbackModel
                ? { fallbackModel: item.fallbackModel }
                : {}),
              ...(item.finalSource === 'main' ||
              item.finalSource === 'polish' ||
              item.finalSource === 'fallback' ||
              item.finalSource === 'manual' ||
              item.finalSource === 'static'
                ? { finalSource: item.finalSource }
                : {}),
            });
          }
        }
      }
    } catch {
      // Ignore corrupt cache file and start clean
    }
  }

  private updateSharedStat(): void {
    const entry = SHARED_CACHES.get(this.filePath);
    if (!entry || entry.cache !== this) return;
    try {
      const st = fs.statSync(this.filePath);
      entry.mtimeMs = st.mtimeMs;
      entry.size = st.size;
    } catch {
      // ignore stat failure
    }
  }

  private saveToDisk(): void {
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
    try {
      const dir = path.dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true });
      const data = Array.from(this.records.values());
      // Use compact JSON for large caches (>1000 entries) to speed up serialization & cut disk I/O
      const serialized = data.length > 1000 ? JSON.stringify(data) : JSON.stringify(data, null, 2);
      fs.writeFileSync(tmpPath, serialized, 'utf8');
      fs.renameSync(tmpPath, this.filePath);
      this.diskWritesCount++;
      this.dirty = false;
      this.dirtyWrites = 0;
      this.updateSharedStat();
    } catch {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
    }
  }

  private scheduleSave(immediate = false): void {
    this.dirty = true;
    this.dirtyWrites++;
    if (immediate || this.flushDelayMs <= 0 || this.dirtyWrites >= this.maxDirtyWrites) {
      this.flush();
      return;
    }
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (this.dirty) {
        this.saveToDisk();
      }
    }, this.flushDelayMs);
    // Avoid blocking Node process exit solely due to a pending debounce timer
    if (typeof this.flushTimer.unref === 'function') {
      this.flushTimer.unref();
    }
  }

  flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.dirty) return;
    this.saveToDisk();
  }

  get(sourceText: string, targetLang: string): string | null {
    const rec = this.records.get(TranslationCache.makeSourceKey(sourceText, targetLang));
    if (!rec || !this.isRecordValid(rec)) return null;
    return rec.translatedText;
  }

  getRecord(sourceText: string, targetLang: string): CacheRecord | null {
    return this.records.get(TranslationCache.makeSourceKey(sourceText, targetLang)) ?? null;
  }

  set(
    sourceText: string,
    targetLang: string,
    translatedText: string,
    model = '',
    failReason?: string,
    stages?: StageTranslationMeta,
    options?: { preserveStages?: boolean },
  ): void {
    const key = TranslationCache.makeSourceKey(sourceText, targetLang);
    const existing = this.records.get(key);
    const h = existing?.sourceHash || TranslationCache.hashText(sourceText);
    const preserve = options?.preserveStages ?? (model === 'manual_edit' || model === 'ai_polish' || model.startsWith('polish:'));
    const stageFields = buildCompactStageFields(existing, stages, preserve);
    const rec: CacheRecord = {
      sourceHash: h,
      targetLang,
      sourceText,
      translatedText: model === '__FAILED__' ? sourceText : translatedText,
      model,
      updatedAt: Date.now() / 1000,
      ...(failReason ? { failReason } : {}),
      ...stageFields,
    };
    this.records.set(key, rec);
    this.scheduleSave(model === 'manual_edit');
  }

  setMany(items: Array<[string, string]>, targetLang: string, model = ''): void {
    if (items.length === 0) return;
    const now = Date.now() / 1000;
    const defaultStages: StageTranslationMeta | undefined =
      model === 'static_dict' ? { finalSource: 'static' } : undefined;
    const preserve = model === 'manual_edit' || model === 'ai_polish' || model.startsWith('polish:');
    for (const [src, dst] of items) {
      const key = TranslationCache.makeSourceKey(src, targetLang);
      const existing = this.records.get(key);
      const h = existing?.sourceHash || TranslationCache.hashText(src);
      const stageFields = buildCompactStageFields(existing, defaultStages, preserve);
      this.records.set(key, {
        sourceHash: h,
        targetLang,
        sourceText: src,
        translatedText: model === '__FAILED__' ? src : dst,
        model,
        updatedAt: now,
        ...stageFields,
      });
    }
    this.scheduleSave(false);
  }

  setManyWithStages(items: BatchCacheItem[], targetLang: string, defaultModel = ''): void {
    if (items.length === 0) return;
    const now = Date.now() / 1000;
    for (const item of items) {
      const key = TranslationCache.makeSourceKey(item.src, targetLang);
      const existing = this.records.get(key);
      const h = existing?.sourceHash || TranslationCache.hashText(item.src);
      const model = item.model ?? defaultModel;
      const preserve = item.preserveStages ?? (model === 'manual_edit' || model === 'ai_polish' || model.startsWith('polish:'));
      const stageFields = buildCompactStageFields(existing, item.stages, preserve);
      this.records.set(key, {
        sourceHash: h,
        targetLang,
        sourceText: item.src,
        translatedText: model === '__FAILED__' ? item.src : item.dst,
        model,
        updatedAt: now,
        ...(item.failReason ? { failReason: item.failReason } : {}),
        ...stageFields,
      });
    }
    this.scheduleSave(false);
  }

  /**
   * Sanitizes any pre-existing polluted records (AI refusal text / untranslated kana)
   * by converting them to __FAILED__ so they are never patched into the game.
   */
  sanitizePolluted(targetLang: string): number {
    let cleaned = 0;
    for (const rec of this.records.values()) {
      if (rec.targetLang !== targetLang || rec.model === '__FAILED__' || rec.model === 'manual_edit') {
        continue;
      }
      const check = this.getValidationResult(rec);
      if (!check.ok) {
        rec.model = '__FAILED__';
        rec.translatedText = rec.sourceText;
        rec.failReason = check.detail || '攔截到異常譯文';
        this.validationMemo.delete(rec);
        cleaned++;
      }
    }
    if (cleaned > 0) this.scheduleSave(true);
    return cleaned;
  }

  /**
   * Returns only validated, non-failed translations safe to patch into game files.
   */
  getAllMap(targetLang: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const rec of this.records.values()) {
      if (rec.targetLang === targetLang && this.isRecordValid(rec)) {
        out[rec.sourceText] = rec.translatedText;
      }
    }
    return out;
  }

  search(
    targetLang: string,
    keyword = '',
    limit = 500,
    onlyFailed = false,
  ): Array<{ src: string; dst: string; model: string; failReason?: string }> {
    const kw = keyword.trim().toLowerCase();
    const matched: CacheRecord[] = [];
    for (const rec of this.records.values()) {
      if (rec.targetLang !== targetLang) continue;
      const isFailed = !this.isRecordValid(rec);
      if (onlyFailed && !isFailed) continue;
      if (kw) {
        const matchStage =
          (rec.mainTranslation && rec.mainTranslation.toLowerCase().includes(kw)) ||
          (rec.polishTranslation && rec.polishTranslation.toLowerCase().includes(kw)) ||
          (rec.fallbackTranslation && rec.fallbackTranslation.toLowerCase().includes(kw));
        if (
          !rec.sourceText.toLowerCase().includes(kw) &&
          !rec.translatedText.toLowerCase().includes(kw) &&
          !matchStage
        ) {
          continue;
        }
      }
      matched.push(rec);
    }
    matched.sort((a, b) => b.updatedAt - a.updatedAt);
    return matched.slice(0, limit).map((r) => ({
      src: r.sourceText,
      dst: r.translatedText,
      model: !this.isRecordValid(r) ? '__FAILED__' : r.model,
      failReason: r.failReason,
    }));
  }

  countFailed(targetLang: string): number {
    let n = 0;
    for (const rec of this.records.values()) {
      if (rec.targetLang === targetLang && !this.isRecordValid(rec)) n++;
    }
    return n;
  }

  countValid(targetLang: string): number {
    let n = 0;
    for (const rec of this.records.values()) {
      if (rec.targetLang === targetLang && this.isRecordValid(rec)) n++;
    }
    return n;
  }

  getFailedSources(targetLang: string): string[] {
    const out: string[] = [];
    for (const rec of this.records.values()) {
      if (rec.targetLang === targetLang && !this.isRecordValid(rec)) {
        out.push(rec.sourceText);
      }
    }
    return out;
  }

  count(targetLang?: string): number {
    if (!targetLang) return this.records.size;
    let n = 0;
    for (const rec of this.records.values()) {
      if (rec.targetLang === targetLang) n++;
    }
    return n;
  }

  deleteMany(sourceTexts: string[], targetLang: string): number {
    let removed = 0;
    for (const src of sourceTexts) {
      if (typeof src !== 'string' || !src) continue;
      if (this.records.delete(TranslationCache.makeSourceKey(src, targetLang))) {
        removed++;
      }
    }
    if (removed > 0) this.scheduleSave(true);
    return removed;
  }

  clearLanguage(targetLang: string): number {
    let removed = 0;
    for (const [k, rec] of this.records.entries()) {
      if (rec.targetLang === targetLang) {
        this.records.delete(k);
        removed++;
      }
    }
    if (removed > 0) this.scheduleSave(true);
    return removed;
  }

  close(): void {
    this.flush();
    const shared = SHARED_CACHES.get(this.filePath);
    if (!shared || shared.cache !== this) {
      LIVE_CACHES.delete(this);
    }
  }
}

export function getCachePath(gameDir: string): string {
  return path.join(path.resolve(gameDir), 'translations_cache.json');
}
