import type { EbookFormat, EbookReader, ExtractionResult, FormatDetection, ReadOptions } from "../types.ts";
import { errorMessage } from "../utils/text.ts";
import { readEpub } from "./epubReader.ts";
import { parseImprint } from "./imprint.ts";
import { readFb2 } from "./fb2Reader.ts";
import { readPdf } from "./pdfReader.ts";
import { readTxt } from "./txtReader.ts";


const READERS: Record<EbookFormat, EbookReader> = {
  epub: readEpub,
  fb2: readFb2,
  pdf: readPdf,
  txt: readTxt,
};

export class ExtractionError extends Error {
  constructor(
    message: string,
    readonly format: EbookFormat | null,
  ) {
    super(message);
    this.name = "ExtractionError";
  }
}

/** Єдина точка входу: обирає читач за визначеним (а не заявленим) форматом. */
export async function extractBook(filePath: string, detection: FormatDetection, options: ReadOptions): Promise<ExtractionResult> {
  if (!detection.format) {
    throw new ExtractionError(`Непідтримуваний або пошкоджений файл: ${detection.reason}`, null);
  }

  try {
    const result = await READERS[detection.format](filePath, options, detection);

    result.imprint = parseImprint(result.sections);

    if (detection.extensionMismatch) {
      result.warnings.unshift(`Розширення не відповідає вмісту: ${detection.reason}`);
    }

    return result;
  } catch (error) {
    if (error instanceof ExtractionError) throw error;

    throw new ExtractionError(`Помилка читання ${detection.format.toUpperCase()}: ${errorMessage(error)}`, detection.format);
  }
}
