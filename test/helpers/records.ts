import { emptyMetadata } from "../../src/extractors/common.ts";
import type { AiAnalysis, BookRecord, EbookFormat, EmbeddedMetadata, ExtractionResult, ResolvedBook, Verification } from "../../src/types.ts";


export function makeExtraction(format: EbookFormat, metadata: Partial<EmbeddedMetadata> = {}, text = "", extra: Partial<ExtractionResult> = {}): ExtractionResult {
  return {
    format,
    metadata: { ...emptyMetadata(), ...metadata },
    metadataSources: Object.keys(metadata).length ? [`${format}-meta`] : [],
    sections: text ? [{ kind: "title-page", text: text.slice(0, 500) }, { kind: "chapter", text }] : [],
    text,
    textQuality: text.length > 200 ? "good" : text ? "poor" : "empty",
    textIsbns: [],
    warnings: [],
    durationMs: 1,
    ...extra,
  };
}

export function makeAi(overrides: Partial<AiAnalysis> = {}): AiAnalysis {
  return {
    authors: [],
    translators: [],
    title: null,
    series: null,
    seriesNumber: null,
    volume: null,
    standalone: null,
    language: null,
    isbn: null,
    publisher: null,
    year: null,
    edition: null,
    confidence: 0.9,
    evidence: { author: null, title: null, series: null },
    ...overrides,
  };
}

export function makeRecord(
  filePath: string,
  book: Partial<ResolvedBook> | null,
  options: { sha256?: string; format?: EbookFormat; level?: Verification["level"] } = {},
): BookRecord {
  const format = options.format ?? ((filePath.split(".").pop() ?? "txt") as EbookFormat);
  const filename = filePath.split(/[\\/]/).pop() ?? filePath;

  return {
    file: {
      path: filePath,
      relPath: filename,
      filename,
      extension: `.${format}`,
      size: 100,
      mtimeMs: 1,
      sha256: options.sha256 ?? filePath.padEnd(64, "0").slice(0, 64),
      extensionFormat: format,
    },
    detection: { format, zipped: false, extensionMismatch: false, reason: "test" },
    extraction: makeExtraction(format),
    ai: null,
    aiCall: null,
    aiError: null,
    catalog: null,
    verification: book
      ? {
        book: {
          authors: [],
          title: null,
          series: null,
          seriesIndex: null,
          language: null,
          isbn: null,
          publisher: null,
          year: null,
          edition: null,
          translators: [],
          ...book,
        },
        score: options.level === "LOW" ? 0.3 : 0.9,
        level: options.level ?? "HIGH",
        authorScore: 0.9,
        titleScore: 0.9,
        sources: { author: ["embedded"], title: ["embedded"] },
        conflicts: [],
        notes: [],
      }
      : null,
    status: book ? "identified" : "review",
    errors: [],
    fromCache: false,
    timings: { extractionMs: 0, inferenceMs: 0, catalogMs: 0 },
  };
}
