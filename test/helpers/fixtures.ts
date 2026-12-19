/** Генератори синтетичних тестових книг (EPUB, FB2, PDF, TXT). */

import { once } from "node:events";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import yazl from "yazl";


export async function makeTempDir(prefix = "tbo-test-"): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function removeDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
}

/** Кодує текст в однобайтове кодування (windows-1251, koi8-u, windows-1250…). */
export function encodeLegacy(text: string, encoding: string): Buffer {
  const decoder = new TextDecoder(encoding);
  const map = new Map<string, number>();

  for (let byte = 0; byte < 256; byte++) {
    const char = decoder.decode(Uint8Array.of(byte));

    if (!map.has(char)) map.set(char, byte);
  }

  return Buffer.from(
    [...text].map((char) => {
      const byte = map.get(char);

      if (byte === undefined) throw new Error(`Символ ${char} відсутній у ${encoding}`);

      return byte;
    }),
  );
}

// ---------------- EPUB ----------------

export type EpubOptions = {
  title?: string | null;
  creators?: Array<{ name: string; role?: string; fileAs?: string }>;
  language?: string;
  identifiers?: string[];
  publisher?: string;
  date?: string;
  series?: { name: string; index: number; style: "calibre" | "epub3" };
  chapters?: Array<{ id: string; html: string }>;
  cover?: boolean;
  /** Не додавати container.xml (пошкоджений EPUB). */
  omitContainer?: boolean;
};

