import type { EmbeddedMetadata, TextQuality, TextSection, TextSectionKind } from "../types.ts";
import { findIsbns } from "../utils/isbn.ts";
import { dedupeNames, isJunkAuthor, isJunkTitle } from "../utils/names.ts";
import { cleanValue, compareKey, normalizeText, truncate } from "../utils/text.ts";
import { toTitleCasing, translitKey } from "../verify/grounding.ts";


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
/** Серія, що складається лише з назв жанрів: "Фантастика. Пригоди. Детектив". */
const GENRE_WORDS = new Set(
  "фантастика пригоди детектив детективи роман романи повісті повести приключения фэнтези фентезі трилер триллер мелодрама містика мистика жахи ужасы проза поезія fiction fantasy thriller mystery romance".split(" "),
);

export function isPublisherSeries(series: string | null | undefined): boolean {
  if (!series) return false;

  const words = series.toLocaleLowerCase().split(/[\s.,;:–—-]+/u).filter(Boolean);

  if (words.length && words.every((word) => GENRE_WORDS.has(word))) return true;
  // "Брэдбери, Рэй. Повести, романы", "Романы Стивена Кинга" — зібрання творів автора, а не цикл.
  if (/^\p{Lu}[\p{L}-]+, \p{Lu}[\p{L}.]*\.?\s/u.test(series)) return true;

  return /^\s*[#(]|бестселл|классик|лучш[аиео]|перлини|зв[ёе]зды мирового|зірки світового|що надихають|truestory|открытия века|криминальн|остросюжетн|сучасн[аоі][ї]? (?:проз|літерат)|современн[аы][яй] (?:проз|литерат)|(?:^|\s)(?:романы|повести)(?:\s|$)|сочинени|собрание|зібрання|сері[яї]|series|бібліотек|библиотек|library|колекці|коллекци|collection|бестселер|bestseller|mustread|must read|прочесть всем|прочитати всім|художня література|класика|classics|проза|imprint|business/iu.test(series);
}

export function cleanSeries(series: string | null | undefined): string | null {
  // "1Q84 [uk]" — мовна позначка в назві серії.
  const value = cleanValue(series?.replace(/\s*\[(?:uk|ua|ru|en|укр|рус)\]\s*$/iu, ""));
  return value && !isPublisherSeries(value) ? value : null;
}

const LATIN_TO_CYRILLIC: Record<string, string> = {
  A: "А", B: "В", C: "С", E: "Е", H: "Н", I: "І", K: "К", M: "М", O: "О", P: "Р", T: "Т", X: "Х",
  a: "а", c: "с", e: "е", i: "і", o: "о", p: "р", x: "х", y: "у",
};

/** "Xронос" (латинська X) → "Хронос": латинські двійники в кириличному слові. */
const CYRILLIC_TO_LATIN: Record<string, string> = Object.fromEntries(Object.entries(LATIN_TO_CYRILLIC).map(([latin, cyrillic]) => [cyrillic, latin]));

const toCyrillic = (word: string) => [...word].map((char) => LATIN_TO_CYRILLIC[char] ?? char).join("");
const toLatin = (word: string) => [...word].map((char) => CYRILLIC_TO_LATIN[char] ?? char).join("");

/**
 * Латинсько-кириличні двійники:
 *   "Xронос" (латинська X у кириличному слові) → "Хронос";
 *   "Аnаrсhу" (кириличні а/с/у в латинському слові) → "Anarchy";
 *   "Джон ле Kappe", "Вогнем i мечем" (ціле латинське слово з двійників серед кирилиці) → "Карре", "і".
 */
export function fixHomoglyphs(value: string): string {
  const cyrillicWords = (value.match(/\p{L}*\p{Script=Cyrillic}\p{L}*/gu) ?? []).length;
  const latinWords = (value.match(/\p{L}*\p{Script=Latin}\p{L}*/gu) ?? []).length;

  return value.replace(/[\p{L}]+/gu, (word) => {
    const hasCyrillic = /\p{Script=Cyrillic}/u.test(word);
    const hasLatin = /\p{Script=Latin}/u.test(word);

    if (hasCyrillic && hasLatin) {
      // Слово з літерами, яких немає серед двійників, належить тій абетці.
      const latinOnly = [...word].some((char) => /\p{Script=Latin}/u.test(char) && !LATIN_TO_CYRILLIC[char]);
      const cyrillicOnly = [...word].some((char) => /\p{Script=Cyrillic}/u.test(char) && !CYRILLIC_TO_LATIN[char]);

      if (latinOnly && !cyrillicOnly) return toLatin(word);
      return toCyrillic(word);
    }

    if (hasLatin && !/^[IVXLCM]+$/.test(word) && cyrillicWords >= 2 && cyrillicWords > latinWords && [...word].every((char) => LATIN_TO_CYRILLIC[char])) {
      return toCyrillic(word);
    }

    return word;
  });
}

/** Жанрові та службові слова в полі автора: "Коцюбинський Проза" → "Коцюбинський". */
const AUTHOR_NOISE = /\s+(?:проза|поезія|поезії|вірші|твори|вибране|збірка|збірник|романи|оповідання|п'єси|collection|works|poems)$/iu;

function cleanAuthor(name: string): string {
  return fixHomoglyphs(name.replace(AUTHOR_NOISE, "").trim());
}

/** "Дорогою ціною (збірка оповідань)" → "Дорогою ціною": описові дужки не є частиною назви. */
export function stripGenreParenthetical(title: string): string {
  return title
    .replace(/\s+[-–]\s*\d$/u, "")
    .replace(/\s+[-–—]+\s*$/u, "")
    // ", Second Edition", " (3rd Edition)", "[EN]".
    .replace(/[,:]?\s*\(?(?:\d+(?:st|nd|rd|th)|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\s+edition\)?\s*$/iu, "")
    .replace(/\s*\[(?:en|eng|ru|uk|ua)\]\s*$/iu, "")
    // Примітки про переклад та видання: "(др. перевод)", "(в переводе академика …)", "[Новое издание, дополненное…]".
    .replace(/\s*[([][^)\]]{0,40}?(?:перевод|переклад|пер\.|перекл|translat|издание|видання|edition|изд\.|вид\.)[^)\]]*[)\]]/giu, "")
    // ": оповідання", ". Роман" — жанр після назви.
    .replace(/\s*[:.]\s*(?:оповідання|роман|повість|повесть|рассказ|рассказы|novel)\s*$/iu, "")
    .replace(/\s*\((?:1[5-9]|20)\d\d\)\s*$/u, "")
    .replace(/\s*[([](?:збірка|збірник|роман|повість|повісті|оповідання|новели|вірші|поезії|п'єса|драма|казка|казки|вибране|дилогія|трилогія|тетралогія|квадрологія|пенталогія|novel|a novel|short stories|stories)[^)\]]*[)\]]\s*$/iu, "").trim() || title;
}

/** "Делілло Дон. Зеро К" → "Зеро К", "Гарпер Лі. Іди, вартового постав" (автор "Гарпер Ли") → "Іди, вартового постав". */
export function stripAuthorFromTitle(title: string, authors: string[]): string {
  const match = /^(.{3,60}?)(?:[.:]|\s[-–—])\s+(\S.*)$/u.exec(title);

  if (!match?.[1] || !match[2]) return title;

  const key = (value: string) =>
    compareKey(value)
      .split(" ")
      .map((word) => translitKey(word))
      .sort()
      .join(" ");
  const prefix = key(match[1]);

  // Повне ім'я або лише прізвище: "Кові - Сім звичок…" (автор "Стівен Р. Кові").
  const surname = (author: string) => key(author.split(/\s+/).pop() ?? "");

  if (authors.some((author) => key(author) === prefix || (!prefix.includes(" ") && prefix.length >= 3 && surname(author) === prefix))) return match[2];

  // "A. Pajankar, A. Joshi - Hands-on Machine Learning…": перелік авторів (ініціали + прізвища) перед тире.
  const dashed = /^(.{3,100}?)\s[-–—]\s+(\S.*)$/u.exec(title);

  if (dashed?.[1] && dashed[2]) {
    const prefixWords = dashed[1].split(/[\s,;&]+/).filter((word) => word.replace(/[^\p{L}]/gu, "").length > 1);
    const surnames = new Set(authors.map((author) => surname(author)));

    if (prefixWords.length && prefixWords.every((word) => surnames.has(key(word)))) return dashed[2];
  }

  return title;
}

/**
 * "Колапс - Нові Темні віки - Книга 2" (серія «Нові Темні віки» #2) → "Колапс".
 * Назва серії та номер книги в ній не є частиною назви твору.
 */
export function stripSeriesFromTitle(title: string, series: string | null | undefined): string {
  if (!series) return title;

  const parts = title.split(/\s+[-–—|]\s+|\.\s+/u);

  if (parts.length < 2) return title;

  const seriesKey = compareKey(series);
  const kept = parts.filter((part) => compareKey(part) !== seriesKey && !/^(?:книга|кн\.|book|частина|part)\s*\d+$/iu.test(part.trim()));

  return kept.length && kept.length < parts.length ? kept.join(". ") : title;
}

export function sanitizeMetadata(metadata: EmbeddedMetadata): EmbeddedMetadata {
  const rawTitle = cleanValue(metadata.title?.normalize("NFD").replace(/\u0301/g, "").normalize("NFC"));
  // "Кріс Восс;Тал Рез" — кілька авторів в одному полі.
  const authorsRaw = metadata.authors.flatMap((name) => name.split(/\s*;\s*/)).filter(Boolean).map(cleanAuthor);
  const series = cleanSeries(metadata.series);
  const fixedTitle = rawTitle
    ? stripSeriesFromTitle(stripGenreParenthetical(stripAuthorFromTitle(fixHomoglyphs(rawTitle), authorsRaw)), series)
    : null;
  const title = fixedTitle && !isJunkTitle(fixedTitle) ? toTitleCasing(fixedTitle) : null;
  const titleKey = title ? compareKey(title) : null;
  // Автор, що збігається з назвою, — помилка заповнення метаданих.
  const notTitle = (name: string) => !titleKey || compareKey(name) !== titleKey;
  // Назва, що є лише прізвищем автора ("Москалець"), — помилка заповнення: назву відкидаємо.
  const titleIsAuthor = !!titleKey && authorsRaw.some((name) => compareKey(name.split(/\s+/).pop() ?? "") === titleKey && name.includes(" "));

  return {
    ...metadata,
    title: titleIsAuthor ? null : title,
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
