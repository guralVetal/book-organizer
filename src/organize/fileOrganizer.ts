/**
 * Планування й безпечне виконання переміщень.
 * Гарантії: наявні файли ніколи не перезаписуються, переміщення перевіряється,
 * кожне успішне переміщення записується в журнал (для відкату).
 */

import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import type { DuplicateAction } from "../config.ts";
import { workKey, editionKey, editionLabel } from "../dedupe/duplicateDetector.ts";
import type { BookRecord } from "../types.ts";
import { pathExists, sha256File } from "../utils/fsutil.ts";
import { errorMessage } from "../utils/text.ts";


export const NEEDS_REVIEW_DIR = "Needs Review";
export const DUPLICATES_DIR = "Duplicates";

const MAX_SEGMENT = 100;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

/** Безпечна назва файлу чи папки для Windows/Linux/macOS. */
export function sanitizeSegment(value: string, maxLength = MAX_SEGMENT): string {
  let result = value
    .normalize("NFC")
    .replace(/\s*:\s*/g, " - ")
    .replace(/[\\/]/g, "-")
    .replace(/"/g, "'")
    // "Чому люди тупі? Психологія дурості" → "Чому люди тупі. Психологія дурості".
    .replace(/\?+(?=\s+\S)/g, ".")
    .replace(/[?*]/g, "")
    .replace(/[<>|]/g, "_")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "");

  if (result.length > maxLength) {
    const cut = result.slice(0, maxLength);
    const space = cut.lastIndexOf(" ");
    result = (space > maxLength * 0.6 ? cut.slice(0, space) : cut).replace(/[. ,\-–]+$/, "");
  }

  if (!result) result = "_";
  if (WINDOWS_RESERVED.test(result.split(".")[0] ?? "")) result = `${result}_`;

  return result;
}

export function authorFolderName(authors: string[]): string {
  if (authors.length === 0) return "Unknown";
  if (authors.length <= 3) return sanitizeSegment(authors.join(", "));

  return sanitizeSegment(`${authors[0]} et al`);
}

function formatIndex(index: number): string {
  if (Number.isInteger(index)) return String(index).padStart(2, "0");

  const [whole, fraction] = String(index).split(".");
  return `${(whole ?? "0").padStart(2, "0")}.${fraction ?? "0"}`;
}

export type MoveKind = "organize" | "review" | "duplicate";

export type PlannedMove = {
  source: string;
  target: string;
  sha256: string;
  kind: MoveKind;
  reason: string;
};

export type PlanSkip = { source: string; reason: string };

export type OrganizationPlan = {
  moves: PlannedMove[];
  skipped: PlanSkip[];
};

export type PlanOptions = {
  outputDir: string;
  duplicateAction: DuplicateAction;
};

/** Розширення з урахуванням ".fb2.zip". */
function fileExtension(record: BookRecord): string {
  return record.file.extension || path.extname(record.file.filename).toLowerCase();
}

/** Цільовий каталог і базова назва файлу для визначеної книги. */
export function destinationFor(record: BookRecord, outputDir: string): { dir: string; baseName: string } | null {
  const book = record.verification?.book;

  if (!book?.title || !book.authors.length) return null;

  const author = authorFolderName(book.authors);
  const title = sanitizeSegment(book.title);

  if (book.series) {
    const prefix = book.seriesIndex !== null ? `${formatIndex(book.seriesIndex)} - ` : "";
    return { dir: path.join(outputDir, author, sanitizeSegment(book.series)), baseName: sanitizeSegment(`${prefix}${book.title}`) };
  }

  return { dir: path.join(outputDir, author, title), baseName: title };
}

/** Ключ для порівняння шляхів без урахування регістру (Windows, macOS). */
function pathKey(target: string): string {
  return path.resolve(target).normalize("NFC").toLowerCase();
}

