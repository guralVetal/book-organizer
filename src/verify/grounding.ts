/**
 * Перевірка, чи значення від AI справді є у вхідних даних (а не вигадане).
 * Враховує регістр, транслітерацію (кирилиця ↔ латиниця), відмінки та дрібні помилки моделі,
 * а також виправляє значення за точною цитатою (evidence), якщо модель її навела.
 */

import { compareKey, levenshtein, textContains } from "../utils/text.ts";


const TRANSLIT: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", ґ: "g", д: "d", е: "e", є: "ie", ж: "zh", з: "z", и: "y", і: "i", ї: "i", й: "i",
  к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "kh", ц: "ts", ч: "ch",
  ш: "sh", щ: "shch", ь: "", ю: "iu", я: "ia", ы: "y", э: "e", ъ: "", ё: "e", ł: "l", ß: "ss", æ: "ae", ø: "o", œ: "oe",
};

/** Латинська «тінь» ключа порівняння: "ліна костенко" → "lina kostenko". */
export function translitKey(value: string): string {
  return [...compareKey(value)]
    .map((char) => TRANSLIT[char] ?? char)
    .join("")
    // Зближуємо англійське написання з транслітерацією: Philip → filip, Dick → dik, Willingham → villingam.
    .replace(/dzh/g, "j")
    .replace(/ph/g, "f")
    .replace(/ck/g, "k")
    .replace(/qu/g, "kv")
    .replace(/[cq]/g, "k")
    .replace(/x/g, "ks")
    .replace(/w/g, "v")
    .replace(/h/g, "g")
    .replace(/j/g, "i")
    .replace(/y/g, "i")
    .replace(/(.)\1/g, "$1");
}

function tokenSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (!a || !b) return 0;

  return 1 - levenshtein(a, b) / Math.max(a.length, b.length);
}

/** Чи схожі два слова з урахуванням транслітерації й закінчень ("стругацькі" ≈ "стругацький"). */
export function fuzzyTokenMatch(a: string, b: string): boolean {
  const ta = translitKey(a);
  const tb = translitKey(b);

  if (ta === tb) return true;
  if (Math.min(ta.length, tb.length) < 4) return false;

  return tokenSimilarity(ta, tb) >= 0.75;
}

/**
 * Чи це та сама людина з урахуванням алфавіту та ініціалів:
 * "Philip K. Dick" ≈ "Філіп Кіндред Дік", "Stacy Willingham" ≈ "Стейсі Віллінґем".
 */
export function fuzzyNameMatch(a: string, b: string): boolean {
  const ta = compareKey(a).split(" ").filter(Boolean).map(translitKey);
  const tb = compareKey(b).split(" ").filter(Boolean).map(translitKey);

  if (ta.length < 2 || tb.length < 2) return false;

  const surnameA = ta[ta.length - 1] ?? "";
  const surnameB = tb[tb.length - 1] ?? "";

  if (tokenSimilarity(surnameA, surnameB) < 0.6) return false;

  const firstA = ta[0] ?? "";
  const firstB = tb[0] ?? "";

  if (firstA.length === 1 || firstB.length === 1) return firstA[0] === firstB[0];

  return tokenSimilarity(firstA, firstB) >= 0.5;
}

/** Основна назва без підзаголовка: "Хочете про це поговорити? Нотатки…" → "Хочете про це поговорити?". */
export function mainTitle(title: string): string {
  const match = /^(.{4,}?[?!])\s+\S|^(.{4,}?)(?:\s*[:.]\s+|\s+[—–]\s+)\S/u.exec(title);
  const main = (match?.[1] ?? match?.[2])?.trim();

  return main && main.split(/\s+/).length >= 1 ? main : title;
}

/** Схожість фраз 0..1 за транслітерованими ключами. */
export function fuzzySimilarity(a: string, b: string): number {
  return tokenSimilarity(translitKey(a), translitKey(b));
}

/** Кожне значуще слово значення має нечіткий відповідник серед слів входу. */
export function fuzzyMentioned(inputTokens: Set<string>, value: string): boolean {
  const words = compareKey(value).split(" ").filter((word) => word.length >= 3);

  if (!words.length) return false;

  return words.every((word) => inputTokens.has(word) || [...inputTokens].some((token) => fuzzyTokenMatch(word, token)));
}

