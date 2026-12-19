/**
 * Необов'язковий OCR для сканованих PDF через зовнішні утиліти:
 * pdftoppm (Poppler) рендерить сторінки, tesseract розпізнає текст.
 * Якщо утиліт немає, OCR просто недоступний — без помилки.
 */

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";


const exec = promisify(execFile);

let availability: Promise<boolean> | null = null;

export function ocrAvailable(): Promise<boolean> {
  availability ??= (async () => {
    try {
      await exec("pdftoppm", ["-v"], { timeout: 10000 });
      await exec("tesseract", ["--version"], { timeout: 10000 });
      return true;
    } catch {
      return false;
    }
  })();

  return availability;
}

export async function ocrPdfPages(filePath: string, pages: number, languages: string): Promise<string[]> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tbo-ocr-"));

  try {
    await exec("pdftoppm", ["-r", "200", "-gray", "-png", "-f", "1", "-l", String(pages), filePath, path.join(dir, "page")], {
      timeout: 120000,
    });

    const images = (await fs.readdir(dir)).filter((name) => name.endsWith(".png")).sort();
    const result: string[] = [];

    for (const image of images) {
      // OCR послідовно: tesseract сам використовує кілька ядер.
      // eslint-disable-next-line no-await-in-loop
      const { stdout } = await exec("tesseract", [path.join(dir, image), "stdout", "-l", languages], {
        timeout: 180000,
        maxBuffer: 16 * 1024 * 1024,
      });
      result.push(stdout);
    }

    return result;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
