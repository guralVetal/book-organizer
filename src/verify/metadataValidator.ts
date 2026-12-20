/**
 * Поєднує вбудовані метадані, титульну сторінку, текст, AI-аналіз і дані каталогів
 * в остаточний опис книги з власною оцінкою впевненості.
 */

import path from "node:path";

import type { AiAnalysis, CatalogMatch, ExtractionResult, FieldCandidate, FieldSourceName, ResolvedBook, Verification } from "../types.ts";
import { authorsSimilarity, dedupeNames, isJunkAuthor, normalizePersonName, sameAuthor } from "../utils/names.ts";
import { compareKey, nameMentioned, textContains, titleSimilarity } from "../utils/text.ts";
import { combineScores, levelFor, resolveField, SOURCE_WEIGHTS, type Thresholds } from "./confidence.ts";
import { cleanSeries, stripAuthorFromTitle, stripGenreParenthetical } from "../extractors/common.ts";
import { findNativeCounterpart, type NativeCounterpart } from "./translation.ts";
import { filenameTitle, parseFilenameHint } from "./filenameHint.ts";
import { GIVEN_NAMES } from "../utils/givenNames.ts";
import {
  fuzzyMentioned,
  fuzzyNameMatch,
  groundingContext,
  groundValue,
  mainTitle,
  scriptOf,
  stripQuotes,
  toTitleCasing,
  translitKey,
  tokenSet,
  volumeFromText,
  type GroundingContext,
  type GroundingLevel,
} from "./grounding.ts";


const LEVEL_ORDER: GroundingLevel[] = ["none", "fuzzy", "corrected", "exact"];

const DISPLAY_PRIORITY: FieldSourceName[] = ["embedded", "imprint", "ai", "catalog", "filename"];

function expandSurname(name: string, text: string): string | null {
  if (name.includes(" ") || name.length < 4) return null;

  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const word = "(\\p{Lu}\\p{Ll}+)";
  // "Михайло Коцюбинський" або "Коцюбинський Михайло"; ім'я має бути відомим (не персонаж чи початок речення).
  const patterns = [
    new RegExp(`(?:^|[^\\p{L}])${word}\\s+${escaped}(?![\\p{L}])`, "gu"),
    new RegExp(`(?:^|[^\\p{L}])${escaped}\\s+${word}(?![\\p{L}])`, "gu"),
  ];

  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const given = match[1];
      if (given && GIVEN_NAMES.has(compareKey(given))) return `${given} ${name}`;
    }
  }

  return null;
}

function splitAuthorsSafe(names: string[]): string[] {
  return names.map((name) => normalizePersonName(name)).filter((name): name is string => !!name && !isJunkAuthor(name));
}

/** Значення записане іншим алфавітом, ніж текст книги (оригінал замість перекладу). */
function otherScript(value: string, context: GroundingContext): boolean {
  const script = scriptOf(value);
  return !!script && !!context.script && script !== context.script;
}

/** "Stacy Willingham" і "Стейсі Віллінґем" — одна людина. */
function sameAuthorsAcrossScripts(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((name) => b.some((other) => fuzzyNameMatch(name, other)));
}

/** Приголосний «кістяк» імен: "Philip Reeve" і "Филип Рив" → "flp rv". Голосні при транслітерації найбільше розходяться. */
function sameConsonants(a: string[], b: string[]): boolean {
  const skeleton = (name: string) =>
    translitKey(name)
      .split(" ")
      .map((word) => word.replace(/[aeiouy]/g, ""))
      .filter((word) => word.length >= 2)
      .join(" ");

  return a.length === b.length && a.every((name, index) => skeleton(name).length >= 4 && skeleton(name) === skeleton(b[index] ?? ""));
}

function weakestLevel(levels: GroundingLevel[]): GroundingLevel {
  return levels.reduce((weakest, level) => (LEVEL_ORDER.indexOf(level) < LEVEL_ORDER.indexOf(weakest) ? level : weakest), "exact" as GroundingLevel);
}

function groundedWeight(level: GroundingLevel): number {
  if (level === "exact" || level === "corrected") return SOURCE_WEIGHTS.aiGrounded;
  if (level === "fuzzy") return SOURCE_WEIGHTS.aiFuzzy;

  return SOURCE_WEIGHTS.aiUngrounded;
}

