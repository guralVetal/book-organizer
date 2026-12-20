/**
 * Виявлення дублікатів. Нічого не видаляє — лише групує й звітує:
 *  - однакові файли (SHA-256);
 *  - одна книга в різних форматах;
 *  - різні видання однієї книги;
 *  - можливі дублікати зі схожими назвами.
 */

import type { BookRecord, EbookFormat } from "../types.ts";
import { authorKey } from "../utils/names.ts";
import { compareKey, titleKey, titleSimilarity } from "../utils/text.ts";


export type DuplicateReport = {
  identical: Array<{ sha256: string; files: string[] }>;
  sameBook: Array<{ key: string; author: string; title: string; formats: EbookFormat[]; files: string[] }>;
  editions: Array<{ key: string; title: string; editions: Array<{ label: string; files: string[] }> }>;
  possible: Array<{ reason: string; files: string[] }>;
};

/** Ключ твору: автори (без урахування порядку слів) + назва + номер тому. */
export function workKey(record: BookRecord): string | null {
  const book = record.verification?.book;

  if (!book?.title || !book.authors.length) return null;

  const authors = book.authors.map(authorKey).sort().join(" & ");
  const volume = book.seriesIndex !== null && book.series ? `#${book.seriesIndex}` : "";

  return `${authors}|${titleKey(book.title) || compareKey(book.title)}${volume}`;
}

/** Ключ видання: ISBN або (рік, видавець, редакція). */
export function editionKey(record: BookRecord): string {
  const book = record.verification?.book;

  if (book?.isbn) return `isbn:${book.isbn}`;

  const parts = [book?.edition, book?.year, book?.publisher].filter((part) => part !== null && part !== undefined);
  return parts.length ? parts.map((part) => compareKey(String(part))).join("|") : "unknown";
}

export function editionLabel(record: BookRecord): string {
  const book = record.verification?.book;

  if (!book) return "невідоме видання";

  const parts = [book.edition, book.publisher, book.year].filter((part) => part !== null && part !== undefined && part !== "");

  if (parts.length) return parts.join(", ");
  if (book.isbn) return `ISBN ${book.isbn}`;

  return "невідоме видання";
}

/** Одна назва повністю міститься в іншій: "Дракула" / "Граф Дракула". */
function titleContains(a: string, b: string): boolean {
  const ka = titleKey(a);
  const kb = titleKey(b);
  const [shorter, longer] = ka.length <= kb.length ? [ka, kb] : [kb, ka];

  return shorter.replace(/\s/g, "").length >= 4 && ` ${longer} `.includes(` ${shorter} `);
}

/** Слова, що відрізняють продовження й частини: "Друга фундація", "Ґудзик-2", "Частина третя". */
const SEQUEL_WORD = /^(?:\d+|[ivxlc]+|перш\p{L}*|друг\p{L}*|трет\p{L}*|четверт\p{L}*|п.?ят\p{L}*|частин\p{L}*|том\p{L}*|книг\p{L}*|т|ч|part|book|volume|vol|second|third|first|продовження|повернення|спадок)$/u;

function titleTokens(title: string): Set<string> {
  return new Set(titleKey(title.replace(/-/g, " ")).split(" ").filter(Boolean));
}

/** Назви відрізняються номером частини чи продовження, або в кожної є власні слова. */
function distinctWorks(a: string, b: string): boolean {
  const ta = titleTokens(a);
  const tb = titleTokens(b);
  const onlyA = [...ta].filter((token) => !tb.has(token));
  const onlyB = [...tb].filter((token) => !ta.has(token));

  if ([...onlyA, ...onlyB].some((token) => SEQUEL_WORD.test(token))) return true;

  // "Ерагон. Брізінгр…" / "Ерагон. Спадок": у кожної назви є свої слова — різні книги циклу.
  return onlyA.length > 0 && onlyB.length > 0;
}

/** Шингли тексту (по 4 слова) з початку основного тексту — щоб порівняти, чи це той самий текст. */
function textShingles(record: BookRecord): Set<string> | null {
  const sections = record.extraction?.sections ?? [];
  const body = sections.filter((section) => section.kind === "chapter" || section.kind === "body").map((section) => section.text).join(" ");
  const words = compareKey(body.slice(0, 6000)).split(" ").filter((word) => word.length > 2);

  if (words.length < 60) return null;

  const result = new Set<string>();
  for (let i = 0; i + 4 <= words.length; i++) result.add(words.slice(i, i + 4).join(" "));
  return result;
}

