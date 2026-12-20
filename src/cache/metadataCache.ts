/**
 * Постійний кеш:
 *  - files: шлях → (розмір, час зміни, SHA-256) — щоб не хешувати незмінені файли повторно;
 *  - books: SHA-256 → витягнуті метадані, AI-аналіз, перевірка, класифікація.
 * Ключ за вмістом означає, що змінений файл автоматично отримує новий запис,
 * а переміщений — зберігає старий.
 */

import path from "node:path";

import type { AiAnalysis, AiCallInfo, BookStatus, ExtractionResult, Verification } from "../types.ts";
import { readJson, writeJsonAtomic } from "../utils/fsutil.ts";


/** Змінюється при зміні формату витягнутих даних — старі записи стають недійсними. */
export const EXTRACTOR_VERSION = 10;
const CACHE_FORMAT = 1;

type FileEntry = { size: number; mtimeMs: number; sha256: string };

export type BookCacheEntry = {
  sha256: string;
  size: number;
  mtimeMs: number;
  extractorVersion: number;
  extraction: ExtractionResult | null;
  extractionError: string | null;
  /** Ключ AI-результату: модель + версія промпту + розмір вхідних даних. */
  aiKey: string | null;
  ai: AiAnalysis | null;
  aiCall: AiCallInfo | null;
  verification: Verification | null;
  status: BookStatus | null;
  updatedAt: string;
};

type CacheFile = {
  format: number;
  files: Record<string, FileEntry>;
  books: Record<string, BookCacheEntry>;
};

export class MetadataCache {
  private data: CacheFile = { format: CACHE_FORMAT, files: {}, books: {} };
  private dirty = false;
  hits = 0;
  misses = 0;

  constructor(readonly file: string | null) {}

  static inDir(cacheDir: string): MetadataCache {
    return new MetadataCache(path.join(cacheDir, "metadata-cache.json"));
  }

  async load(): Promise<void> {
    if (!this.file) return;

    const loaded = await readJson<CacheFile>(this.file);

    if (loaded?.format === CACHE_FORMAT && loaded.files && loaded.books) {
      this.data = loaded;
    }
  }

  private saving: Promise<void> = Promise.resolve();

  /**
   * Збереження виконуються строго по черзі: інакше старіший знімок,
   * записаний пізніше, міг би затерти новіший.
   */
  save(): Promise<void> {
    const run = async () => {
      if (!this.file || !this.dirty) return;

      this.dirty = false;

      try {
        await writeJsonAtomic(this.file, this.data);
      } catch (error) {
        this.dirty = true;
        throw error;
      }
    };

    const next = this.saving.then(run, run);
    this.saving = next.catch(() => undefined);
    return next;
  }

  private key(filePath: string): string {
    return path.resolve(filePath).normalize("NFC");
  }

  /** Хеш з кешу, якщо розмір і час зміни не змінилися. */
  knownHash(filePath: string, size: number, mtimeMs: number): string | null {
    const entry = this.data.files[this.key(filePath)];
    return entry && entry.size === size && entry.mtimeMs === mtimeMs ? entry.sha256 : null;
  }

  rememberFile(filePath: string, size: number, mtimeMs: number, sha256: string): void {
    const key = this.key(filePath);
    const entry = this.data.files[key];

    if (entry?.sha256 === sha256 && entry.size === size && entry.mtimeMs === mtimeMs) return;

    this.data.files[key] = { size, mtimeMs, sha256 };
    this.dirty = true;
  }

  forgetFile(filePath: string): void {
    if (delete this.data.files[this.key(filePath)]) this.dirty = true;
  }

  /** Запис книги, якщо він відповідає вмісту (хеш і розмір) і поточній версії витягування. */
  getBook(sha256: string, size: number): BookCacheEntry | null {
    const entry = this.data.books[sha256];

    if (!entry || entry.size !== size || entry.extractorVersion !== EXTRACTOR_VERSION) {
      this.misses++;
      return null;
    }

    this.hits++;
    return entry;
  }

  setBook(entry: BookCacheEntry): void {
    this.data.books[entry.sha256] = entry;
    this.dirty = true;
  }

  get size(): { files: number; books: number } {
    return { files: Object.keys(this.data.files).length, books: Object.keys(this.data.books).length };
  }
}

export function aiCacheKey(model: string, promptVersion: string, maxInputChars: number): string {
  return `${model}|${promptVersion}|${maxInputChars}`;
}