export type VerifyInput = {
  filename: string;
  extraction: ExtractionResult | null;
  ai: AiAnalysis | null;
  catalog: CatalogMatch | null;
  thresholds: Thresholds;
};

type Entry<V> = { candidate: FieldCandidate; value: V };

const SOURCE_LABEL: Record<FieldSourceName, string> = {
  embedded: "вбудовані метадані",
  imprint: "бібліографічний опис",
  ai: "AI",
  catalog: "каталог",
  text: "текст",
  filename: "ім'я файлу",
};

export function verifyBook(input: VerifyInput): Verification {
  const { extraction, ai, catalog } = input;
  const metadata = extraction?.metadata;
  const format = extraction?.format ?? "txt";
  const notes: string[] = [];
  const conflictsText: string[] = [];

  const titlePageText = [
    ...(extraction?.sections ?? []).filter((section) => section.kind === "title-page" || section.kind === "copyright").map((section) => section.text),
    // У PDF титул — перша сторінка, навіть якщо на ній уже починається текст.
    ...(format === "pdf" && extraction?.sections[0] && extraction.sections[0].kind !== "title-page" ? [extraction.sections[0].text.slice(0, 1500)] : []),
  ].join("\n");
  const titlePageKey = compareKey(titlePageText);
  let counterpart: NativeCounterpart | null = null;
  const textKey = compareKey(extraction?.text ?? "");
  const filenameKey = compareKey(path.parse(input.filename.replace(/\.fb2\.zip$/i, "")).name.replace(/[_.]+/g, " "));
  // Усе, що бачила модель: якщо значення AI тут відсутнє — воно, ймовірно, вигадане.
  const inputKey = [textKey, filenameKey, compareKey(JSON.stringify(metadata ?? {}))].join(" ");
  const grounding = groundingContext(inputKey, `${extraction?.text ?? ""}\n${input.filename}`);

  // Властивості PDF часто сміттєві ("Microsoft Word - doc1"), але якщо і назва, і автор надруковані на титулі —
  // це справжні метадані видання, і їм можна довіряти як EPUB.
  const pdfConfirmed =
    format === "pdf" &&
    !!metadata?.title &&
    !!metadata.authors.length &&
    textContains(titlePageKey, metadata.title) &&
    metadata.authors.some((author) => nameMentioned(titlePageKey, author));
  const embeddedWeight = metadata
    ? (pdfConfirmed ? SOURCE_WEIGHTS.embedded.epub : SOURCE_WEIGHTS.embedded[format]) * (extraction?.metadataSources.includes("fb2-regex") ? 0.7 : 1)
    : 0;
  const nonAuthors = (metadata?.contributors ?? []).filter((item) => item.role !== "author").map((item) => item.name);

  const hint = parseFilenameHint(input.filename);

  // ---------- Автори ----------
  const authorEntries: Array<Entry<string[]>> = [];

  if (metadata?.authors.length) {
    authorEntries.push({ candidate: { source: "embedded", value: metadata.authors.join("; "), weight: embeddedWeight }, value: metadata.authors });
  }

  const imprint = extraction?.imprint ?? null;

  if (imprint?.authors.length) {
    authorEntries.push({ candidate: { source: "imprint", value: imprint.authors.join("; "), weight: SOURCE_WEIGHTS.imprint }, value: imprint.authors });
  }

  if (ai?.authors.length) {
    // Перекладача чи редактора не можна вважати автором.
    const aiAuthors = ai.authors.filter((name) => !nonAuthors.some((other) => sameAuthor(other, name)));

    if (aiAuthors.length < ai.authors.length) {
      notes.push("AI назвав автором перекладача або редактора — відкинуто");
    }

    if (aiAuthors.length) {
      // Цитату можна використати для виправлення лише одного автора.
      const evidence = aiAuthors.length === 1 ? ai.evidence.author : null;
      const grounded = aiAuthors.map((name) => groundValue(name, evidence, grounding, true));
      let names = grounded.map((item) => item.value);
      let level = weakestLevel(grounded.map((item) => item.level));
      let weight = groundedWeight(level);

      let foreign = level !== "none" && names.some((name) => otherScript(name, grounding));
      const hasNative = authorEntries.length > 0;

      if (foreign && !hasNative && grounding.script) {
        // На титулі часто є і оригінал, і переклад: "LISA TADDEO" / "ЛІЗА ТАДДЕО".
        counterpart = findNativeCounterpart(names, titlePageText, grounding.script);

        if (counterpart) {
          notes.push(`Автора від AI замінено варіантом мовою видання з титулу: ${names.join("; ")} → ${counterpart.authors.join("; ")}`);
          names = counterpart.authors;
          level = "corrected";
          weight = groundedWeight(level);
          foreign = false;
        }
      }

      // "Philip Reeve" від AI, "Филип Рив" в імені файлу — той самий автор, беремо написання мовою видання.
      const hintNames = hint?.authors.length ? splitAuthorsSafe(hint.authors) : [];

      const aiInOtherScript = names.some((name) => scriptOf(name) !== null && grounding.script !== null && scriptOf(name) !== grounding.script);

      if ((foreign || aiInOtherScript) && hintNames.length && hintNames.every((name) => !otherScript(name, grounding)) && (sameAuthorsAcrossScripts(names, hintNames) || sameConsonants(names, hintNames))) {
        notes.push(`Автора від AI замінено написанням з імені файлу: ${names.join("; ")} → ${hintNames.join("; ")}`);
        names = hintNames;
        level = level === "none" ? "fuzzy" : level;
        weight = groundedWeight(level);
        foreign = false;
      }

      if (foreign) {
        weight = Math.min(weight, SOURCE_WEIGHTS.aiOtherScript);
        notes.push(hasNative ? "Автора від AI мовою оригіналу проігноровано: є варіант мовою видання" : "Автора від AI подано мовою оригіналу, а не мовою видання");
      }

      if (level === "none") notes.push("Автора від AI не знайдено у вхідних даних");
      if (level === "corrected") notes.push(`Автора від AI виправлено за цитатою: ${aiAuthors.join("; ")} → ${names.join("; ")}`);
      if (ai.confidence < 0.5) weight *= 0.7;

      if (!(foreign && hasNative)) {
        authorEntries.push({ candidate: { source: "ai", value: names.join("; "), weight }, value: names });
      }
    }
  }

  if (catalog?.record.authors.length) {
    const weight = catalog.score >= 0.9 ? SOURCE_WEIGHTS.catalogStrong : SOURCE_WEIGHTS.catalogWeak;
    authorEntries.push({ candidate: { source: "catalog", value: catalog.record.authors.join("; "), weight }, value: catalog.record.authors });
  }

  if (hint?.authors.length) {
    const names = splitAuthorsSafe(hint.authors);
    if (names.length) authorEntries.push({ candidate: { source: "filename", value: names.join("; "), weight: SOURCE_WEIGHTS.filenameParsed }, value: names });
  }

  addCorroboration(
    authorEntries,
    (names, key) => names.some((name) => nameMentioned(key, name) || fuzzyMentioned(tokenSet(key), name)),
    titlePageKey,
    textKey,
    filenameKey,
  );

  const authors = resolveField(authorEntries, (a, b) => authorsSimilarity(a, b) >= 0.85 || sameAuthorsAcrossScripts(a, b), DISPLAY_PRIORITY);
  const searchText = `${titlePageText}\n${(extraction?.text ?? "").slice(0, 6000)}`;

  // "Hermann Hesse" у метаданих української книги — шукаємо, як ім'я надруковано в самій книзі.
  if (authors.value?.length && grounding.script && authors.value.every((name) => otherScript(name, grounding))) {
    const native = findNativeCounterpart(authors.value, searchText, grounding.script);

    if (native) {
      notes.push(`Ім'я автора подано так, як у тексті книги: ${authors.value.join("; ")} → ${native.authors.join("; ")}`);
      authors.value = native.authors;
      // Ім'я знайдено в тексті книги — це підтвердження, навіть якщо модель записала його латиницею.
      const onTitlePage = native.authors.every((name) => nameMentioned(titlePageKey, name));
      const textWeight = onTitlePage ? SOURCE_WEIGHTS.textTitlePage : SOURCE_WEIGHTS.textBody;
      authors.score = Math.max(authors.score, 1 - (1 - SOURCE_WEIGHTS.aiFuzzy) * (1 - textWeight));
    }
  }

  // Лише прізвище ("Коцюбинський") — доповнюємо ім'ям з тексту ("Михайло Коцюбинський").
  if (authors.value?.length) {
    // Лише титул і початок книги: у тексті роману ім'я поруч із прізвищем може належати персонажу.
    const headText = `${titlePageText}\n${(extraction?.text ?? "").slice(0, 1500)}`;
    authors.value = authors.value.map((name) => expandSurname(name, headText) ?? name);
  }

  // ---------- Назва ----------
  const titleEntries: Array<Entry<string>> = [];

  // Ім'я автора перед назвою ("Кові - Сім звичок…", "Карма Браун: Рецепт…") не є частиною назви.
  const knownAuthors = [...(authors.value as string[] | null ?? []), ...(ai?.authors ?? []), ...(hint?.authors ?? []), ...(metadata?.authors ?? [])];

  if (metadata?.title) {
    const embeddedTitle = stripGenreParenthetical(stripAuthorFromTitle(metadata.title, knownAuthors));
    titleEntries.push({ candidate: { source: "embedded", value: embeddedTitle, weight: embeddedWeight }, value: embeddedTitle });
  }

  if (imprint?.title) {
    titleEntries.push({ candidate: { source: "imprint", value: imprint.title, weight: SOURCE_WEIGHTS.imprint }, value: imprint.title });
  }

  if (hint?.title) {
    titleEntries.push({ candidate: { source: "filename", value: hint.title, weight: SOURCE_WEIGHTS.filenameParsed }, value: hint.title });
  } else {
    // "Тут усі брешуть.epub": ім'я файлу без автора, але саме так назва надрукована на титулі.
    const stemTitle = filenameTitle(input.filename);

    const headKey = compareKey(`${titlePageText}\n${(extraction?.text ?? "").slice(0, 1500)}`);

    // Або: модель дала назву мовою оригіналу, а українська є лише в імені файлу (обкладинка — картинка).
    const aiForeignTitle = !!ai?.title && otherScript(ai.title, grounding);

    if (stemTitle && (textContains(headKey, stemTitle) || aiForeignTitle)) {
      titleEntries.push({ candidate: { source: "filename", value: stemTitle, weight: SOURCE_WEIGHTS.filenameParsed }, value: stemTitle });
    }
  }

  if (ai?.title) {
    const aiTitle = stripGenreParenthetical(stripAuthorFromTitle(ai.title, knownAuthors));
    let grounded = groundValue(aiTitle, ai.evidence.title, grounding, false);
    const main = mainTitle(aiTitle);

    // Підзаголовок у назві папки зайвий: якщо основна назва дослівно є в тексті — беремо її.
    if (main !== aiTitle && textContains(inputKey, main)) {
      grounded = { value: main, level: grounded.level === "none" ? "fuzzy" : "exact" };
    }

    let weight = groundedWeight(grounded.level);

    let foreign = grounded.level !== "none" && otherScript(grounded.value, grounding);
    const hasNative = titleEntries.some((entry) => entry.candidate.source !== "filename" || !otherScript(entry.value, grounding));

    if (foreign && !hasNative && counterpart?.title) {
      notes.push(`Назву від AI замінено варіантом мовою видання з титулу: ${grounded.value} → ${counterpart.title}`);
      grounded = { value: counterpart.title, level: "corrected" };
      weight = groundedWeight(grounded.level);
      foreign = false;
    }

    if (foreign) {
      weight = Math.min(weight, SOURCE_WEIGHTS.aiOtherScript);
      notes.push(hasNative ? "Назву від AI мовою оригіналу проігноровано: є варіант мовою видання" : "Назву від AI подано мовою оригіналу, а не мовою видання");
    }

    if (grounded.level === "none") notes.push("Назву від AI не знайдено у вхідних даних");
    if (grounded.level === "corrected") notes.push(`Назву від AI виправлено за цитатою: ${ai.title} → ${grounded.value}`);
    if (ai.confidence < 0.5) weight *= 0.7;

    if (!(foreign && hasNative)) {
      titleEntries.push({ candidate: { source: "ai", value: grounded.value, weight }, value: grounded.value });
    }
  }

  if (catalog?.record.title) {
    const weight = catalog.score >= 0.9 ? SOURCE_WEIGHTS.catalogStrong : SOURCE_WEIGHTS.catalogWeak;
    titleEntries.push({ candidate: { source: "catalog", value: catalog.record.title, weight }, value: catalog.record.title });
  }

  addCorroboration(titleEntries, (title, key) => textContains(key, title), titlePageKey, textKey, filenameKey);

  const title = resolveField(titleEntries, sameTitle, DISPLAY_PRIORITY);

  for (const [label, field] of [["Автор", authors], ["Назва", title]] as const) {
    for (const conflict of field.conflicts) {
      const sources = [...new Set(conflict.candidates.map((candidate) => SOURCE_LABEL[candidate.source]))].join(", ");
      const value = Array.isArray(conflict.value) ? conflict.value.join("; ") : String(conflict.value);
      conflictsText.push(`${label}: альтернатива «${value}» (${sources})`);
    }
  }

  // ---------- Інші поля ----------
  const book = resolveOtherFields(input, (authors.value as string[] | null) ?? [], displayTitle(title.value as string | null), inputKey, textKey);

  let authorScore = authors.score;
  let titleScore = title.score;

  if (!book.authors.length) {
    authorScore = 0;
    notes.push("Автора не визначено");
  }

  if (!book.title) {
    titleScore = 0;
    notes.push("Назву не визначено");
  }

  let score = combineScores(authorScore, titleScore);

  // Витяг, довідка, рахунок на 1–5 сторінок — особистий документ, а не книга: лише на ручну перевірку.
  if (book.title && PERSONAL_DOCUMENT.test(book.title) && (extraction?.pdf?.pageCount ?? 99) <= 5) {
    notes.push("Схоже на особистий документ, а не книгу — не переміщується автоматично");
    score = Math.min(score, input.thresholds.medium - 0.01);
  }

  if (extraction?.textQuality === "empty" && !metadata?.title) {
    notes.push("Текст не витягнуто, а метаданих немає");
  }

  if (!extraction) {
    score = 0;
  }

  score = Math.round(score * 1000) / 1000;

  return {
    book,
    score,
    level: levelFor(score, input.thresholds),
    authorScore: Math.round(authorScore * 1000) / 1000,
    titleScore: Math.round(titleScore * 1000) / 1000,
    sources: { author: authors.sources, title: title.sources },
    conflicts: conflictsText,
    notes,
  };
}

