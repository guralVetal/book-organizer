import type { EmbeddedMetadata, TextQuality, TextSection, TextSectionKind } from "../types.ts";
import { findIsbns } from "../utils/isbn.ts";
import { dedupeNames, isJunkAuthor, isJunkTitle } from "../utils/names.ts";
import { cleanValue, compareKey, normalizeText, truncate } from "../utils/text.ts";
import { toTitleCasing } from "../verify/grounding.ts";


export function emptyMetadata(): EmbeddedMetadata {
  return {
    title: null,
    authors: [],
    contributors: [],
    language: null,
    isbns: [],
    identifiers: [],
    publisher: null,
    year: null,
    series: null,
    seriesIndex: null,
    genres: [],
    description: null,
    edition: null,
    cover: null,
  };
}

/** Прибирає «сміттєві» значення (Untitled, Administrator…) і дублікати. */
/**
 * Видавнича серія ("Серія «Художня література»", "#PROBusiness", "Бібліотека світової класики")
 * не є циклом творів і не повинна ставати папкою.
 */
export function isPublisherSeries(series: string | null | undefined): boolean {
  if (!series) return false;

  return /^\s*[#(]|сері[яї]|series|бібліотек|библиотек|library|колекці|коллекци|collection|бестселер|bestseller|художня література|класика|classics|проза|imprint|business/iu.test(series);
}

export function cleanSeries(series: string | null | undefined): string | null {
  const value = cleanValue(series);
  return value && !isPublisherSeries(value) ? value : null;
}

const LATIN_TO_CYRILLIC: Record<string, string> = {
  A: "А", B: "В", C: "С", E: "Е", H: "Н", I: "І", K: "К", M: "М", O: "О", P: "Р", T: "Т", X: "Х",
  a: "а", c: "с", e: "е", i: "і", o: "о", p: "р", x: "х", y: "у",
};

/** "Xронос" (латинська X) → "Хронос": латинські двійники в кириличному слові. */
export function fixHomoglyphs(value: string): string {
  return value.replace(/[\p{L}]+/gu, (word) =>
    /\p{Script=Cyrillic}/u.test(word) && /\p{Script=Latin}/u.test(word) ? [...word].map((char) => LATIN_TO_CYRILLIC[char] ?? char).join("") : word,
  );
}

/** Жанрові та службові слова в полі автора: "Коцюбинський Проза" → "Коцюбинський". */
const AUTHOR_NOISE = /\s+(?:проза|поезія|поезії|вірші|твори|вибране|збірка|збірник|романи|оповідання|п'єси|collection|works|poems)$/iu;

function cleanAuthor(name: string): string {
  return fixHomoglyphs(name.replace(AUTHOR_NOISE, "").trim());
}

/** "Дорогою ціною (збірка оповідань)" → "Дорогою ціною": описові дужки не є частиною назви. */
export function stripGenreParenthetical(title: string): string {
  return title.replace(/\s*[([](?:збірка|збірник|роман|повість|повісті|оповідання|новели|вірші|поезії|п'єса|драма|казка|казки|вибране|novel|a novel|short stories|stories)[^)\]]*[)\]]\s*$/iu, "").trim() || title;
}

/** "Делілло Дон. Зеро К" → "Зеро К": ім'я автора на початку назви. */
export function stripAuthorFromTitle(title: string, authors: string[]): string {
  const match = /^(.{3,60}?)[.:]\s+(\S.*)$/u.exec(title);

  if (!match?.[1] || !match[2]) return title;

  const prefix = compareKey(match[1]).split(" ").sort().join(" ");

  return authors.some((author) => compareKey(author).split(" ").sort().join(" ") === prefix) ? match[2] : title;
}

export function sanitizeMetadata(metadata: EmbeddedMetadata): EmbeddedMetadata {
  const rawTitle = cleanValue(metadata.title);
  const authorsRaw = metadata.authors.map(cleanAuthor);
  const fixedTitle = rawTitle ? stripGenreParenthetical(stripAuthorFromTitle(fixHomoglyphs(rawTitle), authorsRaw)) : null;
  const title = fixedTitle && !isJunkTitle(fixedTitle) ? toTitleCasing(fixedTitle) : null;
  const titleKey = title ? compareKey(title) : null;
  // Автор, що збігається з назвою, — помилка заповнення метаданих.
  const notTitle = (name: string) => !titleKey || compareKey(name) !== titleKey;
  const series = cleanSeries(metadata.series);

  return {
    ...metadata,
    title,
    authors: dedupeNames(authorsRaw.filter((name) => !isJunkAuthor(name) && notTitle(name))),
    contributors: metadata.contributors.filter((contributor) => !isJunkAuthor(contributor.name)),
    language: normalizeLanguage(metadata.language),
    isbns: [...new Set(metadata.isbns)],
    publisher: cleanValue(metadata.publisher),
    series,
    seriesIndex: series ? metadata.seriesIndex : null,
    description: metadata.description ? truncate(normalizeText(metadata.description), 1000) : null,
  };
}

export function parseYear(value: unknown): number | null {
  const match = /\b(1[5-9]\d\d|20\d\d)\b/.exec(String(value ?? ""));

  if (!match?.[1]) return null;

  const year = Number(match[1]);
  return year <= new Date().getFullYear() + 1 ? year : null;
}

export function parseSeriesIndex(value: unknown): number | null {
  const number = Number(String(value ?? "").replace(",", "."));
  return Number.isFinite(number) && number > 0 && number < 10000 ? number : null;
}

const LANGUAGE_ALIASES: Record<string, string> = {
  ukr: "uk",
  ua: "uk",
  ukrainian: "uk",
  українська: "uk",
  eng: "en",
  english: "en",
  rus: "ru",
  russian: "ru",
  pol: "pl",
  polish: "pl",
  ger: "de",
  deu: "de",
  fre: "fr",
  fra: "fr",
};

/** "uk-UA" → "uk", "ukr" → "uk". */
export function normalizeLanguage(value: string | null | undefined): string | null {
  const raw = cleanValue(value)?.toLowerCase();

  if (!raw || raw === "und" || raw === "unknown") return null;

  const primary = raw.split(/[-_]/)[0] ?? raw;
  return LANGUAGE_ALIASES[primary] ?? (/^[a-z]{2,3}$/.test(primary) ? primary : null);
}

const SECTION_LIMITS: Record<TextSectionKind, number> = {
  "title-page": 2500,
  copyright: 2000,
  toc: 1200,
  chapter: Number.POSITIVE_INFINITY,
  body: Number.POSITIVE_INFINITY,
};

const SECTION_ORDER: TextSectionKind[] = ["title-page", "copyright", "toc", "chapter", "body"];

/** Збирає обмежений текст у пріоритетному порядку: титул → копірайт → зміст → перший розділ. */
export function assembleText(sections: TextSection[], maxChars: number): string {
  const ordered = [...sections].sort((a, b) => SECTION_ORDER.indexOf(a.kind) - SECTION_ORDER.indexOf(b.kind));
  const parts: string[] = [];
  let total = 0;

  for (const section of ordered) {
    const remaining = maxChars - total;

    if (remaining <= 50) break;

    const text = truncate(section.text, Math.min(SECTION_LIMITS[section.kind], remaining));

    if (!text) continue;

    parts.push(text);
    total += text.length + 2;
  }

  return parts.join("\n\n");
}

const COPYRIGHT_PATTERN = /©|\(c\)\s*\d{4}|copyright|isbn|all rights reserved|усі права|все права|wszelkie prawa|удк|ббк|видавництв|издательств|переклад з|перевод с|translated (?:from|by)/i;
const TOC_PATTERN = /^(?:зміст|содержание|contents|table of contents|spis treści|оглавление)\s*$/im;

/** Класифікує фрагмент тексту на початку книги. */
export function classifySection(text: string, position: number, hint = ""): TextSectionKind {
  if (/\b(toc|contents|nav)\b/i.test(hint) || TOC_PATTERN.test(text.slice(0, 300))) return "toc";
  if (text.length < 3000 && COPYRIGHT_PATTERN.test(text)) return "copyright";
  // Обкладинка, шмуцтитул і титул — кілька перших коротких сторінок.
  if (position < 3 && text.length < 1500) return "title-page";

  return "chapter";
}

/** Оцінка якості витягнутого тексту: частка літер і наявність осмисленого обсягу. */
export function textQuality(text: string): TextQuality {
  const compact = text.replace(/\s+/g, "");

  if (compact.length < 20) return "empty";

  const letters = (compact.match(/\p{L}/gu) ?? []).length;
  const replacement = (compact.match(/\ufffd/g) ?? []).length;

  if (letters / compact.length < 0.5 || replacement / compact.length > 0.02 || compact.length < 200) return "poor";

  return "good";
}

export function textIsbns(text: string): string[] {
  return findIsbns(text);
}

export function finishSections(sections: TextSection[]): TextSection[] {
  return sections.map((section) => ({ ...section, text: normalizeText(section.text) })).filter((section) => section.text.length > 0);
}