function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export async function writeEpub(filePath: string, options: EpubOptions = {}): Promise<void> {
  const zip = new yazl.ZipFile();
  zip.addBuffer(Buffer.from("application/epub+zip"), "mimetype", { compress: false });

  if (!options.omitContainer) {
    zip.addBuffer(
      Buffer.from(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`),
      "META-INF/container.xml",
    );
  }

  const chapters = options.chapters ?? [{ id: "ch1", html: "<h1>Chapter 1</h1><p>Some text.</p>" }];
  const meta: string[] = [];

  if (options.title !== null) meta.push(`<dc:title>${xmlEscape(options.title ?? "Untitled")}</dc:title>`);

  for (const [index, creator] of (options.creators ?? []).entries()) {
    const role = creator.role ? ` opf:role="${creator.role}"` : "";
    const fileAs = creator.fileAs ? ` opf:file-as="${xmlEscape(creator.fileAs)}"` : "";
    meta.push(`<dc:creator id="c${index}"${role}${fileAs}>${xmlEscape(creator.name)}</dc:creator>`);
  }

  if (options.language) meta.push(`<dc:language>${options.language}</dc:language>`);

  for (const [index, id] of (options.identifiers ?? []).entries()) {
    meta.push(`<dc:identifier id="id${index}">${xmlEscape(id)}</dc:identifier>`);
  }

  if (options.publisher) meta.push(`<dc:publisher>${xmlEscape(options.publisher)}</dc:publisher>`);
  if (options.date) meta.push(`<dc:date>${options.date}</dc:date>`);

  if (options.series?.style === "calibre") {
    meta.push(`<meta name="calibre:series" content="${xmlEscape(options.series.name)}"/>`);
    meta.push(`<meta name="calibre:series_index" content="${options.series.index}"/>`);
  } else if (options.series?.style === "epub3") {
    meta.push(`<meta property="belongs-to-collection" id="s1">${xmlEscape(options.series.name)}</meta>`);
    meta.push(`<meta refines="#s1" property="collection-type">series</meta>`);
    meta.push(`<meta refines="#s1" property="group-position">${options.series.index}</meta>`);
  }

  if (options.cover) meta.push(`<meta name="cover" content="cover-img"/>`);

  const manifest = chapters.map((chapter) => `<item id="${chapter.id}" href="${chapter.id}.xhtml" media-type="application/xhtml+xml"/>`);

  if (options.cover) manifest.push(`<item id="cover-img" href="images/cover.jpg" media-type="image/jpeg"/>`);

  const spine = chapters.map((chapter) => `<itemref idref="${chapter.id}"/>`);

  zip.addBuffer(
    Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:opf="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    ${meta.join("\n    ")}
  </metadata>
  <manifest>${manifest.join("")}</manifest>
  <spine>${spine.join("")}</spine>
</package>`),
    "OEBPS/content.opf",
  );

  for (const chapter of chapters) {
    zip.addBuffer(
      Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title><style>p{}</style></head><body>${chapter.html}</body></html>`),
      `OEBPS/${chapter.id}.xhtml`,
    );
  }

  if (options.cover) zip.addBuffer(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), "OEBPS/images/cover.jpg");

  zip.end();
  const out = createWriteStream(filePath);
  zip.outputStream.pipe(out);
  await once(out, "close");
}

export async function writeZip(filePath: string, entries: Record<string, string | Buffer>): Promise<void> {
  const zip = new yazl.ZipFile();

  for (const [name, content] of Object.entries(entries)) {
    zip.addBuffer(Buffer.isBuffer(content) ? content : Buffer.from(content), name);
  }

  zip.end();
  const out = createWriteStream(filePath);
  zip.outputStream.pipe(out);
  await once(out, "close");
}

// ---------------- FB2 ----------------

export type Fb2Options = {
  authors?: Array<{ first?: string; middle?: string; last?: string; nickname?: string }>;
  translators?: Array<{ first?: string; last?: string }>;
  title?: string;
  genres?: string[];
  lang?: string;
  sequence?: { name: string; number?: number };
  annotation?: string;
  publisher?: string;
  year?: number;
  isbn?: string;
  body?: string[];
  documentAuthor?: string;
  encoding?: "utf-8" | "windows-1251";
  binarySize?: number;
};

export function buildFb2(options: Fb2Options = {}): string {
  const person = (p: { first?: string; middle?: string; last?: string; nickname?: string }) =>
    [
      p.first ? `<first-name>${xmlEscape(p.first)}</first-name>` : "",
      p.middle ? `<middle-name>${xmlEscape(p.middle)}</middle-name>` : "",
      p.last ? `<last-name>${xmlEscape(p.last)}</last-name>` : "",
      p.nickname ? `<nickname>${xmlEscape(p.nickname)}</nickname>` : "",
    ].join("");

  const titleInfo = [
    ...(options.genres ?? ["prose"]).map((genre) => `<genre>${genre}</genre>`),
    ...(options.authors ?? []).map((author) => `<author>${person(author)}</author>`),
    options.title !== undefined ? `<book-title>${xmlEscape(options.title)}</book-title>` : "",
    options.annotation ? `<annotation><p>${xmlEscape(options.annotation)}</p></annotation>` : "",
    options.lang ? `<lang>${options.lang}</lang>` : "",
    ...(options.translators ?? []).map((translator) => `<translator>${person(translator)}</translator>`),
    options.sequence
      ? `<sequence name="${xmlEscape(options.sequence.name)}"${options.sequence.number !== undefined ? ` number="${options.sequence.number}"` : ""}/>`
      : "",
  ].join("\n      ");

  const publishInfo =
    options.publisher || options.year || options.isbn
      ? `<publish-info>${options.publisher ? `<publisher>${xmlEscape(options.publisher)}</publisher>` : ""}${
        options.year ? `<year>${options.year}</year>` : ""
      }${options.isbn ? `<isbn>${options.isbn}</isbn>` : ""}</publish-info>`
      : "";

  const body = (options.body ?? ["Перший абзац тексту."]).map((p) => `<p>${xmlEscape(p)}</p>`).join("\n");
  const binary = options.binarySize ? `<binary id="cover.jpg" content-type="image/jpeg">${"A".repeat(options.binarySize)}</binary>` : "";

  return `<?xml version="1.0" encoding="${options.encoding ?? "utf-8"}"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
  <description>
    <title-info>
      ${titleInfo}
    </title-info>
    <document-info><author><nickname>${xmlEscape(options.documentAuthor ?? "FB2 Tools User")}</nickname></author></document-info>
    ${publishInfo}
  </description>
  <body><section><title><p>Розділ 1</p></title>${body}</section></body>
  ${binary}
</FictionBook>`;
}

export async function writeFb2(filePath: string, options: Fb2Options = {}): Promise<void> {
  const xml = buildFb2(options);
  const data = options.encoding === "windows-1251" ? encodeLegacy(xml, "windows-1251") : Buffer.from(xml, "utf8");
  await fs.writeFile(filePath, data);
}

// ---------------- PDF ----------------

export type PdfOptions = {
  info?: Record<string, string>;
  /** Рядки тексту для кожної сторінки; порожній масив — сторінка без тексту (як скан). */
  pages: string[][];
};

function pdfString(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) {
    return `(${value.replace(/([\\()])/g, "\\$1")})`;
  }

  // Юнікод у метаданих: UTF-16BE з BOM, у шістнадцятковому вигляді.
  const utf16 = Buffer.from(value, "utf16le");
  utf16.swap16();
  return `<FEFF${utf16.toString("hex").toUpperCase()}>`;
}

export function buildPdf(options: PdfOptions): Buffer {
  const objects: string[] = [];
  const add = (body: string) => {
    objects.push(body);
    return objects.length;
  };

  const catalogId = add("");
  const pagesId = add("");
  const fontId = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const pageIds: number[] = [];

  for (const lines of options.pages) {
    const ops = lines.length
      ? `BT /F1 12 Tf 72 720 Td ${lines.map((line, i) => `${i ? "0 -16 Td " : ""}${pdfString(line)} Tj`).join(" ")} ET`
      : "";
    const contentId = add(`<< /Length ${Buffer.byteLength(ops, "latin1")} >>\nstream\n${ops}\nendstream`);
    pageIds.push(
      add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`),
    );
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;

  const infoEntries = Object.entries(options.info ?? {})
    .map(([key, value]) => `/${key} ${pdfString(value)}`)
    .join(" ");
  const infoId = infoEntries ? add(`<< ${infoEntries} >>`) : null;

  let pdf = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
  const offsets: number[] = [];

  for (const [index, body] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  }

  const xref = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R${infoId ? ` /Info ${infoId} 0 R` : ""} >>\nstartxref\n${xref}\n%%EOF\n`;

  return Buffer.from(pdf, "latin1");
}

export async function writePdf(filePath: string, options: PdfOptions): Promise<void> {
  await fs.writeFile(filePath, buildPdf(options));
}
