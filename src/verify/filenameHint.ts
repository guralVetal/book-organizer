/**
 * Автор і назва з імені файлу, якщо воно має зрозумілу форму:
 *   "Долорес Редондо - Диригент.pdf", "Ілюзія безпеки - Румаан Алам.pdf",
 *   "Дреда_Сей_Мітчелл Загадкова_кімната.pdf", "Іларіон Павлюк Танець недоумка.pdf".
 *
 * Транслітеровані «слаги» (Drakula-Briem-Stokier) не розбираються — для них ім'я файлу лише підтверджує інші джерела.
 */

import { GIVEN_NAMES } from "../utils/givenNames.ts";
import { compareKey } from "../utils/text.ts";


export type FilenameHint = { authors: string[]; title: string | null };

const NAME_WORD = /^(?:\p{Lu}[\p{Ll}'’ʼ]+(?:-\p{Lu}?[\p{Ll}'’ʼ]+)?|\p{Lu}\.)$/u;

function baseName(filename: string): string {
  return filename
    .replace(/\.(?:fb2\.zip|fb2\.epub|fbz|epub|fb2|pdf|txt|zip)$/i, "")
    .replace(/\.\d{4,}$/, "")
    .replace(/\s*\(\d+\)$/, "")
    .trim();
}

function isGiven(word: string): boolean {
  return GIVEN_NAMES.has(compareKey(word)) || GIVEN_NAMES.has(word.toLocaleLowerCase());
}

function nameLike(value: string): boolean {
  const words = value.split(/\s+/).filter(Boolean);
  return words.length >= 2 && words.length <= 4 && words.every((word) => NAME_WORD.test(word));
}

/** Назва з імені файлу — лише якщо це звичайні слова, а не транслітерований слаг. */
function titleOrNull(value: string): string | null {
  const title = value.replace(/_/g, " ").replace(/\s+/g, " ").trim();

  if (title.length < 2) return null;
  // Транслітерований слаг: "Ispanskii-liubovnii-obman", "oliri_bet_kvartira".
  if (/^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)+$/.test(value) || /^[a-z0-9\s'’-]+$/.test(title)) return null;
  if (/\p{Script=Latin}/u.test(title) && /\p{Script=Cyrillic}/u.test(title)) return null;

  return title.charAt(0).toLocaleUpperCase() + title.slice(1);
}

function pick(a: string, b: string): FilenameHint | null {
  const aName = nameLike(a);
  const bName = nameLike(b);
  const aGiven = isGiven(a.split(/\s+/)[0] ?? "");
  const bGiven = isGiven(b.split(/\s+/)[0] ?? "");

  if (aName && (!bName || (aGiven && !bGiven))) return { authors: [a], title: titleOrNull(b) };
  if (bName && (!aName || (bGiven && !aGiven))) return { authors: [b], title: titleOrNull(a) };

  return null;
}

export function parseFilenameHint(filename: string): FilenameHint | null {
  const base = baseName(filename);

  // "Автор - Назва" або "Назва - Автор".
  const dashed = base.split(/\s+[-–—]\s+/);

  if (dashed.length === 2 && dashed[0] && dashed[1]) return pick(dashed[0].trim(), dashed[1].trim());

  // "Филип Рив_Смертные машины": єдине "_" між словами з пробілами — роздільник автора й назви.
  const underscored = base.split("_");

  if (underscored.length === 2 && /\s/.test(base) && underscored[0] && underscored[1]) {
    const hint = pick(underscored[0].trim(), underscored[1].trim());
    if (hint) return hint;
  }

  const parts = base.split(/\s+/).filter(Boolean);

  // "Дреда_Сей_Мітчелл Загадкова_кімната": пробіл розділяє автора й назву, "_" — слова.
  if (parts.length === 2 && base.includes("_")) {
    return pick((parts[0] ?? "").replace(/_/g, " "), (parts[1] ?? "").replace(/_/g, " "));
  }

  // "Іларіон Павлюк Танець недоумка": починається з відомого імені.
  if (parts.length >= 3 && isGiven(parts[0] ?? "") && NAME_WORD.test(parts[0] ?? "") && NAME_WORD.test(parts[1] ?? "")) {
    return { authors: [`${parts[0]} ${parts[1]}`], title: titleOrNull(parts.slice(2).join(" ")) };
  }

  return null;
}

/** Ім'я файлу як можлива назва ("Тут усі брешуть.epub", "Ожинова-зима.epub"): лише звичайні слова мовою книги. */
export function filenameTitle(filename: string): string | null {
  const base = baseName(filename).replace(/\s+EPUB$/i, "").replace(/[_]+/g, " ").trim();

  if (!/\p{Script=Cyrillic}/u.test(base) || /\p{Script=Latin}/u.test(base) || /\d{3,}/.test(base)) return null;

  const words = base.replace(/-/g, " ").split(/\s+/).filter(Boolean);

  if (words.length > 12) return null;

  // "Ожинова-зима" → "Ожинова зима", але "Пікнік-на-узбіччі" теж: дефіси між усіма словами — роздільники.
  const title = /\s/.test(base) ? base : words.join(" ");
  return titleOrNull(title);
}