function addCorroboration<V>(
  entries: Array<Entry<V>>,
  matches: (value: V, key: string) => boolean,
  titlePageKey: string,
  textKey: string,
  filenameKey: string,
): void {
  for (const entry of [...entries]) {
    if (titlePageKey && matches(entry.value, titlePageKey)) {
      entries.push({ candidate: { source: "text", value: "title-page", weight: SOURCE_WEIGHTS.textTitlePage }, value: entry.value });
    } else if (textKey && matches(entry.value, textKey)) {
      entries.push({ candidate: { source: "text", value: "text", weight: SOURCE_WEIGHTS.textBody }, value: entry.value });
    }

    if (filenameKey && (matches(entry.value, filenameKey) || translitContains(filenameKey, entry.value))) {
      entries.push({ candidate: { source: "filename", value: "filename", weight: SOURCE_WEIGHTS.filename }, value: entry.value });
    }
  }
}

const PERSONAL_DOCUMENT = /^(?:витяг|довідка|справка|выписка|рахунок|счет|счёт|квитанція|квитанция|договір|договор|заява|заявление|акт|посвідчення|паспорт|invoice|receipt|statement|certificate)(?!\p{L})/iu;

/** Та сама назва: схожі рядки або повна назва з номером/підзаголовком ("2010: Друга одіссея" / "Друга одіссея"). */
function sameTitle(a: string, b: string): boolean {
  if (titleSimilarity(a, b) >= 0.85) return true;

  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  const short = compareKey(shorter);
  const long = compareKey(longer);

  return short.length >= 5 && short.split(" ").length >= 2 && (long.endsWith(` ${short}`) || long.startsWith(`${short} `)) && /[:.;]/.test(longer);
}

