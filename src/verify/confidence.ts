/**
 * Системна оцінка впевненості. Не довіряє самооцінці моделі: рахує підтримку значення
 * незалежними джерелами (noisy-OR) і штрафує за конфлікти між джерелами.
 */

import type { ConfidenceLevel, FieldCandidate, FieldSourceName } from "../types.ts";


export type Thresholds = { high: number; medium: number };

/** Базові ваги джерел. Вбудовані метадані EPUB/FB2 надійніші за властивості PDF. */
export const SOURCE_WEIGHTS = {
  embedded: { epub: 0.8, fb2: 0.85, pdf: 0.45, txt: 0.75 },
  /** AI, значення якого знайдено у вхідних даних. */
  aiGrounded: 0.55,
  /** Значення від AI мовою оригіналу, коли книга видана іншою мовою. */
  aiOtherScript: 0.2,
  /** Бібліографічний опис на звороті титулу ("Назва / Автор ; пер. …"). */
  imprint: 0.65,
  /** AI, значення якого знайдено нечітко (інша форма слова, транслітерація). */
  aiFuzzy: 0.45,
  /** AI, значення якого відсутнє у вхідних даних — ймовірна вигадка. */
  aiUngrounded: 0.12,
  catalogStrong: 0.6,
  catalogWeak: 0.4,
  textTitlePage: 0.35,
  textBody: 0.2,
  filename: 0.12,
  /** Автор/назва, розібрані з імені файлу зрозумілої форми ("Автор - Назва"). */
  filenameParsed: 0.3,
} as const;

export function noisyOr(weights: number[]): number {
  return 1 - weights.reduce((product, weight) => product * (1 - Math.min(Math.max(weight, 0), 0.99)), 1);
}

export type FieldGroup<V> = {
  value: V;
  candidates: FieldCandidate[];
  support: number;
};

export type FieldResolution<V> = {
  value: V | null;
  score: number;
  sources: FieldSourceName[];
  conflicts: Array<FieldGroup<V>>;
};

/**
 * Групує кандидатів за схожістю й обирає групу з найбільшою підтримкою.
 * Значення-«підтвердження» (text, filename) не створюють нових груп — лише підсилюють наявні.
 */
export function resolveField<V>(
  entries: Array<{ candidate: FieldCandidate; value: V }>,
  similar: (a: V, b: V) => boolean,
  displayPriority: FieldSourceName[] = ["embedded", "ai", "catalog"],
): FieldResolution<V> {
  const groups: Array<FieldGroup<V> & { values: Array<{ source: FieldSourceName; value: V }> }> = [];

  for (const entry of entries) {
    const group = groups.find((item) => similar(item.value, entry.value));

    if (group) {
      group.candidates.push(entry.candidate);
      group.values.push({ source: entry.candidate.source, value: entry.value });
    } else {
      groups.push({ value: entry.value, candidates: [entry.candidate], support: 0, values: [{ source: entry.candidate.source, value: entry.value }] });
    }
  }

  // Одне джерело в групі враховується один раз (найбільша вага).
  for (const group of groups) {
    const bySource = new Map<FieldSourceName, number>();

    for (const candidate of group.candidates) {
      bySource.set(candidate.source, Math.max(bySource.get(candidate.source) ?? 0, candidate.weight));
    }

    group.support = noisyOr([...bySource.values()]);

    for (const source of displayPriority) {
      const preferred = group.values.find((item) => item.source === source);

      if (preferred) {
        group.value = preferred.value;
        break;
      }
    }
  }

  groups.sort((a, b) => b.support - a.support);

  const [best, ...others] = groups;

  if (!best) return { value: null, score: 0, sources: [], conflicts: [] };

  // Конфлікт: альтернативне значення від «первинного» джерела (не лише підтвердження).
  const conflicts = others.filter((group) => group.candidates.some((candidate) => candidate.source !== "text" && candidate.source !== "filename"));
  const penalty = conflicts.reduce((product, group) => product * (1 - 0.7 * group.support), 1);

  return {
    value: best.value,
    score: best.support * penalty,
    sources: [...new Set(best.candidates.map((candidate) => candidate.source))],
    conflicts,
  };
}

export function combineScores(authorScore: number, titleScore: number): number {
  // Обидва поля обов'язкові: слабше поле домінує.
  return Math.min(authorScore, titleScore) * 0.7 + ((authorScore + titleScore) / 2) * 0.3;
}

export function levelFor(score: number, thresholds: Thresholds): ConfidenceLevel {
  if (score >= thresholds.high) return "HIGH";
  if (score >= thresholds.medium) return "MEDIUM";

  return "LOW";
}
