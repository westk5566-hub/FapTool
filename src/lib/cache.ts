/**
 * Strictly per-game JSON-file translation cache with built-in anti-pollution filtering,
 * debounced write coalescing, and in-memory shared instance reuse.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateTranslation } from './qualityGuard';

export interface CacheRecord {
  sourceHash: string;
  targetLang: string;
  sourceText: string;
  translatedText: string;
  model: string;
  updatedAt: number;
  failReason?: string;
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

  private static makeKey(sourceHash: string, targetLang: string): string {
    return `${targetLang}\0${sourceHash}`;
  }

  private isRecordValid(rec: CacheRecord): boolean {
    if (rec.model === '__FAILED__') return false;
    const check = validateTranslation(rec.sourceText, rec.translatedText, rec.targetLang);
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
              typeof item.sourceHash === 'string'
                ? item.sourceHash
                : TranslationCache.hashText(item.sourceText);
            this.records.set(TranslationCache.makeKey(h, item.targetLang), {
              sourceHash: h,
              targetLang: item.targetLang,
              sourceText: item.sourceText,
              translatedText: item.translatedText,
              model: typeof item.model === 'string' ? item.model : '',
              updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : Date.now() / 1000,
              failReason: typeof item.failReason === 'string' ? item.failReason : undefined,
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
    const h = TranslationCache.hashText(sourceText);
    const rec = this.records.get(TranslationCache.makeKey(h, targetLang));
    if (!rec || !this.isRecordValid(rec)) return null;
    return rec.translatedText;
  }

  getRecord(sourceText: string, targetLang: string): CacheRecord | null {
    const h = TranslationCache.hashText(sourceText);
    return this.records.get(TranslationCache.makeKey(h, targetLang)) ?? null;
  }

  set(
    sourceText: string,
    targetLang: string,
    translatedText: string,
    model = '',
    failReason?: string,
  ): void {
    const h = TranslationCache.hashText(sourceText);
    const rec: CacheRecord = {
      sourceHash: h,
      targetLang,
      sourceText,
      translatedText: model === '__FAILED__' ? sourceText : translatedText,
      model,
      updatedAt: Date.now() / 1000,
      ...(failReason ? { failReason } : {}),
    };
    this.records.set(TranslationCache.makeKey(h, targetLang), rec);
    this.scheduleSave(model === 'manual_edit');
  }

  setMany(items: Array<[string, string]>, targetLang: string, model = ''): void {
    if (items.length === 0) return;
    const now = Date.now() / 1000;
    for (const [src, dst] of items) {
      const h = TranslationCache.hashText(src);
      this.records.set(TranslationCache.makeKey(h, targetLang), {
        sourceHash: h,
        targetLang,
        sourceText: src,
        translatedText: model === '__FAILED__' ? src : dst,
        model,
        updatedAt: now,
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
      const check = validateTranslation(rec.sourceText, rec.translatedText, targetLang);
      if (!check.ok) {
        rec.model = '__FAILED__';
        rec.translatedText = rec.sourceText;
        rec.failReason = check.detail || '攔截到異常譯文';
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
        if (
          !rec.sourceText.toLowerCase().includes(kw) &&
          !rec.translatedText.toLowerCase().includes(kw)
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
      const h = TranslationCache.hashText(src);
      if (this.records.delete(TranslationCache.makeKey(h, targetLang))) {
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
