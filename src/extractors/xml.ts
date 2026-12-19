import { XMLParser } from "fast-xml-parser";

import { decodeEntities } from "../utils/text.ts";


/**
 * Безпечний XML-парсер: сутності DOCTYPE не розкриваються (захист від XXE та «billion laughs»),
 * префікси просторів імен прибираються (dc:title → title), значення лишаються рядками.
 */
export function createXmlParser(arrayTags: string[] = []): XMLParser {
  const arrays = new Set(arrayTags);

  return new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    removeNSPrefix: true,
    processEntities: false,
    htmlEntities: false,
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: true,
    textNodeName: "#text",
    ignoreDeclaration: true,
    ignorePiTags: true,
    isArray: (name) => arrays.has(name),
  });
}

export type XmlNode = Record<string, unknown>;

export function asArray<T = unknown>(value: unknown): T[] {
  if (value === undefined || value === null) return [];
  return (Array.isArray(value) ? value : [value]) as T[];
}

/** Текстовий вміст вузла (рекурсивно, для змішаного вмісту). */
export function nodeText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return decodeEntities(String(value));
  if (Array.isArray(value)) return value.map(nodeText).filter(Boolean).join(" ");

  if (typeof value === "object") {
    return Object.entries(value as XmlNode)
      .filter(([key]) => !key.startsWith("@_"))
      .map(([, child]) => nodeText(child))
      .filter(Boolean)
      .join(" ");
  }

  return "";
}

export function attr(value: unknown, name: string): string | null {
  if (!value || typeof value !== "object") return null;

  const raw = (value as XmlNode)[`@_${name}`];
  return raw === undefined || raw === null ? null : decodeEntities(String(raw)).trim();
}

/** Визначає кодування з XML-декларації. */
export function xmlDeclaredEncoding(head: Buffer): string | null {
  const prolog = head.subarray(0, 200).toString("latin1");
  const match = /<\?xml[^>]*encoding\s*=\s*["']([\w.:-]+)["']/i.exec(prolog);
  return match?.[1]?.toLowerCase() ?? null;
}