function textOverlap(a: BookRecord, b: BookRecord): number | null {
  const sa = textShingles(a);
  const sb = textShingles(b);

  if (!sa || !sb) return null;

  let common = 0;
  for (const shingle of sa) if (sb.has(shingle)) common++;
  return common / Math.min(sa.size, sb.size);
}

export function detectDuplicates(records: BookRecord[]): DuplicateReport {
  const report: DuplicateReport = { identical: [], sameBook: [], editions: [], possible: [] };

  // 1. Однакові файли.
  const byHash = new Map<string, BookRecord[]>();

  for (const record of records) {
    const list = byHash.get(record.file.sha256) ?? [];
    list.push(record);
    byHash.set(record.file.sha256, list);
  }

  for (const [sha256, list] of byHash) {
    if (list.length > 1) report.identical.push({ sha256, files: list.map((record) => record.file.path) });
  }

  // 2. Одна книга (твір) — різні формати й видання. Однакові файли рахуємо один раз.
  const unique = [...byHash.values()].map((list) => list[0]).filter((record): record is BookRecord => !!record);
  const byWork = new Map<string, BookRecord[]>();

  for (const record of unique) {
    if (record.verification?.level === "LOW") continue;

    const key = workKey(record);

    if (!key) continue;

    const list = byWork.get(key) ?? [];
    list.push(record);
    byWork.set(key, list);
  }

  for (const [key, list] of byWork) {
    if (list.length < 2) continue;

    const book = list[0]?.verification?.book;

    report.sameBook.push({
      key,
      author: book?.authors.join(", ") ?? "",
      title: book?.title ?? "",
      formats: [...new Set(list.map((record) => record.extraction?.format ?? record.file.extensionFormat).filter((f): f is EbookFormat => !!f))],
      files: list.map((record) => record.file.path),
    });

    const byEdition = new Map<string, BookRecord[]>();

    for (const record of list) {
      const edition = editionKey(record);
      const group = byEdition.get(edition) ?? [];
      group.push(record);
      byEdition.set(edition, group);
    }

    const known = [...byEdition.keys()].filter((edition) => edition !== "unknown");
    const labels = new Set([...byEdition.values()].map((group) => (group[0] ? editionLabel(group[0]) : "")));

    // Однакові підписи ("КСД, 2017" / "КСД, 2017") нічого не кажуть — це не «різні видання» для користувача.
    if (known.length > 1 && labels.size > 1) {
      report.editions.push({
        key,
        title: book?.title ?? "",
        editions: [...byEdition.values()].map((group) => ({
          label: group[0] ? editionLabel(group[0]) : "",
          files: group.map((record) => record.file.path),
        })),
      });
    }
  }

  // 3. Можливі дублікати: той самий автор і дуже схожа (але не однакова) назва, або однаковий ISBN.
  const works = [...byWork.entries()];

  for (let i = 0; i < works.length; i++) {
    for (let j = i + 1; j < works.length; j++) {
      const [keyA, listA] = works[i] ?? [];
      const [keyB, listB] = works[j] ?? [];
      const a = listA?.[0]?.verification?.book;
      const b = listB?.[0]?.verification?.book;

      if (!a || !b || !keyA || !keyB || !a.title || !b.title) continue;

      const files = [...(listA ?? []), ...(listB ?? [])].map((record) => record.file.path);

      if (a.isbn && a.isbn === b.isbn) {
        const recordA = listA?.[0];
        const recordB = listB?.[0];
        const overlap = recordA && recordB ? textOverlap(recordA, recordB) : null;

        // Один ISBN на весь цикл ("Темні матерії" 1 і 2) — різні тексти не є дублікатами.
        if (overlap !== null && overlap < 0.2) continue;

        report.possible.push({ reason: `однаковий ISBN ${a.isbn}, різні назви/автори`, files });
        continue;
      }

      const sameAuthors = keyA.split("|")[0] === keyB.split("|")[0];

      if (!sameAuthors || a.seriesIndex !== b.seriesIndex) continue;
      if (!(titleSimilarity(a.title, b.title) >= 0.85 || titleContains(a.title, b.title))) continue;

      const recordA = listA?.[0];
      const recordB = listB?.[0];
      const overlap = recordA && recordB ? textOverlap(recordA, recordB) : null;

      // Текст доступний — він і вирішує; інакше відкидаємо очевидні продовження й частини.
      if (overlap !== null ? overlap >= 0.2 : !distinctWorks(a.title, b.title)) {
        const detail = overlap !== null ? `, спільний текст ${Math.round(overlap * 100)}%` : "";
        report.possible.push({ reason: `схожі назви: «${a.title}» / «${b.title}»${detail}`, files });
      }
    }
  }

  return report;
}