export function tokenSet(key: string): Set<string> {
  return new Set(key.split(" ").filter((word) => word.length >= 3));
}

/** Переносить регістр слів зі зразка на ціль: ("Lina Kostenko", "ЛІНА КОСТЕНКО") → "Ліна Костенко". */
export function applyCasing(pattern: string, target: string): string {
  const patternWords = pattern.split(/\s+/);
  const targetWords = target.split(/\s+/);
  const capitalize = (word: string) => word.charAt(0).toLocaleUpperCase() + word.slice(1).toLocaleLowerCase();

  if (patternWords.length === targetWords.length) {
    return targetWords
      .map((word, index) => {
        const model = patternWords[index] ?? "";

        const modelLetters = model.replace(/[^\p{L}]/gu, "");

        // Ініціал ("K.") не означає слова великими літерами.
        if (modelLetters.length > 1 && model === model.toLocaleUpperCase() && model !== model.toLocaleLowerCase()) return word.toLocaleUpperCase();
        if (model === model.toLocaleLowerCase()) return word.toLocaleLowerCase();

        return capitalize(word);
      })
      .join(" ");
  }

  if (target === target.toLocaleUpperCase()) return targetWords.map(capitalize).join(" ");

  return target;
}

export function stripQuotes(value: string | null): string | null {
  if (!value) return null;

  const stripped = value.trim().replace(/^["'«»„“”‘’]+|["'«»„“”‘’]+$/g, "").trim();
  return stripped || null;
}

export type GroundingLevel = "exact" | "corrected" | "fuzzy" | "none";

export type Grounded = { value: string; level: GroundingLevel };

type Script = "cyrillic" | "latin" | null;

export function scriptOf(value: string): Script {
  const cyrillic = (value.match(/\p{Script=Cyrillic}/gu) ?? []).length;
  const latin = (value.match(/\p{Script=Latin}/gu) ?? []).length;

  if (!cyrillic && !latin) return null;

  return cyrillic >= latin ? "cyrillic" : "latin";
}

export type GroundingContext = {
  inputKey: string;
  inputTokens: Set<string>;
  /** Оригінальні слова входу (з діакритикою й регістром) за транслітерованим ключем. */
  words: Map<string, string>;
  script: Script;
};

export function groundingContext(inputKey: string, rawText = ""): GroundingContext {
  const words = new Map<string, string>();

  for (const word of rawText.split(/[^\p{L}\p{M}'’-]+/u)) {
    if (word.length < 2) continue;

    const key = translitKey(word);

    if (key && !words.has(key)) words.set(key, word);
  }

  return { inputKey, inputTokens: tokenSet(inputKey), words, script: scriptOf(rawText.slice(0, 3000)) };
}

/**
 * Якщо модель записала значення іншим алфавітом, ніж текст ("Arkadii Strugatsky" для українського тексту),
 * замінює кожне слово відповідним словом з тексту. Повертає null, якщо відповідності немає.
 */
export function alignScript(value: string, context: GroundingContext): string | null {
  const valueScript = scriptOf(value);

  if (!valueScript || !context.script || valueScript === context.script || !context.words.size) return null;

  const result: string[] = [];

  for (const word of value.split(/\s+/)) {
    const key = translitKey(word);
    let best: string | null = null;
    let bestScore = 0;

    for (const [candidateKey, original] of context.words) {
      if (scriptOf(original) !== context.script) continue;

      const score = candidateKey === key ? 1 : Math.min(key.length, candidateKey.length) >= 3 ? tokenSimilarity(key, candidateKey) : 0;

      if (score > bestScore) {
        bestScore = score;
        best = original;
      }
    }

    if (!best || bestScore < 0.75) return null;

    result.push(best);
  }

  return applyCasing(value, result.join(" "));
}

/**
 * Звіряє значення AI з вхідними даними. Якщо модель навела точну цитату, а саме значення
 * трохи відрізняється (опечатка, транслітерація), береться написання з цитати.
 */
export function groundValue(value: string, evidence: string | null, context: GroundingContext, isName: boolean): Grounded {
  const quote = stripQuotes(evidence);

  const quoteIsName = !!quote && quote.length <= 60 && /^(?:\p{Lu}[\p{L}'’.-]*\s+){1,4}\p{Lu}[\p{L}'’.-]*$/u.test(quote);
  const similarToQuote = !!quote && (fuzzySimilarity(value, quote) >= 0.75 || (isName && quoteIsName && fuzzyNameMatch(value, quote)));

  if (quote && textContains(context.inputKey, quote) && !textContains(context.inputKey, value) && similarToQuote) {
    return { value: applyCasing(value, quote), level: "corrected" };
  }

  if (textContains(context.inputKey, value)) return { value, level: "exact" };

  if (isName) {
    // "Т. Шевченко", "Шевченко Тарас" тощо.
    const parts = compareKey(value).split(" ");

    if (parts.length >= 2) {
      const reversed = [...parts.slice(1), parts[0]].join(" ");

      if (textContains(context.inputKey, reversed)) return { value, level: "exact" };
    }
  }

  if (fuzzyMentioned(context.inputTokens, value)) {
    return { value: alignScript(value, context) ?? value, level: "fuzzy" };
  }

  // Модель переклала назву ("The Picnic on the Periphery"), але процитувала оригінал ("ПІКНІК НА УЗБІЧЧІ"):
  // беремо цитату, яка дослівно є в тексті, — з нижчою вагою.
  if (!isName && quote && quote.length <= 150 && quote.split(/\s+/).length <= 15 && textContains(context.inputKey, quote)) {
    return { value: toTitleCasing(quote), level: "fuzzy" };
  }

  return { value, level: "none" };
}

const SMALL_WORDS = new Set(["a", "an", "the", "of", "on", "in", "and", "or", "to", "for", "at", "by", "with"]);

/** Регістр для назви з цитати, набраної великими літерами: англійська — Title Case, інші мови — як у реченні. */
export function toTitleCasing(value: string): string {
  if (value !== value.toLocaleUpperCase()) {
    // "ЕФЕКТ ЛЮЦИФЕРА. Чому хороші люди чинять зло" — частина назви великими літерами.
    const parts = value.split(/(?<=[.:!?])\s+/u);
    const isCapsPart = (part: string) => (part.match(/\p{L}{3,}/gu) ?? []).length >= 2 && part === part.toLocaleUpperCase() && part.replace(/[^\p{L}]/gu, "").length >= 4;

    if (parts.length < 2 || !parts.some(isCapsPart)) return value;

    return parts.map((part) => (isCapsPart(part) ? toTitleCasing(part) : part)).join(" ");
  }

  const words = value.toLocaleLowerCase().split(/\s+/);

  if (/^[\x20-\x7e]+$/.test(value)) {
    return words
      .map((word, index) => (index > 0 && SMALL_WORDS.has(word) ? word : word.charAt(0).toLocaleUpperCase() + word.slice(1)))
      .join(" ");
  }

  const sentence = words.join(" ");
  return sentence.charAt(0).toLocaleUpperCase() + sentence.slice(1);
}

const VOLUME_PATTERN = /(?:^|\s)(?:tom|том|книга|кн\.|book|part|частина|часть|volume|vol\.?|band|t\.)\s*(\d{1,3}|[ivxlc]{1,6})(?=$|[\s.,;)])/iu;

const ROMAN: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100 };

function romanToInt(value: string): number | null {
  let total = 0;
  const chars = value.toLowerCase().split("");

  for (const [index, char] of chars.entries()) {
    const current = ROMAN[char];
    const next = ROMAN[chars[index + 1] ?? ""] ?? 0;

    if (!current) return null;

    total += current < next ? -current : current;
  }

  return total > 0 ? total : null;
}

/** Номер тому/книги з цитати: "Saga o Wiedźminie. Tom 1" → 1, "Книга II" → 2. */
export function volumeFromText(value: string | null): number | null {
  if (!value) return null;

  const match = VOLUME_PATTERN.exec(value);
  const raw = match?.[1];

  if (!raw) return null;

  return /^\d+$/.test(raw) ? Number(raw) : romanToInt(raw);
}
