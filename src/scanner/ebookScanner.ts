import fs from "node:fs/promises";
import path from "node:path";

import type { EbookFormat, ScannedFile } from "../types.ts";
import { createLimiter } from "../utils/concurrency.ts";
import { isInside, sha256File } from "../utils/fsutil.ts";
import { errorMessage } from "../utils/text.ts";
import { ebookExtension, formatFromExtension } from "./formatDetector.ts";


export type ScanOptions = {
  formats: EbookFormat[];
  /** Імена каталогів, які пропускаються (без урахування регістру). */
  excludedDirs: string[];
  /** Абсолютні шляхи, які пропускаються (наприклад, вихідна бібліотека). */
  excludedPaths?: string[];
  hashConcurrency?: number;
  /** Повертає відомий хеш, якщо розмір і час зміни не змінилися (кеш). */
  knownHash?: (filePath: string, size: number, mtimeMs: number) => string | null;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
};

export type ScanResult = {
  files: ScannedFile[];
  /** Файли з непідтримуваними розширеннями або форматами поза фільтром. */
  ignored: number;
  errors: Array<{ path: string; error: string }>;
  /** Групи однакових за SHA-256 файлів (лише групи з ≥2 файлів). */
  identicalGroups: ScannedFile[][];
  hashesReused: number;
};

type Candidate = { path: string; size: number; mtimeMs: number };

export async function scanDirectory(rootDir: string, options: ScanOptions): Promise<ScanResult> {
  const root = path.resolve(rootDir);
  const excludedNames = new Set(options.excludedDirs.map((name) => name.toLowerCase()));
  const excludedPaths = (options.excludedPaths ?? []).map((item) => path.resolve(item));
  const formats = new Set(options.formats);
  const candidates: Candidate[] = [];
  const errors: ScanResult["errors"] = [];
  let ignored = 0;

  async function walk(dir: string): Promise<void> {
    if (options.signal?.aborted) return;

    let entries;

    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      errors.push({ path: dir, error: errorMessage(error) });
      return;
    }

    const subdirs: string[] = [];

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);

      if (entry.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        if (excludedNames.has(entry.name.toLowerCase())) continue;
        if (excludedPaths.some((excluded) => isInside(fullPath, excluded))) continue;

        subdirs.push(fullPath);
        continue;
      }

      if (!entry.isFile()) continue;

      const format = formatFromExtension(entry.name);

      if (!format || !formats.has(format)) {
        ignored++;
        continue;
      }

      candidates.push({ path: fullPath, size: 0, mtimeMs: 0 });
    }

    for (const subdir of subdirs) {
      // Послідовний обхід дерева: глибина обмежена, а порядок результатів стабільний.
      // eslint-disable-next-line no-await-in-loop
      await walk(subdir);
    }
  }

  await walk(root);

  const limit = createLimiter(options.hashConcurrency ?? 4);
  let done = 0;
  let hashesReused = 0;

  const scanned = await Promise.all(
    candidates.map((candidate) =>
      limit(async (): Promise<ScannedFile | null> => {
        if (options.signal?.aborted) return null;

        try {
          const stat = await fs.stat(candidate.path);
          let sha256 = options.knownHash?.(candidate.path, stat.size, stat.mtimeMs) ?? null;

          if (sha256) {
            hashesReused++;
          } else {
            sha256 = await sha256File(candidate.path);
          }

          const filename = path.basename(candidate.path);

          return {
            path: candidate.path,
            relPath: path.relative(root, candidate.path),
            filename,
            extension: ebookExtension(filename),
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            sha256,
            extensionFormat: formatFromExtension(filename),
          };
        } catch (error) {
          errors.push({ path: candidate.path, error: errorMessage(error) });
          return null;
        } finally {
          done++;
          options.onProgress?.(done, candidates.length);
        }
      }),
    ),
  );

  const files = scanned.filter((file): file is ScannedFile => file !== null).sort((a, b) => a.relPath.localeCompare(b.relPath));

  return { files, ignored, errors, identicalGroups: groupIdentical(files), hashesReused };
}

export function groupIdentical(files: ScannedFile[]): ScannedFile[][] {
  const byHash = new Map<string, ScannedFile[]>();

  for (const file of files) {
    const group = byHash.get(file.sha256) ?? [];
    group.push(file);
    byHash.set(file.sha256, group);
  }

  return [...byHash.values()].filter((group) => group.length > 1);
}
