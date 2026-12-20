import path from "node:path";

import { utf16WithoutBom } from "../extractors/encoding.ts";
import { httpPrefixedZipOffset, openZip } from "../extractors/zip.ts";
import type { EbookFormat, FormatDetection } from "../types.ts";
import { errorMessage } from "../utils/text.ts";
import { readHead } from "../utils/fsutil.ts";


const HEAD_BYTES = 8192;

export const SUPPORTED_EXTENSIONS: Record<string, EbookFormat> = {
  ".epub": "epub",
  ".fb2": "fb2",
  ".fb2.zip": "fb2",
  ".fbz": "fb2",
  ".pdf": "pdf",
  ".txt": "txt",
};

/** Повертає розширення з урахуванням подвійного ".fb2.zip". */
export function ebookExtension(filename: string): string {
  const lower = filename.toLowerCase();

  if (lower.endsWith(".fb2.zip")) return ".fb2.zip";

  return path.extname(lower);
}

export function formatFromExtension(filename: string): EbookFormat | null {
  return SUPPORTED_EXTENSIONS[ebookExtension(filename)] ?? null;
}

function startsWith(buffer: Buffer, signature: number[]): boolean {
  return signature.every((byte, index) => buffer[index] === byte);
}

/** Чи схожий початок файлу на текст (без нульових байтів і з малою часткою керівних символів). */
export function looksLikeText(head: Buffer): boolean {
  if (head.length === 0) return false;

  // UTF-16 з BOM — текст.
  if (startsWith(head, [0xff, 0xfe]) || startsWith(head, [0xfe, 0xff]) || utf16WithoutBom(head)) return true;

  let control = 0;

  for (const byte of head) {
    if (byte === 0) return false;
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20)) control++;
  }

  return control / head.length < 0.01;
}

function asciiView(head: Buffer): string {
  if (startsWith(head, [0xff, 0xfe])) return head.subarray(2).toString("utf16le");
  if (startsWith(head, [0xfe, 0xff])) {
    const swapped = Buffer.from(head.subarray(2));
    swapped.swap16();
    return swapped.toString("utf16le");
  }

  const utf16 = utf16WithoutBom(head);

  if (utf16 === "utf-16le") return head.toString("utf16le");

  if (utf16 === "utf-16be") {
    const swapped = Buffer.from(head.subarray(0, head.length - (head.length % 2)));
    swapped.swap16();
    return swapped.toString("utf16le");
  }

  return head.toString("latin1");
}

async function detectZip(filePath: string, head: Buffer): Promise<{ format: EbookFormat | null; reason: string }> {
  // EPUB OCF: перший запис "mimetype" без стиснення з вмістом application/epub+zip.
  if (head.subarray(30, 70).toString("latin1").includes("mimetypeapplication/epub+zip")) {
    return { format: "epub", reason: "ZIP із записом mimetype=application/epub+zip" };
  }

  const zip = await openZip(filePath);

  try {
    if (zip.find("META-INF/container.xml")) {
      return { format: "epub", reason: "ZIP із META-INF/container.xml" };
    }

    const fb2 = zip.names.filter((name) => name.toLowerCase().endsWith(".fb2"));

    if (fb2.length >= 1) {
      return { format: "fb2", reason: `ZIP із FB2-файлом ${fb2[0]}` };
    }

    return { format: null, reason: "ZIP-архів без EPUB- чи FB2-вмісту" };
  } finally {
    zip.close();
  }
}

/** Визначає формат за вмістом файлу, а не лише за розширенням. */
export async function detectFormat(filePath: string): Promise<FormatDetection> {
  const extensionFormat = formatFromExtension(path.basename(filePath));
  const result = (format: EbookFormat | null, reason: string, zipped = false): FormatDetection => ({
    format,
    zipped,
    extensionMismatch: format !== null && extensionFormat !== null && format !== extensionFormat,
    reason,
  });

  let head: Buffer;

  try {
    head = await readHead(filePath, HEAD_BYTES);
  } catch (error) {
    return result(null, `Не вдалося прочитати файл: ${errorMessage(error)}`);
  }

  if (head.length === 0) return result(null, "Порожній файл");

  // Файл, заповнений одним байтом (0xFF, 0x00) — пошкоджене копіювання або обірване завантаження.
  if (head.length >= 64 && head.every((byte) => byte === head[0])) {
    return result(null, `Пошкоджений файл: заповнений байтом 0x${(head[0] ?? 0).toString(16).toUpperCase().padStart(2, "0")}`);
  }

  if (head.subarray(0, 1024).includes("%PDF-")) {
    return result("pdf", "Сигнатура %PDF-");
  }

  if (startsWith(head, [0x50, 0x4b, 0x03, 0x04])) {
    try {
      const zip = await detectZip(filePath, head);
      return result(zip.format, zip.reason, true);
    } catch (error) {
      return result(null, `Пошкоджений ZIP-архів: ${errorMessage(error)}`);
    }
  }

  const httpOffset = httpPrefixedZipOffset(head);

  if (httpOffset !== null) {
    try {
      const zip = await detectZip(filePath, head.subarray(httpOffset));
      const note = "перед вмістом записано HTTP-заголовки (файл збережено некоректно, читається без змін)";
      return result(zip.format, `${zip.reason}; ${note}`, true);
    } catch (error) {
      return result(null, `Пошкоджений ZIP-архів після HTTP-заголовків: ${errorMessage(error)}`);
    }
  }

  if (!looksLikeText(head)) {
    return result(null, "Двійковий файл невідомого формату");
  }

  const text = asciiView(head);

  if (/<FictionBook[\s>]/.test(text)) {
    return result("fb2", "XML з кореневим елементом FictionBook");
  }

  if (extensionFormat === "fb2" || extensionFormat === "epub" || extensionFormat === "pdf") {
    // Текстовий файл з розширенням іншого формату: читаємо як TXT, але позначаємо невідповідність.
    return result("txt", `Розширення ${extensionFormat}, але вміст — простий текст`);
  }

  return result("txt", "Текстовий вміст");
}
