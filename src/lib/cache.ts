/**
 * Strictly per-game JSON-file translation cache with built-in anti-pollution filtering.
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

export class TranslationCache {
  private readonly filePath: string;
  private records = new Map<string, CacheRecord>();

  constructor(cacheFilePath: string) {
    this.filePath = path.resolve(cacheFilePath);
    this.loadFromDisk();
  }

  get path(): string {
    return this.filePath;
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

  private saveToDisk(): void {
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
    try {
      const dir = path.dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true });
      const data = Array.from(this.records.values());
      fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
      fs.renameSync(tmpPath, this.filePath);
    } catch {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
    }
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
    this.saveToDisk();
  }

  setMany(items: Array<[string, string]>, targetLang: string, model = ''): void {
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
    this.saveToDisk();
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
    if (cleaned > 0) this.saveToDisk();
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

  clearLanguage(targetLang: string): number {
    let removed = 0;
    for (const [k, rec] of this.records.entries()) {
      if (rec.targetLang === targetLang) {
        this.records.delete(k);
        removed++;
      }
    }
    if (removed > 0) this.saveToDisk();
    return removed;
  }

  close(): void {
    // No-op for JSON-backed cache
  }
}

export function getCachePath(gameDir: string): string {
  return path.join(path.resolve(gameDir), 'translations_cache.json');
}