export async function planOrganization(records: BookRecord[], options: PlanOptions): Promise<OrganizationPlan> {
  const moves: PlannedMove[] = [];
  const skipped: PlanSkip[] = [];
  const reserved = new Set<string>();
  const placedHashes = new Map<string, string>();

  /** Знаходить вільне ім'я: "Назва.epub", "Назва (2).epub"… Повертає null, якщо такий самий файл уже там. */
  async function freeTarget(dir: string, baseName: string, extension: string, sha256: string): Promise<string | null> {
    for (let n = 1; n < 1000; n++) {
      const name = n === 1 ? `${baseName}${extension}` : `${baseName} (${n})${extension}`;
      const target = path.join(dir, name);
      const key = pathKey(target);

      if (reserved.has(key)) continue;

      // Послідовна перевірка кандидатів, доки не знайдеться вільне ім'я.
      // eslint-disable-next-line no-await-in-loop
      if (await pathExists(target)) {
        // eslint-disable-next-line no-await-in-loop
        if ((await sha256File(target).catch(() => null)) === sha256) return null;

        continue;
      }

      reserved.add(key);
      return target;
    }

    throw new Error(`Не вдалося знайти вільне ім'я для ${baseName}${extension}`);
  }

  // Порядок: спершу визначені книги, згруповані за твором (щоб основне видання отримало «чисту» назву).
  const identified = records.filter((record) => record.status === "identified" && destinationFor(record, options.outputDir));
  const groups = new Map<string, BookRecord[]>();

  for (const record of identified) {
    const key = workKey(record) ?? record.file.path;
    const list = groups.get(key) ?? [];
    list.push(record);
    groups.set(key, list);
  }

  for (const list of groups.values()) {
    // Основне видання — найпоширеніше (або перше) для кожного формату.
    const editionCounts = new Map<string, number>();

    for (const record of list) editionCounts.set(editionKey(record), (editionCounts.get(editionKey(record)) ?? 0) + 1);

    const primaryEdition = [...editionCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    const usedExtensions = new Set<string>();

    const ordered = [...list].sort((a, b) => Number(editionKey(b) === primaryEdition) - Number(editionKey(a) === primaryEdition));

    for (const record of ordered) {
      const destination = destinationFor(record, options.outputDir);

      if (!destination) continue;

      const extension = fileExtension(record);
      const source = record.file.path;

      if (pathKey(path.dirname(source)) === pathKey(destination.dir) && path.basename(source).startsWith(destination.baseName)) {
        skipped.push({ source, reason: "уже на своєму місці" });
        continue;
      }

      const earlier = placedHashes.get(record.file.sha256);

      if (earlier) {
        if (options.duplicateAction === "move") {
          // eslint-disable-next-line no-await-in-loop
          const target = await freeTarget(path.join(options.outputDir, DUPLICATES_DIR), path.parse(record.file.filename).name, extension, "");

          if (target) moves.push({ source, target, sha256: record.file.sha256, kind: "duplicate", reason: `ідентичний файлу ${earlier}` });
        } else {
          skipped.push({ source, reason: `ідентичний дублікат ${earlier} — залишено на місці` });
        }

        continue;
      }

      // Кілька файлів одного формату — різні видання: розрізняємо за назвою.
      let baseName = destination.baseName;

      if (usedExtensions.has(extension)) {
        baseName = sanitizeSegment(`${destination.baseName} (${editionLabel(record)})`);
      }

      usedExtensions.add(extension);

      // eslint-disable-next-line no-await-in-loop
      const target = await freeTarget(destination.dir, baseName, extension, record.file.sha256);

      if (!target) {
        skipped.push({ source, reason: "такий самий файл уже є в бібліотеці" });
        continue;
      }

      placedHashes.set(record.file.sha256, source);
      moves.push({
        source,
        target,
        sha256: record.file.sha256,
        kind: "organize",
        reason: record.verification?.level === "MEDIUM" ? "MEDIUM — потребує перегляду" : "HIGH",
      });
    }
  }

  // Невизначені книги й помилки — до "Needs Review" з оригінальною назвою файлу.
  for (const record of records) {
    if (record.status === "identified" && destinationFor(record, options.outputDir)) continue;

    if (record.status === "skipped") {
      skipped.push({ source: record.file.path, reason: "обробку перервано" });
      continue;
    }

    const reviewDir = path.join(options.outputDir, NEEDS_REVIEW_DIR);

    if (pathKey(path.dirname(record.file.path)) === pathKey(reviewDir)) {
      skipped.push({ source: record.file.path, reason: "уже в Needs Review" });
      continue;
    }

    const parsed = path.parse(record.file.filename.replace(/\.fb2\.zip$/i, ""));
    const base = sanitizeSegment(record.file.filename.toLowerCase().endsWith(".fb2.zip") ? parsed.name + parsed.ext : parsed.name);
    // eslint-disable-next-line no-await-in-loop
    const target = await freeTarget(reviewDir, base, fileExtension(record), record.file.sha256);

    if (!target) {
      skipped.push({ source: record.file.path, reason: "такий самий файл уже в Needs Review" });
      continue;
    }

    const reason = record.status === "error" ? `помилка: ${record.errors[0] ?? "невідома"}` : `низька впевненість (${record.verification?.score ?? 0})`;
    moves.push({ source: record.file.path, target, sha256: record.file.sha256, kind: "review", reason });
  }

  return { moves, skipped };
}

// ---------------- Виконання ----------------

export class MoveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MoveError";
  }
}

