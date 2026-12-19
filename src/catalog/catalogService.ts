/**
 * Пошук у зовнішніх каталогах з кешем, обмеженням частоти запитів і захистом від неоднозначних збігів.
 * Застосунок повністю працює й без цього модуля.
 */

import path from "node:path";

import type { Logger } from "../logger.ts";
import type { CatalogMatch, CatalogRecord } from "../types.ts";
import { createRateLimiter } from "../utils/concurrency.ts";
import { readJson, writeJsonAtomic } from "../utils/fsutil.ts";
import { authorsSimilarity } from "../utils/names.ts";
import { compareKey, errorMessage, titleSimilarity } from "../utils/text.ts";
import type { CatalogProvider, CatalogQuery } from "./providers.ts";


export type LocalBookInfo = { isbn: string | null; title: string | null; authors: string[] };

type CacheEntry = { time: number; records: CatalogRecord[] };

export type CatalogServiceOptions = {
  cacheFile: string | null;
  cacheTtlDays: number;
  minIntervalMs: number;
  timeoutMs: number;
  logger?: Logger;
};

/** Мінімальна оцінка для прийняття збігу і мінімальний відрив від альтернативи. */
const ACCEPT_SCORE = 0.75;
const AMBIGUITY_MARGIN = 0.08;

export function scoreRecord(local: LocalBookInfo, record: CatalogRecord): number {
  const titleSim = local.title ? titleSimilarity(local.title, record.title) : 0;
  const authorSim = local.authors.length && record.authors.length ? authorsSimilarity(local.authors, record.authors) : 0;

  if (local.isbn && record.isbns.includes(local.isbn)) {
    // ISBN збігся; якщо назва відома — вона не має суперечити.
    return local.title ? 0.7 + 0.3 * titleSim : 0.85;
  }

  if (!local.title) return 0;
  if (local.authors.length) return 0.55 * titleSim + 0.45 * authorSim;

  // Лише за назвою — максимум 0.8: самостійно такий збіг книгу не підтверджує.
  return 0.8 * titleSim;
}

export type MatchDecision = { match: CatalogMatch | null; reason: string };

/** Обирає найкращий запис; неоднозначні результати відхиляються. */
export function selectMatch(local: LocalBookInfo, records: CatalogRecord[], query: string): MatchDecision {
  const scored = records.map((record) => ({ record, score: scoreRecord(local, record) })).sort((a, b) => b.score - a.score);
  const [best, ...rest] = scored;

  if (!best || best.score < ACCEPT_SCORE) {
    return { match: null, reason: best ? `найкращий збіг слабкий (${best.score.toFixed(2)})` : "нічого не знайдено" };
  }

  const rival = rest.find(
    (item) =>
      best.score - item.score < AMBIGUITY_MARGIN &&
      (authorsSimilarity(item.record.authors, best.record.authors) < 0.85 || titleSimilarity(item.record.title, best.record.title) < 0.85),
  );

  if (rival) {
    return { match: null, reason: `неоднозначно: «${best.record.title}» vs «${rival.record.title}»` };
  }

  return { match: { record: best.record, score: Math.round(best.score * 1000) / 1000, query }, reason: "ok" };
}

export class CatalogService {
  private cache: Record<string, CacheEntry> = {};
  private loaded = false;
  private dirty = false;
  private readonly limiters = new Map<string, () => Promise<void>>();
  /** Провайдери, що повернули 429/403 — більше не використовуються в цьому запуску. */
  private readonly disabled = new Set<string>();

  constructor(
    private readonly providers: CatalogProvider[],
    private readonly options: CatalogServiceOptions,
  ) {}

  private async load(): Promise<void> {
    if (this.loaded) return;

    this.loaded = true;

    if (this.options.cacheFile) {
      this.cache = (await readJson<Record<string, CacheEntry>>(this.options.cacheFile)) ?? {};
    }
  }

  async save(): Promise<void> {
    if (!this.dirty || !this.options.cacheFile) return;

    await writeJsonAtomic(this.options.cacheFile, this.cache);
    this.dirty = false;
  }

  private async query(provider: CatalogProvider, query: CatalogQuery, signal?: AbortSignal): Promise<CatalogRecord[]> {
    const key = `${provider.name}|${query.isbn ?? ""}|${compareKey(query.title ?? "")}|${compareKey(query.author ?? "")}`;
    const cached = this.cache[key];
    const ttl = this.options.cacheTtlDays * 86400000;

    if (cached && Date.now() - cached.time < ttl) return cached.records;
    if (this.disabled.has(provider.name)) return [];

    let limiter = this.limiters.get(provider.name);

    if (!limiter) {
      limiter = createRateLimiter(this.options.minIntervalMs);
      this.limiters.set(provider.name, limiter);
    }

    await limiter();

    const timeout = AbortSignal.timeout(this.options.timeoutMs);

    try {
      const records = await provider.search(query, signal ? AbortSignal.any([signal, timeout]) : timeout);
      this.cache[key] = { time: Date.now(), records };
      this.dirty = true;
      return records;
    } catch (error) {
      const status = (error as { status?: number }).status;

      if (status === 429 || status === 403) {
        this.disabled.add(provider.name);
      }

      this.options.logger?.warn({ event: "catalog_error", provider: provider.name, error: errorMessage(error), status });
      return [];
    }
  }

  /** Шукає книгу спершу за ISBN, потім за назвою й автором. */
  async lookup(local: LocalBookInfo, signal?: AbortSignal): Promise<MatchDecision> {
    await this.load();

    const queries: CatalogQuery[] = [];

    if (local.isbn) queries.push({ isbn: local.isbn, title: null, author: null });
    if (local.title) queries.push({ isbn: null, title: local.title, author: local.authors[0] ?? null });

    let last: MatchDecision = { match: null, reason: "немає даних для пошуку" };

    for (const query of queries) {
      for (const provider of this.providers) {
        // Каталоги опитуються по черзі, доки не знайдеться однозначний збіг.
        // eslint-disable-next-line no-await-in-loop
        const records = await this.query(provider, query, signal);
        const label = `${provider.name}: ${query.isbn ? `isbn ${query.isbn}` : `${query.title} / ${query.author ?? "?"}`}`;
        const decision = selectMatch(local, records, label);

        this.options.logger?.info({ event: "catalog_lookup", query: label, results: records.length, accepted: !!decision.match, reason: decision.reason });

        if (decision.match) return decision;

        last = decision;
      }
    }

    return last;
  }
}

export function defaultCatalogCacheFile(cacheDir: string): string {
  return path.join(cacheDir, "catalog-cache.json");
}
