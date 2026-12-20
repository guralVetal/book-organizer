/**
 * Бібліографічний опис на звороті титулу (стандарт для українських і російських видань):
 *
 *   Віллінґем С. Світло в темряві / Стейсі Віллінґем ; пер. з англ. Д. Березіної. — Х. : Віват, 2023.
 *   Іди туди, де страшно : і отримаєш те, про що мрієш / Джим Лоулесс ; пер. з англ. — К. : Наш формат, 2020.
 *
 * Дає автора й назву мовою видання (а не оригіналу) без звернення до моделі.
 */

import type { TextSection } from "../types.ts";
import { splitAuthors } from "../utils/names.ts";
import { stripGenreParenthetical } from "./common.ts";
import { cleanValue } from "../utils/text.ts";


export type Imprint = { title: string; authors: string[] };

const TERMINATOR = String.raw`(?:;|\.\s*[—–-]\s)`;
const RECORD = new RegExp(String.raw`([^\/\n]{2,200}?)\s+\/\s+([^\/;\n]{3,120}?)\s*${TERMINATOR}`, "u");

/** "Віллінґем С. Світло в темряві" → "Світло в темряві" (рубрика "Прізвище І." перед назвою). */
function stripHeading(title: string, authors: string[]): string {
  const heading = /^(\p{Lu}[\p{L}'’-]+),?\s+(?:\p{Lu}\.\s*){1,2}\s*(.+)$/u.exec(title);

  if (heading?.[1] && heading[2]) {
    const surname = heading[1].toLocaleLowerCase();

    if (authors.some((author) => author.toLocaleLowerCase().includes(surname))) return heading[2];
  }

  return title;
}

/** Авторський знак перед назвою: "Н45 Адвокат диявола", "0 54 Поки я не впала", "О-74 Людина, яка…". */
export function stripAuthorMark(title: string): string {
  return title.replace(/^[\p{Lu}0]\s?[-–]?\s?\d{2,3}\s+/u, "");
}

/** Опис оригінального видання ("Перекладено за виданням: Dunn S. The Arrangement / Sarah Dunn"). */
const ORIGINAL_EDITION = /перекладено за|переведено (?:по|с)|за виданням:\s*\p{Script=Latin}|original(?:ly)? (?:title|published)|translated from/iu;

function cyrillicShare(text: string): number {
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  return letters ? (text.match(/\p{Script=Cyrillic}/gu)?.length ?? 0) / letters : 0;
}

/** Основна назва без підзаголовка (у бібліографічному описі він іде після " : "). */
function mainPart(title: string): string {
  return title.split(/\s+:\s+|\s+=\s+/)[0]?.trim() ?? title;
}

function looksLikeName(name: string): boolean {
  const words = name.split(/\s+/);

  return words.length >= 2 && words.length <= 5 && words.every((word) => /^\p{Lu}[\p{L}'’.-]*$/u.test(word)) && !/\d/.test(name);
}

export function parseImprint(sections: TextSection[]): Imprint | null {
  // Вихідні дані бувають і в першому «розділі» разом з анотацією — беремо його початок.
  const candidates = sections
    .slice(0, 8)
    .map((section, index) => (section.kind === "chapter" || section.kind === "body" ? (index < 3 ? { ...section, text: section.text.slice(0, 4000) } : null) : section))
    .filter((section): section is TextSection => section !== null)
    .slice(0, 6);

  for (const section of candidates) {
    // Опис може переноситися на наступний рядок — з'єднуємо сусідні рядки.
    const lines = section.text.split("\n").filter((line) => line.trim());

    // Спершу окремі рядки, потім пари сусідніх (опис, перенесений на новий рядок).
    const windows = [...lines, ...lines.slice(0, -1).map((line, i) => `${line} ${lines[i + 1] ?? ""}`)];

    for (const raw of windows) {
      const window = raw.replace(/\s+/g, " ");
      const match = RECORD.exec(window);

      if (!match?.[1] || !match[2]) continue;
      if (ORIGINAL_EDITION.test(window.slice(0, (match.index ?? 0) + match[1].length))) continue;
      // Латинський опис у кириличній книзі — дані оригіналу.
      if (cyrillicShare(match[0]) < 0.5 && cyrillicShare(section.text) >= 0.5) continue;

      const authors = splitAuthors(match[2].replace(/\s*\[.*?\]\s*/g, " ")).filter(looksLikeName);

      if (!authors.length) continue;

      // Назва — остання «фраза» перед описом: відкидаємо УДК/ББК і подібне.
      const rawTitle = match[1].split(/(?:УДК|ББК|UDC|ISBN)[^\p{Lu}]*(?=\p{Lu})|\s{2,}/u).pop() ?? match[1];
      // "Інтернат [Текст] : роман" — позначка носія та жанр після назви.
      const title = cleanValue(stripGenreParenthetical(mainPart(stripAuthorMark(stripHeading(rawTitle.replace(/\s*\[[^\]]*\]\s*/g, " ").trim(), authors)))));

      if (!title || title.length < 2 || /©|isbn|удк|ббк/i.test(title)) continue;

      return { title, authors };
    }
  }

  return null;
}
