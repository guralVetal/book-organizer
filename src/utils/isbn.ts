/** Перевірка, нормалізація та пошук ISBN-10/ISBN-13. */

export function isValidIsbn10(isbn: string): boolean {
  if (!/^\d{9}[\dX]$/.test(isbn)) return false;

  let sum = 0;

  for (let i = 0; i < 10; i++) {
    const char = isbn[i] ?? "0";
    const digit = char === "X" ? 10 : Number(char);
    sum += digit * (10 - i);
  }

  return sum % 11 === 0;
}

export function isValidIsbn13(isbn: string): boolean {
  if (!/^97[89]\d{10}$/.test(isbn)) return false;

  let sum = 0;

  for (let i = 0; i < 13; i++) {
    sum += Number(isbn[i]) * (i % 2 === 0 ? 1 : 3);
  }

  return sum % 10 === 0;
}

export function isbn10to13(isbn10: string): string {
  const core = `978${isbn10.slice(0, 9)}`;
  let sum = 0;

  for (let i = 0; i < 12; i++) {
    sum += Number(core[i]) * (i % 2 === 0 ? 1 : 3);
  }

  return core + String((10 - (sum % 10)) % 10);
}

/** Повертає ISBN-13 без дефісів або null, якщо рядок не є коректним ISBN. */
export function normalizeIsbn(value: string | null | undefined): string | null {
  if (!value) return null;

  const compact = value
    .toUpperCase()
    .replace(/^(URN:)?ISBN[:\s-]*/i, "")
    .replace(/[\s\-‐-―]/g, "");

  if (isValidIsbn13(compact)) return compact;
  if (isValidIsbn10(compact)) return isbn10to13(compact);

  return null;
}

/** Шукає ISBN у тексті (копірайт-сторінка, вихідні дані). */
export function findIsbns(text: string): string[] {
  const result = new Set<string>();
  const pattern = /(?:ISBN(?:-1[03])?[:\s]*)?((?:97[89][\s\-‐–]?)?\d{1,5}[\s\-‐–]?\d{1,7}[\s\-‐–]?\d{1,7}[\s\-‐–]?[\dXx])\b/g;

  for (const match of text.matchAll(pattern)) {
    const candidate = match[1];

    if (!candidate) continue;

    // Без префікса "ISBN" приймаємо лише 13-значні номери, щоб не плутати з іншими числами.
    const hasPrefix = /ISBN/i.test(match[0]);
    const digits = candidate.replace(/[^\dXx]/g, "");

    if (!hasPrefix && digits.length !== 13) continue;

    const isbn = normalizeIsbn(candidate);

    if (isbn) result.add(isbn);
  }

  return [...result];
}
