import path from "node:path";

import type { AppConfig } from "./config.ts";
import type { PipelineMode, PipelineResult } from "./pipeline.ts";
import type { BookRecord } from "./types.ts";
import { timestamp, writeJsonAtomic } from "./utils/fsutil.ts";


export type ReportSummary = {
  filesFound: number;
  ignored: number;
  identified: number;
  high: number;
  medium: number;
  needsReview: number;
  errors: number;
  skipped: number;
  fromCache: number;
  aiRequests: number;
  aiUsed: number;
  catalogMatches: number;
  identicalGroups: number;
  sameBookGroups: number;
  editionGroups: number;
  possibleDuplicates: number;
  planned: number;
  moved: number;
  moveFailures: number;
};

export function summarize(result: PipelineResult): ReportSummary {
  const count = (predicate: (record: BookRecord) => boolean) => result.records.filter(predicate).length;

  return {
    filesFound: result.scan.files.length,
    ignored: result.scan.ignored,
    identified: count((r) => r.status === "identified"),
    high: count((r) => r.status === "identified" && r.verification?.level === "HIGH"),
    medium: count((r) => r.status === "identified" && r.verification?.level === "MEDIUM"),
    needsReview: count((r) => r.status === "review"),
    errors: count((r) => r.status === "error") + result.scan.errors.length,
    skipped: count((r) => r.status === "skipped"),
    fromCache: count((r) => r.fromCache),
    aiRequests: result.aiRequests,
    aiUsed: count((r) => !!r.ai),
    catalogMatches: count((r) => !!r.catalog),
    identicalGroups: result.scan.identicalGroups.length,
    sameBookGroups: result.duplicates?.sameBook.length ?? 0,
    editionGroups: result.duplicates?.editions.length ?? 0,
    possibleDuplicates: result.duplicates?.possible.length ?? 0,
    planned: result.plan?.moves.length ?? 0,
    moved: result.moves.filter((move) => move.status === "moved").length,
    moveFailures: result.moves.filter((move) => move.status === "failed").length,
  };
}

/** JSON-звіт без вмісту книг: лише метадані обробки. */
export function buildReport(result: PipelineResult, context: { mode: PipelineMode; dryRun: boolean; config: AppConfig; model: string | null }) {
  const destinations = new Map(result.moves.map((move) => [move.source, move]));
  const skipped = new Map((result.plan?.skipped ?? []).map((skip) => [skip.source, skip.reason]));
  const inferenceCount = result.records.filter((record) => record.timings.inferenceMs > 0).length;

  return {
    generatedAt: new Date().toISOString(),
    mode: context.mode,
    dryRun: context.dryRun,
    interrupted: result.interrupted,
    input: context.config.inputDir,
    output: context.config.outputDir,
    model: context.model,
    aiDisabledReason: result.aiDisabledReason,
    thresholds: context.config.confidence,
    timings: {
      ...result.timings,
      avgInferenceMs: inferenceCount ? Math.round(result.timings.inferenceMs / inferenceCount) : 0,
    },
    summary: summarize(result),
    books: result.records.map((record) => {
      const move = destinations.get(record.file.path);
      const verification = record.verification;

      return {
        file: record.file.relPath,
        path: record.file.path,
        sha256: record.file.sha256,
        size: record.file.size,
        format: record.extraction?.format ?? record.detection.format,
        formatNote: record.detection.extensionMismatch ? record.detection.reason : undefined,
        encoding: record.extraction?.encoding,
        metadataSources: record.extraction?.metadataSources ?? [],
        textQuality: record.extraction?.textQuality ?? null,
        pdf: record.extraction?.pdf,
        fromCache: record.fromCache,
        ai: record.ai
          ? {
            model: record.aiCall?.model ?? null,
            durationMs: record.aiCall?.durationMs ?? null,
            attempts: record.aiCall?.attempts ?? null,
            promptTokens: record.aiCall?.promptTokens ?? null,
            completionTokens: record.aiCall?.completionTokens ?? null,
            selfConfidence: record.ai.confidence,
            evidence: record.ai.evidence,
          }
          : null,
        aiError: record.aiError,
        catalog: record.catalog ? { provider: record.catalog.record.provider, score: record.catalog.score, query: record.catalog.query } : null,
        status: record.status,
        confidence: verification ? { score: verification.score, level: verification.level, author: verification.authorScore, title: verification.titleScore } : null,
        sources: verification?.sources ?? null,
        book: verification?.book ?? null,
        destination: move?.target ?? null,
        moveStatus: move?.status ?? (skipped.has(record.file.path) ? "skipped" : null),
        moveNote: move?.error ?? move?.reason ?? skipped.get(record.file.path) ?? null,
        conflicts: verification?.conflicts ?? [],
        notes: verification?.notes ?? [],
        warnings: record.extraction?.warnings ?? [],
        errors: record.errors,
        timings: record.timings,
      };
    }),
    duplicates: result.duplicates,
    identicalFiles: result.scan.identicalGroups.map((group) => group.map((file) => file.path)),
    scanErrors: result.scan.errors,
  };
}

export async function writeReport(reportDir: string, report: ReturnType<typeof buildReport>, file?: string): Promise<string> {
  const target = file ? path.resolve(file) : path.join(reportDir, `ebook-report-${timestamp()}.json`);
  await writeJsonAtomic(target, report);
  return target;
}
