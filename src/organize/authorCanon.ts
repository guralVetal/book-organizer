/**
 * Одна людина — одна папка. У різних файлах той самий автор записаний по-різному:
 *   "Макс Кідрук" / "Максим Кідрук" / "Максим Іванович Кідрук" / "Макс Кидрук",
 *   "Томас Харріс" / "Томас Гарріс", "Гоукінз Пола" / "Пола Гоукінз", "Люсі-Мод" / "Люсі Мод".
 * Варіанти зводяться до найчастішого написання в межах запуску.
 */

import type { BookRecord } from "../types.ts";
import { GIVEN_NAMES } from "../utils/givenNames.ts";
import { compareKey } from "../utils/text.ts";
import { translitKey } from "../verify/grounding.ts";


const PATRONYMIC = /^\p{Lu}\p{Ll}+(?:ович|евич|євич|йович|івна|ївна|овна|евна|ична)$/u;

/** "Максим Іванович Кідрук" → "Максим Кідрук". */
export function dropPatronymic(name: string): string {
  const words = name.split(" ");

  if (words.length === 3 && PATRONYMIC.test(words[1] ?? "")) return `${words[0]} ${words[2]}`;

  return name;
}

/** Ключ, нечутливий до варіантів транслітерації (Г/Х, И/І, подвоєні літери, дефіси). */
function looseKey(word: string): string {
  return translitKey(word).replace(/kg|kh|h/g, "g").replace(/\s+/g, "");
}

function words(name: string): string[] {
  return name.replace(/-/g, " ").split(/\s+/).filter(Boolean);
}

function isGiven(word: string): boolean {
  return GIVEN_NAMES.has(compareKey(word));
}

/** Чи це варіанти однієї людини. */
function sameme(a: string, b: string): boolean {
  const wa = words(a);
  const wb = words(b);

  if (wa.length < 2 || wb.length < 2) return false;

  // Переставлені слова: "Гоукінз Пола" / "Пола Гоукінз".
  const sortedA = wa.map(looseKey).sort().join(" ");
  const sortedB = wb.map(looseKey).sort().join(" ");

  if (sortedA === sortedB) return true;

  const lastA = looseKey(wa[wa.length - 1] ?? "");
  const lastB = looseKey(wb[wb.length - 1] ?? "");

  if (lastA !== lastB || lastA.length < 3) return false;

  // Ім'я: однакове або одне є скороченням іншого ("Макс" / "Максим").
  const firstA = looseKey(wa[0] ?? "");
  const firstB = looseKey(wb[0] ?? "");

  if (wa.length !== wb.length) {
    // "Люсі Мод Монтгомері" / "Люсі Монтгомері" — лише якщо перші імена збігаються.
    return firstA === firstB;
  }

  return firstA === firstB || (Math.min(firstA.length, firstB.length) >= 3 && (firstA.startsWith(firstB) || firstB.startsWith(firstA)));
}

/** Якість написання для вибору серед рівних за частотою: ім'я першим, без латиниці. */
function quality(name: string): number {
  return (isGiven(words(name)[0] ?? "") ? 2 : 0) + (/\p{Script=Latin}/u.test(name) ? 0 : 1);
}

export function canonicalizeAuthors(records: BookRecord[]): Map<string, string> {
  const counts = new Map<string, number>();

  for (const record of records) {
    for (const author of record.verification?.book.authors ?? []) {
      const name = dropPatronymic(author);
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }

  // Групи варіантів (жадібно, від найчастішого).
  const names = [...counts.keys()].sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0) || quality(b) - quality(a));
  const canonical = new Map<string, string>();

  for (const name of names) {
    if (canonical.has(name)) continue;

    canonical.set(name, name);

    for (const other of names) {
      if (!canonical.has(other) && sameme(name, other)) canonical.set(other, name);
    }
  }

  const changes = new Map<string, string>();

  for (const record of records) {
    const book = record.verification?.book;

    if (!book) continue;

    book.authors = book.authors.map((author) => {
      const target = canonical.get(dropPatronymic(author)) ?? author;
      if (target !== author) changes.set(author, target);
      return target;
    });
  }

  return changes;
}

/**
 * "Міс Марпл #1" у кількох різних книг — типове значення calibre (series_index = 1), а не справжній номер.
 * Номер, що повторюється в різних назвах однієї серії, прибирається; папка серії лишається.
 */
export function dropConflictingSeriesIndexes(records: BookRecord[]): number {
  const groups = new Map<string, Array<{ book: NonNullable<BookRecord["verification"]>["book"] }>>();

  for (const record of records) {
    const book = record.verification?.book;

    if (!book?.series || book.seriesIndex === null || book.seriesIndex === undefined) continue;

    const key = `${book.authors.map((author) => compareKey(author)).join(";")}|${compareKey(book.series)}|${book.seriesIndex}`;
    const list = groups.get(key) ?? [];
    list.push({ book });
    groups.set(key, list);
  }

  let dropped = 0;

  for (const list of groups.values()) {
    const titles = new Set(list.map((item) => compareKey(item.book.title ?? "")));

    if (titles.size < 2) continue;

    for (const item of list) {
      item.book.seriesIndex = null;
      dropped++;
    }
  }

  return dropped;
}

/** Однакові файли (той самий SHA-256) отримують найкращу ідентифікацію з групи. */
export function shareIdenticalIdentification(records: BookRecord[]): number {
  const byHash = new Map<string, BookRecord[]>();

  for (const record of records) {
    if (!record.verification) continue;
    const list = byHash.get(record.file.sha256) ?? [];
    list.push(record);
    byHash.set(record.file.sha256, list);
  }

  let shared = 0;

  for (const list of byHash.values()) {
    if (list.length < 2) continue;

    const best = list.reduce((a, b) => ((b.verification?.score ?? 0) > (a.verification?.score ?? 0) ? b : a));

    for (const record of list) {
      if (record === best || !best.verification || (record.verification?.score ?? 0) >= best.verification.score) continue;

      record.verification = structuredClone(best.verification);
      record.verification.notes = [...record.verification.notes, `Ідентифікацію взято з однакового файлу ${best.file.filename}`];
      record.status = best.status;
      shared++;
    }
  }

  return shared;
}
