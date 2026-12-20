/**
 * Конвеєр: сканування → визначення формату → витягування → (AI) → перевірка → (каталог)
 * → дублікати → план → (переміщення) → звіт.
 */

import { readdir } from "node:fs/promises";
import path from "node:path";

import type { BookAnalyzer } from "./ai/ebookAnalyzer.ts";
import { PROMPT_VERSION, shouldAnalyze } from "./ai/ebookAnalyzer.ts";
import { aiCacheKey, EXTRACTOR_VERSION, type MetadataCache } from "./cache/metadataCache.ts";
import type { CatalogService } from "./catalog/catalogService.ts";
import type { AppConfig } from "./config.ts";
import { detectDuplicates, type DuplicateReport } from "./dedupe/duplicateDetector.ts";
import { extractBook } from "./extractors/textExtractor.ts";
import type { Logger } from "./logger.ts";
import { canonicalizeAuthors, dropConflictingSeriesIndexes, shareIdenticalIdentification } from "./organize/authorCanon.ts";
import { DUPLICATES_DIR, executePlan, NEEDS_REVIEW_DIR, planOrganization, type MoveResult, type OrganizationPlan } from "./organize/fileOrganizer.ts";
import { scanDirectory, type ScanResult } from "./scanner/ebookScanner.ts";
import { detectFormat } from "./scanner/formatDetector.ts";
import type { BookRecord, ScannedFile } from "./types.ts";
import { createLimiter } from "./utils/concurrency.ts";
import { isInside } from "./utils/fsutil.ts";
import { errorMessage } from "./utils/text.ts";
import { verifyBook } from "./verify/metadataValidator.ts";


export type PipelineMode = "scan" | "analyze" | "organize";

export interface ProgressReporter {
  scanProgress?(done: number, total: number): void;
  scanDone?(result: ScanResult): void;
  bookDone?(record: BookRecord, done: number, total: number): void;
  aiDisabled?(reason: string): void;
  moveDone?(result: MoveResult, index: number, total: number): void;
}

export type PipelineOptions = {
  config: AppConfig;
  mode: PipelineMode;
  dryRun: boolean;
  forceReanalyze: boolean;
  analyzer: BookAnalyzer | null;
  catalog: CatalogService | null;
  cache: MetadataCache;
  logger: Logger;
  reporter?: ProgressReporter;
  signal?: AbortSignal;
  journalFile?: string | null;
};

export type PipelineResult = {
  scan: ScanResult;
  records: BookRecord[];
  duplicates: DuplicateReport | null;
  plan: OrganizationPlan | null;
  moves: MoveResult[];
  aiRequests: number;
  aiDisabledReason: string | null;
  interrupted: boolean;
  timings: { totalMs: number; scanMs: number; extractionMs: number; inferenceMs: number; catalogMs: number; organizeMs: number };
};

/** Після стількох поспіль помилок «сервер недоступний» AI вимикається до кінця запуску. */
const AI_FAILURE_LIMIT = 3;

function newRecord(file: ScannedFile): BookRecord {
  return {
    file,
    detection: { format: null, zipped: false, extensionMismatch: false, reason: "" },
    extraction: null,
    ai: null,
    aiCall: null,
    aiError: null,
    catalog: null,
    verification: null,
    status: "skipped",
    errors: [],
    fromCache: false,
    timings: { extractionMs: 0, inferenceMs: 0, catalogMs: 0 },
  };
}

/** Папки авторів у бібліотеці (лише читання). */
async function listLibraryAuthors(outputDir: string): Promise<string[]> {
  try {
    const entries = await readdir(outputDir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory() && entry.name !== NEEDS_REVIEW_DIR && entry.name !== DUPLICATES_DIR).map((entry) => entry.name);
  } catch {
    return [];
  }
}

