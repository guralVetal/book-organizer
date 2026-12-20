import { open, readFile } from "node:fs/promises";

import yauzl from "yauzl";


export type ZipArchive = {
  /** Імена записів (без каталогів). */
  names: string[];
  has(name: string): boolean;
  /** Знаходить запис без урахування регістру. */
  find(name: string): string | null;
  /** Читає запис, не більше maxBytes розпакованих байтів. */
  read(name: string, maxBytes: number): Promise<Buffer>;
  close(): void;
};

const MAX_ENTRIES = 20000;

const ZIP_SIGNATURE = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const MAX_PREFIXED_BYTES = 256 * 1024 * 1024;

/**
 * Зміщення ZIP усередині файлу, якщо перед ним записано HTTP-заголовки
 * ("h2 200", "HTTP/1.1 200 OK" … порожній рядок … PK) — так зберігають деякі менеджери завантажень.
 */
export function httpPrefixedZipOffset(head: Buffer): number | null {
  const text = head.subarray(0, 32).toString("latin1");

  if (!/^(?:HTTP\/\d(?:\.\d)?|h[23]) \d{3}\b/.test(text)) return null;

  const offset = head.indexOf(ZIP_SIGNATURE);

  if (offset <= 0) return null;

  const headers = head.subarray(0, offset).toString("latin1");
  return /\r?\n\r?\n$/.test(headers) ? offset : null;
}

async function openYauzl(filePath: string): Promise<yauzl.ZipFile> {
  const options = { lazyEntries: true, autoClose: false, strictFileNames: false };
  const handle = await open(filePath, "r");
  let head: Buffer;

  try {
    const buffer = Buffer.alloc(65536);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    head = buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }

  const offset = httpPrefixedZipOffset(head);

  if (offset === null) return yauzl.openPromise(filePath, options);

  // Файл на диску не змінюється: ZIP читається з пам'яті без префікса.
  const data = await readFile(filePath);

  if (data.length > MAX_PREFIXED_BYTES) throw new Error("Завеликий файл з HTTP-заголовками перед ZIP");

  return yauzl.fromBufferPromise(data.subarray(offset), options);
}

/** Відкриває ZIP лише з читанням центрального каталогу — вміст розпаковується на вимогу. */
export async function openZip(filePath: string): Promise<ZipArchive> {
  const zip = await openYauzl(filePath);
  const entries = new Map<string, yauzl.Entry>();
  const lower = new Map<string, string>();

  try {
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName.endsWith("/")) continue;

      entries.set(entry.fileName, entry);
      lower.set(entry.fileName.toLowerCase(), entry.fileName);

      if (entries.size > MAX_ENTRIES) {
        throw new Error("Забагато записів в архіві");
      }
    }
  } catch (error) {
    zip.close();
    throw error;
  }

  return {
    names: [...entries.keys()],
    has: (name) => entries.has(name),
    find: (name) => (entries.has(name) ? name : lower.get(name.toLowerCase()) ?? null),
    async read(name, maxBytes) {
      const entry = entries.get(name);

      if (!entry) throw new Error(`Запис не знайдено в архіві: ${name}`);

      const stream = await zip.openReadStreamPromise(entry);
      const chunks: Buffer[] = [];
      let total = 0;

      try {
        for await (const chunk of stream) {
          const buffer = chunk as Buffer;
          chunks.push(buffer);
          total += buffer.length;

          if (total >= maxBytes) break;
        }
      } finally {
        stream.destroy();
      }

      return Buffer.concat(chunks).subarray(0, maxBytes);
    },
    close: () => zip.close(),
  };
}
