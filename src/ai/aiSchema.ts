/** JSON-схема відповіді моделі та сувора валідація результату. */

import type { AiAnalysis } from "../types.ts";
import { normalizeIsbn } from "../utils/isbn.ts";
import { dedupeNames, isJunkAuthor, isJunkTitle, normalizePersonName, splitAuthors } from "../utils/names.ts";
import { cleanValue } from "../utils/text.ts";
import { stripQuotes } from "../verify/grounding.ts";


const nullableString = { type: ["string", "null"] };
const nullableInteger = { type: ["integer", "null"] };

export const BOOK_ANALYSIS_SCHEMA = {
  type: "object",
  properties: {
    authors: { type: "array", items: { type: "string" } },
    translators: { type: "array", items: { type: "string" } },
    title: nullableString,
    series: nullableString,
    seriesNumber: { type: ["number", "null"] },
    volume: nullableInteger,
    standalone: { type: ["boolean", "null"] },
    language: nullableString,
    isbn: nullableString,
    publisher: nullableString,
    year: nullableInteger,
    edition: nullableString,
    confidence: { type: "number" },
    evidence: {
      type: "object",
      properties: { author: nullableString, title: nullableString, series: nullableString },
      required: ["author", "title", "series"],
    },
  },
  required: [
    "authors",
    "translators",
    "title",
    "series",
    "seriesNumber",
    "volume",
    "standalone",
    "language",
    "isbn",
    "publisher",
    "year",
    "edition",
    "confidence",
    "evidence",
  ],
} as const;

export class InvalidAiResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidAiResponseError";
  }
}

const NULL_WORDS = new Set(["null", "none", "unknown", "n/a", "na", "-", "—", "невідомо", "немає", "неизвестно", "нет", "not found", "not specified"]);

function optionalString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" && typeof value !== "number") throw new InvalidAiResponseError(`Очікувався рядок, отримано ${typeof value}`);

  const text = cleanValue(value);
  return text && !NULL_WORDS.has(text.toLowerCase()) ? text : null;
}

function optionalNumber(value: unknown, min: number, max: number): number | null {
  if (value === null || value === undefined || value === "") return null;

  const number = typeof value === "number" ? value : Number(String(value).replace(",", "."));

  if (!Number.isFinite(number)) return null;

  return number >= min && number <= max ? number : null;
}

function names(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (typeof value === "string") return splitAuthors(value);
  if (!Array.isArray(value)) throw new InvalidAiResponseError("Поле authors/translators має бути масивом");

  return dedupeNames(
    value
      .map((item) => (typeof item === "string" ? normalizePersonName(item) : null))
      .filter((name): name is string => !!name && !NULL_WORDS.has(name.toLowerCase()) && !isJunkAuthor(name)),
  );
}

/** Перевіряє та нормалізує відповідь моделі. Кидає InvalidAiResponseError для некоректної структури. */
export function validateAiResponse(raw: unknown): AiAnalysis {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new InvalidAiResponseError("Відповідь має бути JSON-об'єктом");
  }

  const value = raw as Record<string, unknown>;

  if (!("authors" in value) && !("title" in value)) {
    throw new InvalidAiResponseError("Відсутні обов'язкові поля authors і title");
  }

  const evidenceRaw = value.evidence && typeof value.evidence === "object" ? (value.evidence as Record<string, unknown>) : {};
  const title = optionalString(value.title);
  const authors = names(value.authors);
  const translators = names(value.translators).filter((translator) => !authors.includes(translator));
  const confidence = optionalNumber(value.confidence, 0, 100);
  const year = optionalNumber(value.year, 1400, new Date().getFullYear() + 1);
  const seriesNumber = optionalNumber(value.seriesNumber, 0, 9999);
  const volume = optionalNumber(value.volume, 1, 999);
  const series = optionalString(value.series);

  return {
    authors,
    translators,
    title: title && !isJunkTitle(title) ? title : null,
    series,
    seriesNumber: series ? seriesNumber : null,
    volume: volume === null ? null : Math.round(volume),
    standalone: typeof value.standalone === "boolean" ? value.standalone : null,
    language: optionalString(value.language),
    isbn: normalizeIsbn(optionalString(value.isbn)),
    publisher: optionalString(value.publisher),
    year: year === null ? null : Math.round(year),
    edition: optionalString(value.edition),
    // Деякі моделі повертають відсотки (0–100).
    confidence: confidence === null ? 0.5 : confidence > 1 ? Math.min(confidence / 100, 1) : confidence,
    evidence: {
      author: stripQuotes(optionalString(evidenceRaw.author)),
      title: stripQuotes(optionalString(evidenceRaw.title)),
      series: stripQuotes(optionalString(evidenceRaw.series)),
    },
  };
}
