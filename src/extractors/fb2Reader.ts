import type { Contributor, EbookReader, ExtractionResult, TextSection } from "../types.ts";
import { readHead } from "../utils/fsutil.ts";
import { normalizeIsbn } from "../utils/isbn.ts";
import { normalizePersonName } from "../utils/names.ts";
import { cleanValue, decodeEntities, htmlToText } from "../utils/text.ts";
import {
  assembleText,
  emptyMetadata,
  finishSections,
  parseSeriesIndex,
  parseYear,
  sanitizeMetadata,
  textIsbns,
  textQuality,
} from "./common.ts";
import { decodeBuffer, detectEncoding, supportedEncoding } from "./encoding.ts";
import { asArray, attr, createXmlParser, nodeText, xmlDeclaredEncoding, type XmlNode } from "./xml.ts";
import { openZip } from "./zip.ts";


const INITIAL_BYTES = 1024 * 1024;
const MAX_BYTES = 8 * 1024 * 1024;

const parser = createXmlParser(["author", "translator", "genre", "sequence", "isbn"]);

function decodeFb2(buffer: Buffer): { text: string; encoding: string } {
  const declared = supportedEncoding(xmlDeclaredEncoding(buffer));
  const guess = detectEncoding(buffer);

  // BOM має пріоритет; інакше — оголошене кодування; якщо його немає — евристика.
  const encoding = guess.bom ? guess.encoding : declared ?? guess.encoding;
  return { text: decodeBuffer(buffer, { ...guess, encoding }), encoding };
}

/** Читає початок FB2 (або FB2 з ZIP), поступово збільшуючи обсяг, доки не знайдено кінець опису. */
async function loadHead(filePath: string, zipped: boolean): Promise<{ text: string; encoding: string }> {
  let size = INITIAL_BYTES;

  for (;;) {
    let buffer: Buffer;

    if (zipped) {
      // eslint-disable-next-line no-await-in-loop
      const zip = await openZip(filePath);

      try {
        const entry = zip.names.find((name) => name.toLowerCase().endsWith(".fb2"));

        if (!entry) throw new Error("В архіві немає FB2-файлу");

        // eslint-disable-next-line no-await-in-loop
        buffer = await zip.read(entry, size);
      } finally {
        zip.close();
      }
    } else {
      // eslint-disable-next-line no-await-in-loop
      buffer = await readHead(filePath, size);
    }

    const decoded = decodeFb2(buffer);

    if (/<\/(?:\w+:)?description>/.test(decoded.text) || buffer.length < size || size >= MAX_BYTES) {
      return decoded;
    }

    size *= 4;
  }
}

function personName(node: unknown): string | null {
  if (!node || typeof node !== "object") return normalizePersonName(nodeText(node));

  const n = node as XmlNode;
  const parts = [n["first-name"], n["middle-name"], n["last-name"]].map((part) => nodeText(part).trim()).filter(Boolean);
  const full = parts.join(" ");

  return normalizePersonName(full || nodeText(n.nickname));
}

/** Прибирає префікси просторів імен у тегах (<fb:title-info> → <title-info>). */
function stripTagPrefixes(xml: string): string {
  return xml.replace(/<(\/?)[\w-]+:([\w-]+)/g, "<$1$2");
}

