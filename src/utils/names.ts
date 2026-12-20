/** Нормалізація імен авторів і відсіювання «сміттєвих» метаданих. */

import { GIVEN_NAMES } from "./givenNames.ts";
import { cleanValue, compareKey, tokenSetSimilarity } from "./text.ts";


const JUNK_AUTHORS = new Set([
  "unknown",
  "unknown author",
  "author",
  "anonymous",
  "admin",
  "administrator",
  "user",
  "owner",
  "customer",
  "default",
  "microsoft",
  "microsoft office user",
  "автор",
  "невідомий",
  "невідомий автор",
  "неизвестный",
  "неизвестный автор",
  "аноним",
  "невідомо",
  "неизвестно",
  "неизвестен",
  "пользователь",
  "користувач",
  "автор невідомий",
  "автор неизвестен",
  "n a",
  "na",
  "none",
  "null",
  "calibre",
  "camscanner",
  "adobe",
  "abbyy",
]);

/** Ключі порівняння (без діакритики: "неизвестныи"). */
const JUNK_AUTHOR_KEYS = new Set([...JUNK_AUTHORS].map((name) => compareKey(name)));

/** Видавці, сканери, «релізери» тощо в полі автора. */
const JUNK_AUTHOR_PATTERN = /edition|publish|press\b|books?\b|library|ebook|scan|club|team|release|видавн|издательств|бібліотек|библиотек|книжков|клуб|студія|studio/iu;

const JUNK_TITLE_PATTERNS = [
  /^untitled\b/i,
  /^без назви$/i,
  /^без названия$/i,
  /^unknown$/i,
  /^document\d*$/i,
  /^doc\d*$/i,
  /^microsoft word\s*-/i,
  /^title$/i,
  /^книга$/i,
  /^book$/i,
  /\.(docx?|rtf|odt|pdf|txt|epub|fb2|indd|qxd|tex)$/i,
  /^(?!\d{4}$)[\d\s_\-.]+$/,
  // Транслітерований «слаг» замість назви: "zvijani-vitrom-1".
  /^[a-z0-9]+(?:[-_][a-z0-9]+){2,}$/,
  /^[a-f0-9]{16,}$/i,
  /^(?:розділ|глава|часть|частина|chapter|part|rozdział|kapitel)\s*[\divxlc]+\.?$/iu,
  /^(?:зміст|содержание|contents|передмова|предисловие|preface|foreword|introduction|вступ)$/iu,
  /camscanner|^scan[\s_-]*\d|^img[\s_-]*\d/i,
  // "CleanCodePrinciplesAndPatterns" — ім'я файлу замість назви.
  /^\p{Lu}\p{Ll}+(?:\p{Lu}\p{Ll}+){3,}$/u,
  /^(?:зіскановане|отсканированное|сканированное|scanned)\s+(?:зображення|изображение|image|document)/iu,
  /\b\d{1,2}[-.]\d{1,2}[-.]\d{2,4}\s+\d{1,2}[.:]\d{2}\b/,
];

export function isJunkAuthor(name: string | null | undefined): boolean {
  if (!name) return true;

  const key = compareKey(name);

  if (!key || key.length < 2) return true;
  if (JUNK_AUTHORS.has(key) || JUNK_AUTHOR_KEYS.has(key)) return true;
  if (/^(user|admin|pc|comp)\s*\d*$/.test(key)) return true;
  if (/\b(www|http|com|ru|ua|org|net)\b/.test(key) && /\./.test(name)) return true;
  // Цифри в імені людини — ознака службового значення ("Нормативна база 01", "User123").
  if (/\d/.test(name)) return true;
  if (JUNK_AUTHOR_PATTERN.test(name)) return true;

  return false;
}

export function isJunkTitle(title: string | null | undefined): boolean {
  if (!title) return true;

  const value = title.trim();

  if (value.length < 2) return true;

  return JUNK_TITLE_PATTERNS.some((pattern) => pattern.test(value));
}