const LINK_UNSUPPORTED = new Set(["EXDEV", "EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EINVAL", "EACCES"]);

/**
 * Переміщує файл без перезапису цілі:
 *  1) hard link + видалення оригіналу (атомарно; link не перезаписує наявний файл);
 *  2) якщо link неможливий (інший диск, FAT) — копія у тимчасовий staging-файл,
 *     перевірка SHA-256, перейменування в ціль, видалення оригіналу.
 */
export async function safeMove(source: string, target: string, expectedSha256: string | null): Promise<"link" | "copy"> {
  const sourceStat = await fs.stat(source);
  await fs.mkdir(path.dirname(target), { recursive: true });

  if (await pathExists(target)) throw new MoveError(`Ціль уже існує: ${target}`);

  try {
    await fs.link(source, target);
    const targetStat = await fs.stat(target);

    if (targetStat.size !== sourceStat.size) {
      await fs.unlink(target);
      throw new MoveError("Розмір після переміщення не збігається");
    }

    await fs.unlink(source);
    return "link";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;

    if (code === "EEXIST") throw new MoveError(`Ціль уже існує: ${target}`);
    if (error instanceof MoveError) throw error;
    if (!code || !LINK_UNSUPPORTED.has(code)) throw error;
  }

  const staging = path.join(path.dirname(target), `.tbo-staging-${randomBytes(6).toString("hex")}.part`);

  try {
    await fs.copyFile(source, staging, fsConstants.COPYFILE_EXCL);

    const hash = await sha256File(staging);
    const expected = expectedSha256 ?? (await sha256File(source));

    if (hash !== expected) throw new MoveError("Контрольна сума копії не збігається з оригіналом");
    if (await pathExists(target)) throw new MoveError(`Ціль з'явилася під час копіювання: ${target}`);

    await fs.rename(staging, target);
  } catch (error) {
    await fs.rm(staging, { force: true });
    throw error;
  }

  const targetStat = await fs.stat(target);

  if (targetStat.size !== sourceStat.size) throw new MoveError("Розмір після копіювання не збігається");

  await fs.unlink(source);
  return "copy";
}

export type MoveResult = PlannedMove & { status: "moved" | "planned" | "failed" | "cancelled"; method?: "link" | "copy"; error?: string };

export type ExecuteOptions = {
  dryRun: boolean;
  journalFile: string | null;
  signal?: AbortSignal;
  onMove?: (result: MoveResult, index: number, total: number) => void;
};

export async function executePlan(plan: OrganizationPlan, options: ExecuteOptions): Promise<MoveResult[]> {
  const results: MoveResult[] = [];

  if (options.dryRun) {
    return plan.moves.map((move) => ({ ...move, status: "planned" }));
  }

  if (options.journalFile) await fs.mkdir(path.dirname(options.journalFile), { recursive: true });

  for (const [index, move] of plan.moves.entries()) {
    if (options.signal?.aborted) {
      results.push({ ...move, status: "cancelled" });
      continue;
    }

    let result: MoveResult;

    try {
      // Переміщення виконуються строго по черзі — так простіше гарантувати відсутність конфліктів.
      // eslint-disable-next-line no-await-in-loop
      const method = await safeMove(move.source, move.target, move.sha256);

      // eslint-disable-next-line no-await-in-loop
      if (!(await pathExists(move.target)) || (await pathExists(move.source))) {
        throw new MoveError("Перевірка після переміщення не пройдена");
      }

      if (options.journalFile) {
        // eslint-disable-next-line no-await-in-loop
        await fs.appendFile(
          options.journalFile,
          `${JSON.stringify({ time: new Date().toISOString(), source: move.source, target: move.target, sha256: move.sha256, kind: move.kind })}\n`,
          "utf8",
        );
      }

      result = { ...move, status: "moved", method };
    } catch (error) {
      result = { ...move, status: "failed", error: errorMessage(error) };
    }

    results.push(result);
    options.onMove?.(result, index, plan.moves.length);
  }

  return results;
}

export type JournalEntry = { time: string; source: string; target: string; sha256: string; kind: MoveKind };

export async function readJournal(journalFile: string): Promise<JournalEntry[]> {
  const content = await fs.readFile(journalFile, "utf8");
  return content
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as JournalEntry);
}

/** Відкат за журналом: повертає файли на початкові місця (теж без перезапису). */
export function planUndo(entries: JournalEntry[]): OrganizationPlan {
  return {
    moves: [...entries].reverse().map((entry) => ({
      source: entry.target,
      target: entry.source,
      sha256: entry.sha256,
      kind: entry.kind,
      reason: "відкат",
    })),
    skipped: [],
  };
}
