import path from "node:path";

import type { Contributor, ContributorRole, EbookReader, ExtractionResult, TextSection } from "../types.ts";
import { normalizeIsbn } from "../utils/isbn.ts";
import { normalizePersonName } from "../utils/names.ts";
import { cleanValue, htmlToText } from "../utils/text.ts";
import {
  assembleText,
  classifySection,
  emptyMetadata,
  finishSections,
  parseSeriesIndex,
  parseYear,
  sanitizeMetadata,
  textIsbns,
  textQuality,
} from "./common.ts";
import { asArray, attr, createXmlParser, nodeText, type XmlNode } from "./xml.ts";
import { openZip, type ZipArchive } from "./zip.ts";


const MAX_XML_BYTES = 2 * 1024 * 1024;
const MAX_CHAPTER_BYTES = 512 * 1024;
const MAX_SPINE_ITEMS = 25;

const ROLE_MAP: Record<string, ContributorRole> = {
  aut: "author",
  author: "author",
  trl: "translator",
  translator: "translator",
  edt: "editor",
  editor: "editor",
  ill: "illustrator",
  illustrator: "illustrator",
  aui: "foreword",
  aft: "foreword",
  wpr: "foreword",
  win: "foreword",
};

const parser = createXmlParser(["rootfile", "creator", "contributor", "identifier", "title", "meta", "item", "itemref", "date", "subject", "language"]);

function resolveHref(base: string, href: string): string {
  let decoded = href.split("#")[0] ?? href;

  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // Залишаємо як є.
  }

  return path.posix.normalize(path.posix.join(path.posix.dirname(base), decoded)).replace(/^\/+/, "");
}

async function readXml(zip: ZipArchive, name: string): Promise<XmlNode> {
  const buffer = await zip.read(name, MAX_XML_BYTES);
  return parser.parse(buffer.toString("utf8")) as XmlNode;
}

async function findOpfPath(zip: ZipArchive, warnings: string[]): Promise<string> {
  const containerName = zip.find("META-INF/container.xml");

  if (containerName) {
    const container = await readXml(zip, containerName);
    const rootfiles = asArray<XmlNode>((((container.container as XmlNode)?.rootfiles as XmlNode) ?? {}).rootfile);
    const opf = rootfiles.map((rootfile) => attr(rootfile, "full-path")).find((value) => value && zip.find(value));

    if (opf) return zip.find(opf) ?? opf;

    warnings.push("container.xml не вказує на наявний OPF");
  } else {
    warnings.push("Відсутній META-INF/container.xml");
  }

  const fallback = zip.names.find((name) => name.toLowerCase().endsWith(".opf"));

  if (!fallback) throw new Error("Не знайдено OPF-документ пакета EPUB");

  warnings.push(`Використано знайдений OPF: ${fallback}`);
  return fallback;
}

/** Метадані OPF можуть бути вкладені в dc-metadata/x-metadata (OEB 1.x). */
function flattenMetadata(metadata: XmlNode): XmlNode {
  const result: XmlNode = { ...metadata };

  for (const key of ["dc-metadata", "x-metadata"]) {
    const nested = metadata[key];

    if (nested && typeof nested === "object") {
      for (const [childKey, value] of Object.entries(nested as XmlNode)) {
        result[childKey] = [...asArray(result[childKey]), ...asArray(value)];
      }
    }
  }

  return result;
}

