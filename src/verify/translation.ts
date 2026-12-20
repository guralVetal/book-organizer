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

import { cleanValue, levenshtein } from "../utils/text.ts";
import { fuzzyNameMatch, scriptOf, toTitleCasing, translitKey } from "./grounding.ts";


export type NativeCounterpart = { authors: string[]; title: string | null };

const NOT_TITLE = /^(?:роман|повість|оповідання|новели?|збірка|novel|харків|київ|львів|москва|тернопіль|дніпро|одеса|переклад|пер\.|видавництво|бестселер|\d+)(?!\p{L})/iu;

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

    if (!match) {
      const spaced = findSpacedName(author, lines, targetScript);

      if (spaced) {
        match = spaced.name;
        if (anchor < 0) anchor = spaced.line;
      }
    }

    if (!match) return null;
    found.push(match);
  }

  return { authors: found, title: anchor >= 0 ? titleNear(lines, anchor, found, targetScript) : null };
}

/** Назва — найближчий рядок над або під іменем автора, тим самим алфавітом. */
/** Усі способи розбити рядок на `parts` непорожніх частин. */
function splits(value: string, parts: number): string[][] {
  if (parts === 1) return [[value]];

  const result: string[][] = [];

  for (let i = 2; i <= value.length - 2 * (parts - 1); i++) {
    for (const rest of splits(value.slice(i), parts - 1)) result.push([value.slice(0, i), ...rest]);
  }

  return result;
}

/**
 * Ім'я, набране розрядкою: "Ш А Р І Л А П Е Н А", "С Т І ВЕН П Р О Т Е Р О".
 * Літери рядка зливаються й розбиваються на стільки слів, скільки їх в імені від AI.
 */
function findSpacedName(author: string, lines: string[], targetScript: string): { name: string; line: number } | null {
  const size = author.split(/\s+/).length;

  if (size < 1 || size > 3) return null;

  for (let i = 0; i < Math.min(lines.length, 80); i++) {
    const line = lines[i] ?? "";
    const tokens = line.split(/\s+/).filter(Boolean);

    if (scriptOf(line) !== targetScript || tokens.length < 4) continue;
    // Розрядка: більшість «слів» — окремі літери.
    if (tokens.filter((token) => token.replace(/[^\p{L}]/gu, "").length <= 2).length / tokens.length < 0.6) continue;

    const letters = line.replace(/[^\p{L}'’-]/gu, "");

    if (letters.length < 4 || letters.length > 40) continue;

    // Найкраще розбиття: "ШАРІ ЛАПЕНА", а не "ША РІЛАПЕНА".
    const authorWords = author.split(/\s+/).map((word) => translitKey(word));
    let best: { name: string; cost: number } | null = null;

    for (const parts of splits(letters, size)) {
      const candidate = parts.join(" ");

      if (!fuzzyNameMatch(author, candidate)) continue;

      const cost = parts.reduce((sum, part, index) => sum + levenshtein(translitKey(part), authorWords[index] ?? ""), 0);

      if (!best || cost < best.cost) best = { name: capitalizeName(candidate), cost };
    }

    if (best) return { name: best.name, line: i };
  }

  return null;
}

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
