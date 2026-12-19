import { pathToFileURL } from "node:url";

import type { EbookReader, ExtractionResult, TextSection } from "../types.ts";
import { splitAuthors } from "../utils/names.ts";
import { cleanValue, errorMessage } from "../utils/text.ts";
import {
  assembleText,
  classifySection,
  emptyMetadata,
  finishSections,
  sanitizeMetadata,
  textIsbns,
  textQuality,
} from "./common.ts";
import { ocrAvailable, ocrPdfPages } from "./ocr.ts";


type PdfJs = typeof import("pdfjs-dist/legacy/build/pdf.mjs");

let pdfjsPromise: Promise<PdfJs> | null = null;

function loadPdfJs(): Promise<PdfJs> {
  pdfjsPromise ??= import("pdfjs-dist/legacy/build/pdf.mjs");
  return pdfjsPromise;
}

/** Середня кількість непробільних символів на сторінку, нижче якої PDF вважається сканом. */
const SCANNED_CHARS_PER_PAGE = 25;

type TextItem = { str?: string; hasEOL?: boolean };

function pageText(items: TextItem[]): string {
  return items.map((item) => (item.str ?? "") + (item.hasEOL ? "\n" : " ")).join("");
}

export const readPdf: EbookReader = async (filePath, options) => {
  const started = Date.now();
  const warnings: string[] = [];
  const pdfjs = await loadPdfJs();

  // Документ читається частинами з диска (range-запити), а не повністю в пам'ять.
  const task = pdfjs.getDocument({
    url: pathToFileURL(filePath).href,
    verbosity: 0,
    disableFontFace: true,
    useSystemFonts: false,
    disableAutoFetch: true,
    disableStream: true,
    stopAtErrors: false,
  });

  try {
    const doc = await task.promise;
    const metadata = emptyMetadata();
    const metadataSources: string[] = [];

    try {
      const { info, metadata: xmp } = await doc.getMetadata();
      const docInfo = (info ?? {}) as Record<string, unknown>;

      metadata.title = cleanValue(docInfo.Title);
      metadata.authors = splitAuthors(cleanValue(docInfo.Author));
      metadata.language = cleanValue(docInfo.Language);

      const subject = cleanValue(docInfo.Subject);

      if (subject) metadata.description = subject;
      if (metadata.title || metadata.authors.length) metadataSources.push("pdf-info");

      if (xmp) {
        const xmpTitle = cleanValue(xmp.get("dc:title"));
        const xmpCreator = xmp.get("dc:creator");

        if (xmpTitle && !metadata.title) metadata.title = xmpTitle;

        if (!metadata.authors.length && xmpCreator) {
          const creators = Array.isArray(xmpCreator) ? xmpCreator.map(String) : [String(xmpCreator)];
          metadata.authors = creators.flatMap((creator) => splitAuthors(creator));
        }

        if (xmpTitle || xmpCreator) metadataSources.push("pdf-xmp");
      }
    } catch (error) {
      warnings.push(`Не вдалося прочитати властивості PDF: ${errorMessage(error)}`);
    }

    metadata.contributors = metadata.authors.map((name) => ({ name, role: "author" as const }));

    const pagesToRead = Math.min(doc.numPages, options.pdfMaxPages);
    const pageTexts: string[] = [];
    let collected = 0;

    for (let number = 1; number <= pagesToRead; number++) {
      if (collected >= options.maxChars * 1.5) break;

      try {
        // Сторінки читаються по черзі, доки не набереться достатньо тексту.
        // eslint-disable-next-line no-await-in-loop
        const page = await doc.getPage(number);
        // eslint-disable-next-line no-await-in-loop
        const content = await page.getTextContent();
        const text = pageText(content.items as TextItem[]);
        pageTexts.push(text);
        collected += text.length;
        page.cleanup();
      } catch (error) {
        warnings.push(`Сторінка ${number}: ${errorMessage(error)}`);
        pageTexts.push("");
      }
    }

    const nonSpace = pageTexts.reduce((sum, text) => sum + text.replace(/\s+/g, "").length, 0);
    const likelyScanned = pageTexts.length > 0 && nonSpace / pageTexts.length < SCANNED_CHARS_PER_PAGE;
    let ocrUsed = false;
    let texts = pageTexts;

    if (likelyScanned) {
      warnings.push("PDF схожий на скан: текстовий шар порожній або майже порожній");

      if (options.ocrEnabled) {
        if (await ocrAvailable()) {
          try {
            texts = await ocrPdfPages(filePath, Math.min(options.ocrMaxPages, doc.numPages), options.ocrLanguages);
            ocrUsed = true;
          } catch (error) {
            warnings.push(`OCR не вдався: ${errorMessage(error)}`);
          }
        } else {
          warnings.push("OCR увімкнено, але pdftoppm/tesseract не знайдено в PATH");
        }
      }
    }

    const sections: TextSection[] = [];

    for (const [index, text] of texts.entries()) {
      if (!text.trim()) continue;

      sections.push({ kind: classifySection(text, sections.length), text, source: `page ${index + 1}` });
    }

    const finished = finishSections(sections);
    const text = assembleText(finished, options.maxChars);
    const quality = textQuality(text);

    if (quality === "empty") {
      warnings.push("Текст не витягнуто — ідентифікація можлива лише за метаданими");
    }

    const result: ExtractionResult = {
      format: "pdf",
      metadata: sanitizeMetadata(metadata),
      metadataSources,
      sections: finished,
      text,
      textQuality: likelyScanned && !ocrUsed && quality === "good" ? "poor" : quality,
      textIsbns: textIsbns(text),
      warnings,
      pdf: { pageCount: doc.numPages, pagesRead: pageTexts.length, likelyScanned, ocrUsed },
      durationMs: Date.now() - started,
    };

    return result;
  } finally {
    await task.destroy();
  }
};