export async function runPipeline(options: PipelineOptions): Promise<PipelineResult> {
  const { config, cache, logger, reporter, signal } = options;
  const started = Date.now();
  const timings = { totalMs: 0, scanMs: 0, extractionMs: 0, inferenceMs: 0, catalogMs: 0, organizeMs: 0 };

  // Службові каталоги та вихідна бібліотека (якщо вона всередині вхідного) не скануються.
  const excludedPaths = [config.outputDir, config.cacheDir, config.logDir, config.reportDir].filter((dir) => isInside(dir, config.inputDir));

  const scan = await scanDirectory(config.inputDir, {
    formats: config.formats,
    excludedDirs: config.excludedDirs,
    excludedPaths,
    hashConcurrency: config.extraction.concurrency,
    knownHash: (file, size, mtime) => cache.knownHash(file, size, mtime),
    ...(reporter?.scanProgress ? { onProgress: reporter.scanProgress.bind(reporter) } : {}),
    ...(signal ? { signal } : {}),
  });

  for (const file of scan.files) cache.rememberFile(file.path, file.size, file.mtimeMs, file.sha256);

  timings.scanMs = Date.now() - started;
  reporter?.scanDone?.(scan);
  logger.info({ event: "scan_done", files: scan.files.length, ignored: scan.ignored, errors: scan.errors.length, ms: timings.scanMs });

  const records = scan.files.map(newRecord);
  const result: PipelineResult = {
    scan,
    records,
    duplicates: null,
    plan: null,
    moves: [],
    aiRequests: 0,
    aiDisabledReason: null,
    interrupted: false,
    timings,
  };

  if (options.mode === "scan") {
    const limit = createLimiter(config.extraction.concurrency);
    await Promise.all(
      records.map((record) =>
        limit(async () => {
          record.detection = await detectFormat(record.file.path);
          record.status = record.detection.format ? "identified" : "error";

          if (!record.detection.format) record.errors.push(record.detection.reason);
        }),
      ),
    );

    timings.totalMs = Date.now() - started;
    return result;
  }

  // ---------- Аналіз ----------
  const extractLimit = createLimiter(config.extraction.concurrency);
  const aiLimit = createLimiter(config.ai.concurrency);
  let analyzer = options.analyzer;
  let consecutiveAiFailures = 0;
  const aiKey = analyzer ? aiCacheKey(analyzer.model, PROMPT_VERSION, config.ai.maxInputChars) : null;
  let done = 0;
  let sinceSave = 0;

  const readOptions = {
    maxChars: config.extraction.maxChars,
    pdfMaxPages: config.extraction.pdfMaxPages,
    ocrEnabled: config.extraction.ocrEnabled,
    ocrLanguages: config.extraction.ocrLanguages,
    ocrMaxPages: config.extraction.ocrMaxPages,
  };

  async function processRecord(record: BookRecord): Promise<void> {
    const { file } = record;
    const cached = options.forceReanalyze ? null : cache.getBook(file.sha256, file.size);
    // Ім'я файлу входить у промпт: після перейменування (підказка від користувача) — новий запит.
    const fileAiKey = aiKey ? `${aiKey}|${file.filename}` : null;

    // 1. Формат і витягування (з кешу, якщо файл не змінився).
    if (cached && (cached.extraction || cached.extractionError)) {
      record.fromCache = true;
      record.extraction = cached.extraction;
      record.detection = { format: cached.extraction?.format ?? null, zipped: false, extensionMismatch: false, reason: "кеш" };

      if (cached.extractionError) record.errors.push(cached.extractionError);
    } else {
      await extractLimit(async () => {
        if (signal?.aborted) return;

        const t0 = Date.now();
        record.detection = await detectFormat(file.path);

        try {
          record.extraction = await extractBook(file.path, record.detection, readOptions);
        } catch (error) {
          record.errors.push(errorMessage(error));
        }

        record.timings.extractionMs = Date.now() - t0;
      });
    }

    if (signal?.aborted && !record.extraction && !record.errors.length) return;

    // 2. AI — лише якщо метаданих недостатньо.
    const extraction = record.extraction;

    if (extraction) {
      const decision = shouldAnalyze(extraction);

      if (decision.needed) {
        if (cached?.ai && cached.aiKey === fileAiKey && !options.forceReanalyze) {
          record.ai = cached.ai;
          record.aiCall = cached.aiCall;
        } else if (analyzer) {
          await aiLimit(async () => {
            if (signal?.aborted || !analyzer) return;

            const [outcome] = await analyzer.analyze([{ id: file.sha256, filename: file.filename, extraction }], signal);
            result.aiRequests++;

            if (outcome?.analysis) {
              record.ai = outcome.analysis;
              record.aiCall = outcome.call;
              record.timings.inferenceMs = outcome.call?.durationMs ?? 0;
              consecutiveAiFailures = 0;
            } else {
              record.aiError = outcome?.error ?? "невідома помилка AI";

              if (/недоступна|unavailable|ECONNREFUSED/i.test(record.aiError)) {
                consecutiveAiFailures++;

                if (consecutiveAiFailures >= AI_FAILURE_LIMIT && analyzer) {
                  analyzer = null;
                  result.aiDisabledReason = `LM Studio недоступна (${AI_FAILURE_LIMIT} помилки поспіль) — AI вимкнено до кінця запуску`;
                  reporter?.aiDisabled?.(result.aiDisabledReason);
                  logger.error({ event: "ai_disabled", reason: result.aiDisabledReason });
                }
              }
            }
          });
        } else {
          record.aiError = result.aiDisabledReason ?? "AI вимкнено";
        }
      }
    }

    // 3. Перевірка та (за потреби) зовнішній каталог.
    const thresholds = config.confidence;
    record.verification = verifyBook({ filename: file.filename, extraction, ai: record.ai, catalog: null, thresholds });

    const needsCatalog = options.catalog && extraction && (record.verification.level !== "HIGH" || record.verification.conflicts.length > 0);

    if (needsCatalog && options.catalog && !signal?.aborted) {
      const t0 = Date.now();
      const book = record.verification.book;
      const decision = await options.catalog.lookup(
        {
          isbn: book.isbn,
          title: book.title ?? extraction?.metadata.title ?? null,
          authors: book.authors.length ? book.authors : extraction?.metadata.authors ?? [],
        },
        signal,
      );

      record.timings.catalogMs = Date.now() - t0;

      if (decision.match) {
        record.catalog = decision.match;
        record.verification = verifyBook({ filename: file.filename, extraction, ai: record.ai, catalog: decision.match, thresholds });
      }
    }

    if (!extraction) {
      record.status = "error";
    } else {
      record.status = record.verification.level === "LOW" ? "review" : "identified";
    }

    if (record.aiError && record.status === "review") {
      record.verification.notes.push(`AI: ${record.aiError}`);
    }

    // 4. Кеш (помилки недоступності AI не кешуються — наступного разу буде нова спроба).
    cache.setBook({
      sha256: file.sha256,
      size: file.size,
      mtimeMs: file.mtimeMs,
      extractorVersion: EXTRACTOR_VERSION,
      extraction: record.extraction,
      extractionError: record.extraction ? null : record.errors[0] ?? null,
      aiKey: record.ai ? (cached?.ai === record.ai ? cached.aiKey : fileAiKey) : null,
      ai: record.ai,
      aiCall: record.aiCall,
      verification: record.verification,
      status: record.status,
      updatedAt: new Date().toISOString(),
    });

    logger.info({
      event: "book_processed",
      file: file.relPath,
      format: extraction?.format ?? null,
      metadataSources: extraction?.metadataSources ?? [],
      fromCache: record.fromCache,
      aiUsed: !!record.ai,
      aiModel: record.aiCall?.model ?? null,
      aiDurationMs: record.aiCall?.durationMs ?? null,
      aiAttempts: record.aiCall?.attempts ?? null,
      aiError: record.aiError,
      extractionMs: record.timings.extractionMs,
      confidence: record.verification.score,
      level: record.verification.level,
      author: record.verification.book.authors.join("; ") || null,
      title: record.verification.book.title,
      status: record.status,
      errors: record.errors,
    });

    done++;
    sinceSave++;
    reporter?.bookDone?.(record, done, records.length);

    if (sinceSave >= 25) {
      sinceSave = 0;
      await cache.save();
    }
  }

  await Promise.all(
    records.map(async (record) => {
      if (signal?.aborted) return;

      try {
        await processRecord(record);
      } catch (error) {
        record.status = "error";
        record.errors.push(errorMessage(error));
        logger.error({ event: "book_failed", file: record.file.relPath, error: errorMessage(error) });
      }
    }),
  );

  await cache.save();

  for (const record of records) {
    timings.extractionMs += record.timings.extractionMs;
    timings.inferenceMs += record.timings.inferenceMs;
    timings.catalogMs += record.timings.catalogMs;
  }

  result.interrupted = !!signal?.aborted;
  // Варіанти імені одного автора ("Макс Кідрук" / "Максим Іванович Кідрук") — в одну папку.
  shareIdenticalIdentification(records);
  const libraryAuthors = await listLibraryAuthors(config.outputDir);
  for (const [from, to] of canonicalizeAuthors(records, libraryAuthors)) logger.info({ event: "author_canonical", from, to });
  dropConflictingSeriesIndexes(records);

  result.duplicates = detectDuplicates(records.filter((record) => record.status !== "skipped"));

  // ---------- Організація ----------
  if (options.mode === "organize" && !result.interrupted) {
    const t0 = Date.now();
    result.plan = await planOrganization(records, { outputDir: config.outputDir, duplicateAction: config.duplicateAction });
    result.moves = await executePlan(result.plan, {
      dryRun: options.dryRun,
      journalFile: options.journalFile ?? null,
      ...(signal ? { signal } : {}),
      ...(reporter?.moveDone ? { onMove: reporter.moveDone.bind(reporter) } : {}),
    });

    for (const move of result.moves) {
      logger.info({ event: options.dryRun ? "move_planned" : "move", status: move.status, source: move.source, target: move.target, error: move.error });

      if (move.status === "moved") {
        const record = records.find((item) => item.file.path === move.source);

        if (record) {
          cache.forgetFile(move.source);
          cache.rememberFile(move.target, record.file.size, record.file.mtimeMs, record.file.sha256);
        }
      }
    }

    await cache.save();
    timings.organizeMs = Date.now() - t0;
    result.interrupted = !!signal?.aborted;
  }

  timings.totalMs = Date.now() - started;
  return result;
}

export function relativeTo(base: string, target: string): string {
  const relative = path.relative(base, target);
  return relative.startsWith("..") ? target : relative;
}
