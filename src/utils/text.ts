/** Нормалізація тексту, ключі порівняння та схожість рядків. */

const ENTITY_MAP: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  laquo: "«",
  raquo: "»",
  hellip: "…",
  copy: "©",
  shy: "",
};

/** Декодує базові та числові XML/HTML-сутності без розкриття DOCTYPE-сутностей. */
export function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);

      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        return String.fromCodePoint(code);
      }

      return match;
    }

    return ENTITY_MAP[body.toLowerCase()] ?? match;
  });
}

/** Прибирає теги (X)HTML, зберігаючи межі блоків як переноси рядків. */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|h[1-6]|li|tr|section|title|subtitle|v|stanza|blockquote)>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  );
}

/** Нормалізує пробіли й переноси рядків у витягнутому тексті. */
export function normalizeText(value: string): string {
  return value
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u00a0\u2000-\u200b\u202f\u205f\u3000]/g, " ")
    .replace(/\u00ad/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Однорядкове значення метаданих або null. */
export function cleanValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;

  const text = normalizeText(decodeEntities(String(value))).replace(/\s+/g, " ").trim();
  return text ? text : null;
}

/** Ключ для порівняння: нижній регістр, без діакритики й пунктуації. */
export function compareKey(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLocaleLowerCase("uk")
    .replace(/ё/g, "е")
    .replace(/[''`ʼ]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const TITLE_STOPWORDS = new Set(["and", "the", "a", "an", "і", "й", "та", "и", "i", "und", "der", "die", "das", "le", "la", "les"]);

/** Ключ назви для групування: без сполучників і артиклів ("Pride & Prejudice" = "Pride and Prejudice"). */
export function titleKey(value: string): string {
  return compareKey(value)
    .split(" ")
    .filter((word) => word && !TITLE_STOPWORDS.has(word))
    .join(" ");
}

export function tokens(value: string): string[] {
  return compareKey(value).split(" ").filter(Boolean);
}

/** Відстань Левенштейна (для коротких рядків). */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);

  for (let i = 1; i <= a.length; i++) {
    const current = [i];

    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + cost);
    }

    previous = current;
  }

  return previous[b.length] ?? Math.max(a.length, b.length);
}

/** Схожість рядків 0..1 за відстанню редагування між ключами. */
export function stringSimilarity(a: string, b: string): number {
  const ka = compareKey(a);
  const kb = compareKey(b);

  if (!ka || !kb) return 0;
  if (ka === kb) return 1;

  return 1 - levenshtein(ka, kb) / Math.max(ka.length, kb.length);
}

/**
 * Схожість за множинами слів (порядок не важливий): "Шевчук Валерій" ≈ "Валерій Шевчук".
 * Слова вважаються однаковими при незначних відмінностях або збігу ініціала.
 */
export function tokenSetSimilarity(a: string, b: string): number {
  const ta = [...new Set(tokens(a))];
  const tb = [...new Set(tokens(b))];

  if (!ta.length || !tb.length) return 0;

  const used = new Set<number>();
  let matched = 0;

  for (const word of ta) {
    let best = -1;
    let bestScore = 0;

    for (const [index, other] of tb.entries()) {
      if (used.has(index)) continue;

      let score = 0;

      if (word === other) {
        score = 1;
      } else if ((word.length === 1 && other.startsWith(word)) || (other.length === 1 && word.startsWith(other))) {
        score = 0.9;
      } else if (word.length > 3 && other.length > 3) {
        const similarity = 1 - levenshtein(word, other) / Math.max(word.length, other.length);
        score = similarity >= 0.8 ? similarity : 0;
      }

      if (score > bestScore) {
        bestScore = score;
        best = index;
      }
    }

    if (best >= 0) {
      used.add(best);
      matched += bestScore;
    }
  }

  return (2 * matched) / (ta.length + tb.length);
}

/** Схожість назв: максимум зі схожості рядків і множин слів, з урахуванням підзаголовка. */
export function titleSimilarity(a: string, b: string): number {
  const direct = Math.max(stringSimilarity(a, b), tokenSetSimilarity(a, b));
  const mainA = stripSubtitle(a);
  const mainB = stripSubtitle(b);

  if (mainA === a && mainB === b) return direct;

  return Math.max(direct, 0.95 * Math.max(stringSimilarity(mainA, mainB), tokenSetSimilarity(mainA, mainB)));
}

export function stripSubtitle(title: string): string {
  const main = title.split(/\s*[:.—–]\s+|\s+-\s+/)[0]?.trim();
  return main && main.length >= 4 ? main : title;
}

/** Чи міститься значення в тексті (за ключами, з урахуванням меж слів). */
export function textContains(haystackKey: string, needle: string): boolean {
  const key = compareKey(needle);

  if (key.length < 2) return false;

  return ` ${haystackKey} `.includes(` ${key} `);
}

/** Чи згадано ім'я людини в тексті: прізвище плюс ім'я або ініціал поруч, у будь-якому порядку. */
export function nameMentioned(haystackKey: string, name: string): boolean {
  if (textContains(haystackKey, name)) return true;

  const parts = tokens(name);

  if (parts.length < 2) return false;

  const reversed = [...parts.slice(1), parts[0]].join(" ");
  const reversedLast = [parts[parts.length - 1], ...parts.slice(0, -1)].join(" ");

  if (textContains(haystackKey, reversed) || textContains(haystackKey, reversedLast)) return true;

  // "Т. Шевченко" / "Шевченко Т."
  const surname = parts[parts.length - 1] ?? "";
  const initial = parts[0]?.[0] ?? "";

  return surname.length > 2 && (textContains(haystackKey, `${initial} ${surname}`) || textContains(haystackKey, `${surname} ${initial}`));
}

export function truncate(value: string, max: number): string {
  if (value.length <= max) return value;

  const cut = value.slice(0, max);
  const lastBreak = Math.max(cut.lastIndexOf("\n"), cut.lastIndexOf(". "));

  return lastBreak > max * 0.8 ? cut.slice(0, lastBreak + 1) : cut;
}

export function uniqueBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const result: T[] = [];

  for (const item of items) {
    const k = key(item);

    if (seen.has(k)) continue;

    seen.add(k);
    result.push(item);
  }

  return result;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