export const readEpub: EbookReader = async (filePath, options) => {
  const started = Date.now();
  const warnings: string[] = [];
  const zip = await openZip(filePath);

  try {
    const opfPath = await findOpfPath(zip, warnings);
    const opf = await readXml(zip, opfPath);
    const pkg = (opf.package ?? {}) as XmlNode;
    const metadataNode = flattenMetadata((pkg.metadata ?? {}) as XmlNode);
    const metas = asArray<XmlNode>(metadataNode.meta);
    const metadata = emptyMetadata();

    // EPUB3: <meta refines="#id" property="role">aut</meta>
    const refines = new Map<string, Map<string, string>>();

    for (const meta of metas) {
      const target = attr(meta, "refines")?.replace(/^#/, "");
      const property = attr(meta, "property");

      if (!target || !property) continue;

      const map = refines.get(target) ?? new Map<string, string>();
      map.set(property, nodeText(meta).trim());
      refines.set(target, map);
    }

    const metaByName = (name: string) => {
      const meta = metas.find((item) => attr(item, "name") === name);
      return meta ? attr(meta, "content") : null;
    };

    const titles = asArray<XmlNode | string>(metadataNode.title);
    const mainTitle = titles.find((title) => {
      const id = attr(title, "id");
      return id && refines.get(id)?.get("title-type") === "main";
    });
    metadata.title = cleanValue(nodeText(mainTitle ?? titles[0]));

    const contributors: Contributor[] = [];

    for (const [tag, defaultRole] of [["creator", "author"], ["contributor", "other"]] as const) {
      for (const node of asArray<XmlNode | string>(metadataNode[tag])) {
        const id = attr(node, "id");
        const roleCode = (attr(node, "role") ?? (id ? refines.get(id)?.get("role") : null) ?? "").toLowerCase();
        const role = roleCode ? ROLE_MAP[roleCode] ?? "other" : defaultRole;
        const display = nodeText(node);
        const fileAs = attr(node, "file-as") ?? (id ? refines.get(id)?.get("file-as") : null);
        const name = normalizePersonName(display || fileAs);

        if (name) contributors.push({ name, role });
      }
    }

    metadata.contributors = contributors;
    metadata.authors = contributors.filter((item) => item.role === "author").map((item) => item.name);
    metadata.language = cleanValue(nodeText(asArray(metadataNode.language)[0]));
    metadata.publisher = cleanValue(nodeText(metadataNode.publisher));
    metadata.description = cleanValue(htmlToText(nodeText(metadataNode.description)));
    metadata.genres = asArray(metadataNode.subject).map(nodeText).map((value) => value.trim()).filter(Boolean);

    for (const node of asArray<XmlNode | string>(metadataNode.identifier)) {
      const value = nodeText(node).trim();
      const scheme = (attr(node, "scheme") ?? "").toLowerCase();

      if (!value) continue;

      metadata.identifiers.push(value);

      const isbn = normalizeIsbn(value);

      if (isbn && (scheme === "isbn" || /isbn/i.test(value) || /^[\d\-\sX]+$/i.test(value))) {
        metadata.isbns.push(isbn);
      }
    }

    const dates = asArray<XmlNode | string>(metadataNode.date);
    const publication = dates.find((date) => /publication/i.test(attr(date, "event") ?? "")) ?? dates[0];
    metadata.year = parseYear(nodeText(publication));

    // Серія: calibre або EPUB3 belongs-to-collection.
    const calibreSeries = metaByName("calibre:series");

    if (calibreSeries) {
      metadata.series = cleanValue(calibreSeries);
      metadata.seriesIndex = parseSeriesIndex(metaByName("calibre:series_index"));
    } else {
      const collection = metas.find((meta) => attr(meta, "property") === "belongs-to-collection");

      if (collection) {
        const id = attr(collection, "id");
        const props = id ? refines.get(id) : undefined;
        const type = props?.get("collection-type");

        if (!type || type === "series") {
          metadata.series = cleanValue(nodeText(collection));
          metadata.seriesIndex = parseSeriesIndex(props?.get("group-position"));
        }
      }
    }

    // Обкладинка: <meta name="cover"> або item з properties="cover-image".
    const items = asArray<XmlNode>(((pkg.manifest ?? {}) as XmlNode).item);
    const coverId = metaByName("cover");
    const coverItem = items.find((item) => (coverId && attr(item, "id") === coverId) || /\bcover-image\b/.test(attr(item, "properties") ?? ""));

    if (coverItem) {
      const href = attr(coverItem, "href");

      if (href) metadata.cover = { href: resolveHref(opfPath, href), mediaType: attr(coverItem, "media-type") };
    }

    // Текст: документи spine по порядку, доки не набереться потрібний обсяг.
    const itemById = new Map(items.map((item) => [attr(item, "id") ?? "", item]));
    const spine = asArray<XmlNode>(((pkg.spine ?? {}) as XmlNode).itemref)
      .map((ref) => itemById.get(attr(ref, "idref") ?? ""))
      .filter((item): item is XmlNode => !!item && /html|xml/i.test(attr(item, "media-type") ?? "html"));

    if (!spine.length) warnings.push("Порожній spine — текст не витягнуто");

    const sections: TextSection[] = [];
    let total = 0;
    let position = 0;

    for (const item of spine.slice(0, MAX_SPINE_ITEMS)) {
      if (total >= options.maxChars) break;

      const href = attr(item, "href");

      if (!href) continue;

      const name = zip.find(resolveHref(opfPath, href));

      if (!name) {
        warnings.push(`Документ spine відсутній в архіві: ${href}`);
        continue;
      }

      // Документи читаються послідовно, щоб зупинитися, щойно тексту достатньо.
      // eslint-disable-next-line no-await-in-loop
      const html = (await zip.read(name, MAX_CHAPTER_BYTES)).toString("utf8");
      const text = htmlToText(html.replace(/^[\s\S]*?<body[^>]*>/i, "")).trim();

      if (text.replace(/\s+/g, "").length < 3) continue; // сторінка-обкладинка без тексту

      const hint = `${attr(item, "id") ?? ""} ${href} ${attr(item, "properties") ?? ""}`;
      sections.push({ kind: classifySection(text, position, hint), text, source: href });
      total += text.length;
      position++;
    }

    const finished = finishSections(sections);
    const text = assembleText(finished, options.maxChars);
    const result: ExtractionResult = {
      format: "epub",
      metadata: sanitizeMetadata(metadata),
      metadataSources: ["opf"],
      sections: finished,
      text,
      textQuality: textQuality(text),
      textIsbns: textIsbns(text),
      warnings,
      durationMs: Date.now() - started,
    };

    return result;
  } finally {
    zip.close();
  }
};