/** Запасний розбір пошкодженого XML регулярними виразами. */
function regexFallback(description: string) {
  const pick = (tag: string) => {
    const match = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`).exec(description);
    return match?.[1] ? cleanValue(htmlToText(match[1])) : null;
  };

  const authorBlock = /<author>([\s\S]*?)<\/author>/.exec(description)?.[1] ?? "";
  const pickFrom = (block: string, tag: string) => cleanValue(new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(block)?.[1] ?? "");
  const author = [pickFrom(authorBlock, "first-name"), pickFrom(authorBlock, "middle-name"), pickFrom(authorBlock, "last-name")]
    .filter(Boolean)
    .join(" ");

  return { title: pick("book-title"), author: normalizePersonName(author), lang: pick("lang") };
}

export const readFb2: EbookReader = async (filePath, options, detection) => {
  const started = Date.now();
  const warnings: string[] = [];
  const { text: xml, encoding } = await loadHead(filePath, detection.zipped);
  const source = stripTagPrefixes(xml);
  const metadata = emptyMetadata();
  const metadataSources: string[] = [];
  const description = /<description[\s>][\s\S]*?<\/description>/.exec(source)?.[0];

  if (!description) {
    warnings.push("Не знайдено блок <description>");
  } else {
    try {
      const parsed = parser.parse(description) as XmlNode;
      const desc = (parsed.description ?? {}) as XmlNode;
      const titleInfo = (desc["title-info"] ?? {}) as XmlNode;
      const publishInfo = (desc["publish-info"] ?? {}) as XmlNode;
      const contributors: Contributor[] = [];

      for (const author of asArray(titleInfo.author)) {
        const name = personName(author);

        if (name) contributors.push({ name, role: "author" });
      }

      for (const translator of asArray(titleInfo.translator)) {
        const name = personName(translator);

        if (name) contributors.push({ name, role: "translator" });
      }

      metadata.contributors = contributors;
      metadata.authors = contributors.filter((item) => item.role === "author").map((item) => item.name);
      metadata.title = cleanValue(nodeText(titleInfo["book-title"]));
      metadata.genres = asArray(titleInfo.genre).map(nodeText).map((genre) => genre.trim()).filter(Boolean);
      metadata.language = cleanValue(nodeText(titleInfo.lang));
      metadata.description = cleanValue(nodeText(titleInfo.annotation));

      // Лише серія автора (title-info): sequence у publish-info — видавнича серія, а не цикл творів.
      const sequence = asArray(titleInfo.sequence).find((item) => attr(item, "name"));

      if (sequence) {
        metadata.series = cleanValue(attr(sequence, "name"));
        metadata.seriesIndex = parseSeriesIndex(attr(sequence, "number"));
      }

      metadata.publisher = cleanValue(nodeText(publishInfo.publisher));
      metadata.year = parseYear(nodeText(publishInfo.year)) ?? parseYear(nodeText(titleInfo.date));

      for (const isbn of asArray(publishInfo.isbn)) {
        const raw = nodeText(isbn).trim();
        const normalized = normalizeIsbn(raw);

        if (raw) metadata.identifiers.push(raw);
        if (normalized) metadata.isbns.push(normalized);
      }

      const coverImage = ((titleInfo.coverpage ?? {}) as XmlNode).image;
      const href = attr(asArray(coverImage)[0], "href");

      if (href) metadata.cover = { href: href.replace(/^#/, ""), mediaType: null };

      metadataSources.push("fb2-title-info");

      if (Object.keys(publishInfo).length) metadataSources.push("fb2-publish-info");

      // Парсер толерантний до помилок і може повернути неповну структуру — доповнюємо регулярними виразами.
      if (!metadata.title || !metadata.authors.length) {
        const fallback = regexFallback(description);

        if (!metadata.title && fallback.title) {
          metadata.title = fallback.title;
          warnings.push("Назву взято запасним розбором (XML опису пошкоджений)");
        }

        if (!metadata.authors.length && fallback.author) {
          metadata.authors = [fallback.author];
          metadata.contributors.unshift({ name: fallback.author, role: "author" });
          warnings.push("Автора взято запасним розбором (XML опису пошкоджений)");
        }
      }
    } catch (error) {
      warnings.push(`Пошкоджений XML опису, використано запасний розбір: ${String(error).slice(0, 200)}`);

      const fallback = regexFallback(description);
      metadata.title = fallback.title;
      metadata.authors = fallback.author ? [fallback.author] : [];
      metadata.contributors = metadata.authors.map((name) => ({ name, role: "author" as const }));
      metadata.language = fallback.lang;
      metadataSources.push("fb2-regex");
    }
  }

  // Основний текст: перший <body> без name="notes".
  const sections: TextSection[] = [];
  const bodyMatch = /<body(?![^>]*name\s*=\s*["']notes["'])[^>]*>([\s\S]*?)(?:<\/body>|$)/.exec(source);

  if (bodyMatch?.[1]) {
    const body = bodyMatch[1].slice(0, options.maxChars * 6);
    const bodyTitle = /^\s*<title>([\s\S]*?)<\/title>/.exec(body)?.[1];

    if (bodyTitle) sections.push({ kind: "title-page", text: htmlToText(bodyTitle), source: "body-title" });

    sections.push({ kind: "chapter", text: htmlToText(body.replace(/<binary[\s\S]*$/, "")), source: "body" });
  } else {
    warnings.push("Не знайдено <body> з текстом");
  }

  const finished = finishSections(sections);
  const text = assembleText(finished, options.maxChars);
  const annotationIsbns = textIsbns(decodeEntities(description ?? ""));

  const result: ExtractionResult = {
    format: "fb2",
    metadata: sanitizeMetadata(metadata),
    metadataSources,
    sections: finished,
    text,
    textQuality: textQuality(text),
    textIsbns: [...new Set([...textIsbns(text), ...annotationIsbns])],
    warnings,
    encoding,
    durationMs: Date.now() - started,
  };

  return result;
};
