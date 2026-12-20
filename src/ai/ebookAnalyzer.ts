/**
 * AI-аналіз книги через локальну модель. Інтерфейс BookAnalyzer приймає масив книг,
 * тож пакетну обробку можна додати пізніше, не змінюючи модулі витягування метаданих.
 */

import type { AiAnalysis, AiCallInfo, ExtractionResult } from "../types.ts";
import { compareKey, errorMessage, nameMentioned, textContains, truncate } from "../utils/text.ts";
import { BOOK_ANALYSIS_SCHEMA, validateAiResponse } from "./aiSchema.ts";
import type { LmStudioClient } from "./lmStudioClient.ts";


export type AnalysisInput = {
  id: string;
  filename: string;
  extraction: ExtractionResult;
};

export type AnalysisOutcome = {
  id: string;
  analysis: AiAnalysis | null;
  call: AiCallInfo | null;
  error: string | null;
};

export interface BookAnalyzer {
  readonly model: string;
  analyze(inputs: AnalysisInput[], signal?: AbortSignal): Promise<AnalysisOutcome[]>;
}

/** Промпт, стислий для моделей ~4B. Версія входить у ключ кешу. */
export const PROMPT_VERSION = "2026-12-19.3";

export const SYSTEM_PROMPT = `You identify a book from fragments. Input JSON:
- filename: may be wrong or meaningless
- metadata: embedded metadata, may be wrong or empty
- text: start of the book (title page, copyright page, contents, first chapter)

Return only compact JSON on one line. Rules:
1. authors: the real author(s) of the book, as "First Last". NOT translators, editors, illustrators, compilers, or authors of a foreword/introduction/afterword. Put translators in "translators".
2. title: main title only, without subtitle, author, series, volume number, publisher or file format. A chapter heading ("Розділ 1", "Chapter 1") is not a title.
3. Copy names and titles exactly as written in the text, in the same alphabet, only fixing letter case. Never translate or transliterate.
4. Translated books: use the author name and title as printed in the translation (title page, "Назва / Автор ; пер."), not the original-language edition data from the copyright page ("©", "Перекладено за виданням", "Original title").
5. series and seriesNumber only if explicitly stated (e.g. "Book 2", "Серія", "Цикл", "Том 3"). volume: volume number of a multi-volume work. standalone: false if part of a series or multi-volume work, true if clearly standalone, else null.
6. isbn, publisher, year, edition, language (ISO 639-1 code) only if present in the input.
7. Never invent. If a value is not stated in the input, use null (or [] for lists), even if you think you know it.
8. evidence: short exact quotes (max 100 chars) from the input supporting author, title and series; null if none.
9. confidence: 0..1 for authors and title together.`;

type PromptPayload = {
  filename: string;
  metadata: Record<string, unknown>;
  text: string;
};

/** Формує вхідні дані для моделі — лише обмежений фрагмент тексту, а не всю книгу. */
export function buildPromptPayload(input: AnalysisInput, maxChars: number): PromptPayload {
  const { metadata } = input.extraction;
  const compact: Record<string, unknown> = {};

  if (metadata.title) compact.title = metadata.title;
  if (metadata.authors.length) compact.authors = metadata.authors;

  const others = metadata.contributors.filter((item) => item.role !== "author");

  if (others.length) compact.contributors = others.map((item) => `${item.name} (${item.role})`);
  if (metadata.series) compact.series = metadata.seriesIndex ? `${metadata.series} #${metadata.seriesIndex}` : metadata.series;
  if (metadata.language) compact.language = metadata.language;
  if (metadata.isbns.length) compact.isbn = metadata.isbns[0];
  if (metadata.publisher) compact.publisher = metadata.publisher;
  if (metadata.year) compact.year = metadata.year;

  return {
    filename: input.filename,
    metadata: compact,
    text: truncate(input.extraction.text, maxChars),
  };
}

export type AiDecision = { needed: boolean; reason: string };

/**
 * Чи потрібен AI-аналіз. Книги з надійними вбудованими метаданими, які не суперечать тексту,
 * визначаються без звернення до моделі.
 */
export function shouldAnalyze(extraction: ExtractionResult): AiDecision {
  const { metadata, format, textQuality } = extraction;

  if (!metadata.title || !metadata.authors.length) {
    if (extraction.imprint?.title && extraction.imprint.authors.length) {
      return { needed: false, reason: "бібліографічний опис на звороті титулу" };
    }

    return { needed: true, reason: "неповні вбудовані метадані" };
  }

  const textKey = compareKey(extraction.text);
  const titleInText = textContains(textKey, metadata.title);
  const authorInText = metadata.authors.some((author) => nameMentioned(textKey, author));
  const corroborated = titleInText || authorInText;

  if (format === "epub" || format === "fb2") {
    // Метадані цих форматів зазвичай заповнює видавець або укладач — довіряємо, якщо текст їм не суперечить.
    if (textQuality === "good" && !corroborated && extraction.sections.some((section) => section.kind === "title-page")) {
      return { needed: true, reason: "титульна сторінка не підтверджує метадані" };
    }

    return { needed: false, reason: "надійні вбудовані метадані" };
  }

  if (format === "txt" && extraction.metadataSources.includes("txt-header")) {
    return { needed: false, reason: "заголовок з метаданими у тексті" };
  }

  // PDF: властивості документа достатні, лише якщо і назва, і автор є на першій сторінці.
  const firstPage = compareKey((extraction.sections[0]?.text ?? extraction.text).slice(0, 1500));
  const onFirstPage = textContains(firstPage, metadata.title) && metadata.authors.some((author) => nameMentioned(firstPage, author));

  if (format === "pdf" ? onFirstPage : corroborated) {
    return { needed: false, reason: format === "pdf" ? "назва й автор з властивостей PDF є на першій сторінці" : "властивості документа підтверджені текстом" };
  }

  return { needed: true, reason: "властивості документа не підтверджені текстом" };
}

export class LmStudioBookAnalyzer implements BookAnalyzer {
  constructor(
    private readonly client: LmStudioClient,
    private readonly options: { maxInputChars: number },
  ) {}

  get model(): string {
    return this.client.model;
  }

  /** Поки що — один запит на книгу. */
  async analyze(inputs: AnalysisInput[], signal?: AbortSignal): Promise<AnalysisOutcome[]> {
    const outcomes: AnalysisOutcome[] = [];

    for (const input of inputs) {
      // Послідовно: LM Studio працює з одним слотом.
      // eslint-disable-next-line no-await-in-loop
      outcomes.push(await this.analyzeOne(input, signal));
    }

    return outcomes;
  }

  private async analyzeOne(input: AnalysisInput, signal?: AbortSignal): Promise<AnalysisOutcome> {
    const payload = buildPromptPayload(input, this.options.maxInputChars);

    try {
      const result = await this.client.chatJson({
        system: SYSTEM_PROMPT,
        user: JSON.stringify(payload),
        schemaName: "book_identification",
        schema: BOOK_ANALYSIS_SCHEMA,
        maxTokens: 600,
        validate: validateAiResponse,
        label: input.filename,
        ...(signal ? { signal } : {}),
      });

      return {
        id: input.id,
        analysis: result.data,
        call: {
          model: result.model,
          durationMs: result.durationMs,
          attempts: result.attempts,
          promptTokens: result.promptTokens,
          completionTokens: result.completionTokens,
        },
        error: null,
      };
    } catch (error) {
      return { id: input.id, analysis: null, call: null, error: errorMessage(error) };
    }
  }
}
