/**
 * Перекладні видання часто друкують на титулі обидва варіанти:
 *
 *   THREE WOMEN          ХАРКІВ 2022
 *   LISA TADDEO          ТРИ ЖІНКИ
 *                        ЛІЗА ТАДДЕО
 *
 * Модель іноді бере оригінал. Тут шукаємо відповідник мовою видання: ім'я — за транслітерацією,
 * назву — у сусідньому рядку.
 */

import { cleanValue } from "../utils/text.ts";
import { fuzzyNameMatch, scriptOf, toTitleCasing } from "./grounding.ts";


export type NativeCounterpart = { authors: string[]; title: string | null };

const NOT_TITLE = /^(?:роман|повість|оповідання|новели?|збірка|novel|харків|київ|львів|москва|тернопіль|дніпро|одеса|переклад|пер\.|видавництво|бестселер|\d+)\b/iu;

function capitalizeName(value: string): string {
  return value
    .toLocaleLowerCase()
    .replace(/(^|[\s\-'’])(\p{L})/gu, (_, sep: string, letter: string) => sep + letter.toLocaleUpperCase());
}

function nameCandidates(line: string): string[] {
  const words = line.split(/\s+/).filter((word) => /^\p{Lu}[\p{L}'’.-]*$/u.test(word));
  const result: string[] = [];

  for (let size = 4; size >= 2; size--) {
    for (let i = 0; i + size <= words.length; i++) result.push(words.slice(i, i + size).join(" "));
  }

  return result;
}

export function findNativeCounterpart(authors: string[], sectionsText: string, targetScript: string): NativeCounterpart | null {
  const lines = sectionsText.split("\n").map((line) => line.trim()).filter(Boolean);
  const found: string[] = [];
  let anchor = -1;

  for (const author of authors) {
    let match: string | null = null;

    for (let i = 0; i < lines.length && !match; i++) {
      const line = lines[i] ?? "";

      if (scriptOf(line) !== targetScript) continue;

      const size = author.split(/\s+/).length;

      for (const candidate of nameCandidates(line)) {
        const words = candidate.split(" ");

        // Розірвані набором слова ("ДРЕ Д А СЕЙ МІТЧЕ ЛЛ") дають хибні збіги: однолітерні слова — лише ініціали з крапкою.
        if (words.length !== size || words.some((word) => word.replace(/[^\p{L}]/gu, "").length < 2 && !word.endsWith("."))) continue;

        if (fuzzyNameMatch(author, candidate)) {
          match = capitalizeName(candidate);
          if (anchor < 0) anchor = i;
          break;
        }
      }
    }

    if (!match) return null;
    found.push(match);
  }

  return { authors: found, title: anchor >= 0 ? titleNear(lines, anchor, found, targetScript) : null };
}

/** Назва — найближчий рядок над або під іменем автора, тим самим алфавітом. */
function titleNear(lines: string[], anchor: number, authors: string[], targetScript: string): string | null {
  for (const index of [anchor - 1, anchor + 1]) {
    const line = cleanValue(lines[index]);

    if (!line || line.length < 3 || line.length > 80) continue;
    if (scriptOf(line) !== targetScript || NOT_TITLE.test(line)) continue;
    if (authors.some((author) => line.toLocaleLowerCase().includes(author.toLocaleLowerCase()))) continue;

    return toTitleCasing(line);
  }

  return null;
}