/** "Шевченко, Тарас" → "Тарас Шевченко"; прибирає зайві пробіли. */
export function normalizePersonName(raw: string | null | undefined): string | null {
  const value = cleanValue(raw);

  if (!value) return null;

  let name = value
    // Знаки наголосу: "Жу́ль Ве́рн" → "Жуль Верн".
    .normalize("NFD")
    .replace(/\u0301/g, "")
    .normalize("NFC")
    .replace(/\s*\((?:автор|author|auth\.?|aut)\)\s*$/i, "")
    .replace(/^(?:by|автор[:\s]|author[:\s]|за ред(?:акцією|\.)|под ред(?:акцией|\.)|ed(?:ited by|\.))\s*/iu, "")
    // Псевдонім у дужках: "Андрій Сем'янків (med GOblin)".
    .replace(/\s*\([^)]*\)\s*$/u, "")
    .trim();

  const comma = /^([^,]+),\s*([^,]+)$/.exec(name);

  if (comma?.[1] && comma[2] && !/\b(jr|sr|ii|iii|iv)\.?$/i.test(comma[2])) {
    name = `${comma[2].trim()} ${comma[1].trim()}`;
  }

  name = name.replace(/\s+/g, " ").replace(/\s+\./g, ".").trim();

  // Злиплі ім'я й прізвище: "ЕндрюНейдерман" → "Ендрю Нейдерман" (але не "МакКарті").
  name = name.replace(/(\p{Lu}\p{Ll}{3,})(\p{Lu}\p{Ll}{2,})/gu, "$1 $2");

  const words = name.split(" ");
  const isCaps = (word: string) => word.length > 1 && word === word.toLocaleUpperCase() && word !== word.toLocaleLowerCase();
  const capsWords = words.filter(isCaps);

  if (words.length >= 2 && capsWords.length === 1 && words.length - capsWords.length >= 1 && isCaps(words[0] ?? "")) {
    // "РЕДОНДО Долорес" — прізвище великими літерами на початку: переносимо в кінець.
    name = [...words.slice(1), words[0] ?? ""].join(" ");
  }

  if (/\p{Lu}{3,}/u.test(name)) {
    name = name
      .split(" ")
      .map((word) => (isCaps(word) ? capitalizeWord(word) : word))
      .join(" ");
  }

  return reorderSurnameFirst(moveTrailingInitials(name)) || null;
}

/** "Фінн Е. Дж." → "Е. Дж. Фінн": ініціали в кінці переносимо на початок. */
function moveTrailingInitials(name: string): string {
  const words = name.split(" ");
  const isInitial = (word: string) => /^\p{Lu}\p{Ll}?\.$/u.test(word);
  let cut = words.length;

  while (cut > 0 && isInitial(words[cut - 1] ?? "")) cut--;

  if (cut === words.length || cut === 0) return name;

  const leading = words.slice(0, cut);
  const firstSurname = leading.findIndex((word) => !isInitial(word));

  return [...words.slice(cut), ...leading.slice(0, firstSurname), ...leading.slice(firstSurname)].join(" ");
}

function capitalizeWord(word: string): string {
  return word
    .toLocaleLowerCase()
    .replace(/(^|[\-'’])(\p{L})/gu, (_, sep: string, letter: string) => sep + letter.toLocaleUpperCase());
}

/** "Грін Роберт" → "Роберт Грін", якщо друге слово — відоме ім'я, а перше — ні. */
export function reorderSurnameFirst(name: string): string {
  const words = name.split(" ");

  const isGiven = (word: string) => GIVEN_NAMES.has(compareKey(word)) || GIVEN_NAMES.has(word.toLocaleLowerCase());

  // "Веллс Герберт Джордж" → "Герберт Джордж Веллс".
  if (words.length === 3 && !isGiven(words[0] ?? "") && isGiven(words[1] ?? "") && !/\./.test(name)) {
    return [words[1], words[2], words[0]].join(" ");
  }

  if (words.length !== 2) return name;

  const [first = "", second = ""] = words;

  // "О Генрі" — однолітерне перше слово не є прізвищем.
  if (isGiven(second) && !isGiven(first) && first.replace(/[^\p{L}]/gu, "").length > 1) return `${second} ${first}`;

  return name;
}

/** Розбиває рядок з кількома авторами: "А; Б", "А & Б", "А and Б", "А, Б" (якщо це не "Прізвище, Ім'я"). */
export function splitAuthors(raw: string | null | undefined): string[] {
  const value = cleanValue(raw);

  if (!value) return [];

  let parts = value.split(/\s*(?:;|&|\/)\s*|\s+(?:and|und|et|та|і|и|i)\s+/iu).filter(Boolean);

  if (parts.length === 1 && value.includes(",")) {
    const commaParts = value.split(/\s*,\s*/).filter(Boolean);
    // "Прізвище, Ім'я" — один автор; "Ім'я Прізвище, Ім'я Прізвище" — кілька.
    const allMultiWord = commaParts.every((part) => part.split(/\s+/).length >= 2);

    if (commaParts.length > 2 || allMultiWord) {
      parts = commaParts;
    }
  }

  return dedupeNames(parts.map((part) => normalizePersonName(part)).filter((name): name is string => !!name && !isJunkAuthor(name)));
}

export function dedupeNames(names: string[]): string[] {
  const result: string[] = [];

  for (const name of names) {
    if (!result.some((existing) => sameAuthor(existing, name))) {
      result.push(name);
    }
  }

  return result;
}

export function sameAuthor(a: string, b: string): boolean {
  return tokenSetSimilarity(a, b) >= 0.85;
}

/** Ключ автора, незалежний від порядку слів. */
export function authorKey(name: string): string {
  return compareKey(name).split(" ").filter((word) => word.length > 1).sort().join(" ");
}

/** Схожість списків авторів: середня схожість найкращих пар. */
export function authorsSimilarity(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;

  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  let total = 0;

  for (const name of shorter) {
    total += Math.max(...longer.map((other) => tokenSetSimilarity(name, other)));
  }

  return total / shorter.length;
}
