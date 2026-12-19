import type { EbookReader, ExtractionResult, TextSection } from "../types.ts";
import { readHead } from "../utils/fsutil.ts";
import { normalizePersonName, splitAuthors } from "../utils/names.ts";
import { cleanValue, normalizeText } from "../utils/text.ts";
import { assembleText, emptyMetadata, finishSections, parseYear, sanitizeMetadata, textIsbns, textQuality } from "./common.ts";
import { decodeBuffer, detectEncoding } from "./encoding.ts";


/**
 * Заголовок у стилі Project Gutenberg:
 *   Title: Pride and Prejudice
 *   Author: Jane Austen
 *   Language: English
 */
function parseHeaderFields(lines: string[]) {
  const fields = new Map<string, string>();

  for (const line of lines) {
    const match = /^\s*(title|author|authors|translator|language|release date|автор|назва|мова|перекладач)\s*:\s*(.+)$/i.exec(line);

    if (match?.[1] && match[2] && !fields.has(match[1].toLowerCase())) {
      fields.set(match[1].toLowerCase(), match[2].trim());
    }
  }

  return fields;
}

export const readTxt: EbookReader = async (filePath, options) => {
  const started = Date.now();
  const warnings: string[] = [];
  // Кирилиця в UTF-8 — 2 байти на символ; запас на заголовки й порожні рядки.
  const buffer = await readHead(filePath, options.maxChars * 4 + 16384);
  const guess = detectEncoding(buffer);

  if (guess.confidence < 0.5) {
    warnings.push(`Кодування визначено ненадійно: ${guess.encoding} (${guess.confidence.toFixed(2)})`);
  }

  const raw = normalizeText(decodeBuffer(buffer, guess));
  const metadata = emptyMetadata();
  const metadataSources: string[] = [];
  const lines = raw.split("\n");
  const headerLines = lines.slice(0, 300);
  const fields = parseHeaderFields(headerLines);
  const sections: TextSection[] = [];

  const startMarker = headerLines.findIndex((line) => /^\*{3}\s*START OF (THE|THIS) PROJECT GUTENBERG/i.test(line));

  if (fields.has("title") || fields.has("назва")) {
    metadata.title = cleanValue(fields.get("title") ?? fields.get("назва"));
    metadata.authors = splitAuthors(fields.get("author") ?? fields.get("authors") ?? fields.get("автор"));

    const translator = normalizePersonName(fields.get("translator") ?? fields.get("перекладач"));

    metadata.contributors = [
      ...metadata.authors.map((name) => ({ name, role: "author" as const })),
      ...(translator ? [{ name: translator, role: "translator" as const }] : []),
    ];
    metadata.language = cleanValue(fields.get("language") ?? fields.get("мова"));
    metadata.year = parseYear(fields.get("release date"));
    metadataSources.push("txt-header");
  }

  if (startMarker >= 0) {
    sections.push({ kind: "title-page", text: lines.slice(0, startMarker).join("\n"), source: "header" });
    sections.push({ kind: "chapter", text: lines.slice(startMarker + 1).join("\n"), source: "body" });
  } else {
    // Перші непорожні рядки зазвичай містять автора й назву.
    let titleEnd = 0;
    let nonEmpty = 0;

    while (titleEnd < lines.length && nonEmpty < 12 && titleEnd < 60) {
      if (lines[titleEnd]?.trim()) nonEmpty++;
      titleEnd++;
    }

    sections.push({ kind: "title-page", text: lines.slice(0, titleEnd).join("\n"), source: "start" });
    sections.push({ kind: "chapter", text: lines.slice(titleEnd).join("\n"), source: "body" });
  }

  const finished = finishSections(sections);
  const text = assembleText(finished, options.maxChars);

  const result: ExtractionResult = {
    format: "txt",
    metadata: sanitizeMetadata(metadata),
    metadataSources,
    sections: finished,
    text,
    textQuality: textQuality(text),
    textIsbns: textIsbns(text),
    warnings,
    encoding: guess.encoding,
    durationMs: Date.now() - started,
  };

  return result;
};
