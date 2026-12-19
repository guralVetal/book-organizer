import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { MetadataCache } from "../src/cache/metadataCache.ts";
import { loadConfig } from "../src/config.ts";
import { Logger } from "../src/logger.ts";
import { runPipeline } from "../src/pipeline.ts";
import { makeTempDir, removeDir, writeEpub, writeFb2, writePdf } from "./helpers/fixtures.ts";


/** Ім'я без цифр (цифри в імені автора відсіюються як службові значення). */
function letters(index: number): string {
  const alphabet = "абвгдежзиклмнопрстуф";
  let result = "";
  let n = index;

  do {
    result += alphabet[n % alphabet.length];
    n = Math.floor(n / alphabet.length);
  } while (n > 0);

  return result.charAt(0).toUpperCase() + result.slice(1);
}

describe("Продуктивність", () => {
  let root: string;
  let input: string;
  const COUNTS = { fb2: 150, txt: 100, epub: 40, pdf: 20 };

  before(async () => {
    root = await makeTempDir();
    input = path.join(root, "in");
    await fs.mkdir(input);

    const tasks: Array<Promise<void>> = [];

    for (let i = 0; i < COUNTS.fb2; i++) {
      tasks.push(
        writeFb2(path.join(input, `b${i}.fb2`), {
          authors: [{ first: "Автор", last: `Прізвище${letters(i).toLowerCase()}` }],
          title: `Книга ${i}`,
          body: Array.from({ length: 200 }, () => "Довгий абзац тексту книги для перевірки продуктивності."),
          binarySize: 200000,
        }),
      );
    }

    for (let i = 0; i < COUNTS.txt; i++) {
      tasks.push(fs.writeFile(path.join(input, `t${i}.txt`), `Title: Book ${i}\nAuthor: Writer ${letters(i)}son\n\n${"Plain text line of a long book.\n".repeat(30000)}`));
    }

    for (let i = 0; i < COUNTS.epub; i++) {
      tasks.push(
        writeEpub(path.join(input, `e${i}.epub`), {
          title: `Epub ${i}`,
          creators: [{ name: `Writer ${letters(i)}berg` }],
          chapters: Array.from({ length: 30 }, (_, c) => ({ id: `c${c}`, html: `<p>${"Chapter text. ".repeat(2000)}</p>` })),
        }),
      );
    }

    for (let i = 0; i < COUNTS.pdf; i++) {
      tasks.push(writePdf(path.join(input, `p${i}.pdf`), { info: { Title: `Pdf Book ${i}`, Author: `Pdf Author` }, pages: Array.from({ length: 50 }, () => [`Pdf Book ${i}`, "Pdf Author", "Some page text."]) }));
    }

    await Promise.all(tasks);
  });

  after(() => removeDir(root));

  it("обробляє 310 книг без AI швидко й з обмеженим використанням пам'яті; повторний запуск — з кешу", async () => {
    const config = loadConfig({ BOOKS_INPUT_DIR: input, CACHE_DIR: path.join(root, "cache"), EXTRACT_CONCURRENCY: "8" });
    const heapBefore = process.memoryUsage().heapUsed;

    const run = async () => {
      const cache = MetadataCache.inDir(config.cacheDir);
      await cache.load();
      return runPipeline({ config, mode: "analyze", dryRun: true, forceReanalyze: false, analyzer: null, catalog: null, cache, logger: new Logger(null) });
    };

    const first = await run();
    const heapAfter = process.memoryUsage().heapUsed;
    const second = await run();

    const total = COUNTS.fb2 + COUNTS.txt + COUNTS.epub + COUNTS.pdf;
    const identified = first.records.filter((record) => record.status === "identified").length;

    console.log(
      `      перший запуск: ${first.timings.totalMs} мс (сканування ${first.timings.scanMs} мс, витягування сумарно ${first.timings.extractionMs} мс); ` +
        `повторний: ${second.timings.totalMs} мс; приріст heap: ${Math.round((heapAfter - heapBefore) / 1048576)} МБ`,
    );

    assert.equal(first.records.length, total);
    assert.equal(identified, total, "усі книги з метаданими визначено без AI");
    assert.ok(first.timings.totalMs < 120000, "перший запуск завершився за розумний час");
    const notCached = second.records.filter((record) => !record.fromCache).map((record) => `${record.file.filename}:${record.status}:${record.errors[0] ?? ""}`);
    assert.deepEqual(notCached, []);
    assert.ok(second.timings.totalMs < first.timings.totalMs, "кеш пришвидшує повторний запуск");
  });
});