/** Транслітероване ім'я файлу: "Zviyani-Vitrom-tom-1" містить "Звіяні вітром". */
function translitContains(filenameKey: string, value: unknown): boolean {
  if (typeof value !== "string") return false;

  const needle = translitKey(value).replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
  const haystack = ` ${translitKey(filenameKey).replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim()} `;

  return needle.length >= 6 && haystack.includes(` ${needle} `);
}

/** Рекламний підзаголовок англомовних видань: ": An absolutely gripping psychological thriller…". */
const MARKETING_SUBTITLE = /\s*[:\-–—]\s+(?:an?|the)\s+[^:]*\b(?:thriller|novel|romance|mystery|bestseller|page-turner|gripping|unputdownable|twists?)\b[^:]*$/iu;

/** Назва для показу й імені папки: без реклами, не ВЕЛИКИМИ літерами. */
function displayTitle(title: string | null): string | null {
  if (!title) return title;

  return toTitleCasing(title.replace(MARKETING_SUBTITLE, "").trim() || title);
}

function resolveOtherFields(input: VerifyInput, authors: string[], title: string | null, inputKey: string, textKey: string): ResolvedBook {
  const { extraction, ai, catalog } = input;
  const metadata = extraction?.metadata;
  const record = catalog?.record;

  // Серія від AI приймається, лише якщо її назва є у вхідних даних.
  const aiSeries = ai?.series && textContains(inputKey, ai.series) ? cleanSeries(ai.series) : null;
  let series = metadata?.series ?? aiSeries ?? record?.series ?? null;
  let seriesIndex = metadata?.series ? metadata.seriesIndex : aiSeries ? ai?.seriesNumber ?? null : null;

  // Номер з цитати: "Saga o Wiedźminie. Tom 1" (лише якщо цитата справді є в тексті).
  const seriesQuote = stripQuotes(ai?.evidence.series ?? null);

  if (aiSeries && seriesIndex === null && seriesQuote && textContains(inputKey, seriesQuote)) {
    seriesIndex = volumeFromText(seriesQuote);
  }

  // Багатотомне видання без назви серії: "Том 2" (якщо номер тому ще не в назві: "Темна вежа III").
  if (!series && ai?.volume && title && !/(?:\s|^)(?:\d{1,3}|[IVXLC]{1,6})\.?$/u.test(title)) {
    series = title;
    seriesIndex = ai.volume;
  }

  // Серія, що дорівнює назві, — не цикл, а повтор назви.
  if (series && title && compareKey(series) === compareKey(title) && !ai?.volume) {
    series = null;
    seriesIndex = null;
  }

  const knownIsbns = new Set([...(metadata?.isbns ?? []), ...(extraction?.textIsbns ?? [])]);
  const aiIsbn = ai?.isbn && knownIsbns.has(ai.isbn) ? ai.isbn : null;
  const aiYear = ai?.year && textKey.includes(String(ai.year)) ? ai.year : null;

  const translators = dedupeNames([
    ...(metadata?.contributors ?? []).filter((item) => item.role === "translator").map((item) => item.name),
    ...(ai?.translators ?? []),
  ]).filter((name) => !authors.some((author) => sameAuthor(author, name)));

  return {
    authors,
    title,
    series,
    seriesIndex,
    language: metadata?.language ?? ai?.language?.toLowerCase().slice(0, 2) ?? record?.language ?? null,
    isbn: metadata?.isbns[0] ?? extraction?.textIsbns[0] ?? aiIsbn ?? record?.isbns[0] ?? null,
    publisher: metadata?.publisher ?? (ai?.publisher && textContains(inputKey, ai.publisher) ? ai.publisher : null) ?? record?.publisher ?? null,
    year: metadata?.year ?? aiYear ?? record?.year ?? null,
    edition: metadata?.edition ?? ai?.edition ?? null,
    translators,
  };
}
