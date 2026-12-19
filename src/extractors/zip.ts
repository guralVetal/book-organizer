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

/** Відкриває ZIP лише з читанням центрального каталогу — вміст розпаковується на вимогу. */
export async function openZip(filePath: string): Promise<ZipArchive> {
  const zip = await yauzl.openPromise(filePath, { lazyEntries: true, autoClose: false, strictFileNames: false });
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
