import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { LmStudioBookAnalyzer } from "../src/ai/ebookAnalyzer.ts";
import { LmStudioClient } from "../src/ai/lmStudioClient.ts";
import { MetadataCache } from "../src/cache/metadataCache.ts";
import { loadConfig } from "../src/config.ts";
import { Logger } from "../src/logger.ts";
import { runPipeline, type PipelineOptions } from "../src/pipeline.ts";
import { buildReport } from "../src/report.ts";
import { makeTempDir, removeDir } from "./helpers/fixtures.ts";
import { aiReplyFor, buildInbox } from "./helpers/library.ts";
import { createMockFetch } from "./helpers/mockLmStudio.ts";


async function listFiles(dir: string): Promise<string[]> {
  const result: string[] = [];

  for (const entry of await fs.readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) result.push(path.relative(dir, path.join(entry.parentPath, entry.name)));
  }

  return result.sort();
}

describe("Конвеєр (інтеграція, LM Studio підмінено)", () => {
  let root: string;
  let input: string;
  let output: string;

  before(async () => {
    root = await makeTempDir();
    input = path.join(root, "Inbox");
    output = path.join(root, "Library");
    await buildInbox(input);
  });

  after(() => removeDir(root));

  function setup(mockReplies = true) {
    const config = loadConfig({
      BOOKS_INPUT_DIR: input,
      BOOKS_OUTPUT_DIR: output,
      CACHE_DIR: path.join(root, "cache"),
      LOG_DIR: path.join(root, "logs"),
      REPORT_DIR: path.join(root, "reports"),
      AI_RETRY_BASE_DELAY_MS: "1",
    });
    const mock = createMockFetch((call) => {
      if (!mockReplies) return { kind: "network-error" };

      const messages = call.body?.messages as Array<{ content: string }>;
      return { kind: "json", content: aiReplyFor(messages[1]?.content ?? "{}") };
    });
    const client = new LmStudioClient({ ...config.lmStudio, fetch: mock.fetch });
    const analyzer = new LmStudioBookAnalyzer(client, { maxInputChars: config.ai.maxInputChars });

    return { config, mock, analyzer };
  }

  async function run(overrides: Partial<PipelineOptions> & { mockReplies?: boolean } = {}) {
    const { config, mock, analyzer } = setup(overrides.mockReplies ?? true);
    const cache = MetadataCache.inDir(config.cacheDir);
    await cache.load();

    const result = await runPipeline({
      config,
      mode: "organize",
      dryRun: true,
      forceReanalyze: false,
      analyzer,
      catalog: null,
      cache,
      logger: new Logger(null),
      ...overrides,
    });

    return { result, calls: mock.calls, config };
  }

  it("dry-run: визначає книги, не змінюючи файли; AI лише для книг без надійних метаданих", async () => {
    const before = await listFiles(input);
    const { result, calls } = await run();
    const byName = new Map(result.records.map((record) => [record.file.filename, record]));

    assert.deepEqual(await listFiles(input), before, "dry-run не змінює файли");
    await assert.rejects(fs.access(output), "бібліотеку не створено");

    // 1. Усі чотири формати, непідтримувані пропущено.
    assert.equal(result.scan.files.length, 9);
    assert.equal(result.scan.ignored, 1);

    // 2. Надійні метадані — без AI.
    for (const name of ["001.epub", "asdf.fb2", "book2.fb2"]) {
      assert.equal(byName.get(name)?.ai, null, `${name} не мав іти в AI`);
      assert.equal(byName.get(name)?.status, "identified");
    }

    // AI-запити лише для TXT (4 файли); копія EPUB і зламаний PDF — ні.
    assert.equal(calls.length, 4);

    // 3–4. Без метаданих і з неправильною назвою файлу — визначено за вмістом.
    assert.deepEqual(byName.get("scan_77.txt")?.verification?.book.authors, ["Ліна Костенко"]);
    assert.equal(byName.get("Kafka - Der Process.txt")?.verification?.book.title, "Захар Беркут");
    assert.equal(byName.get("Kafka - Der Process.txt")?.status, "identified");

    // 5. Невідомий і вигаданий автори не призначаються.
    assert.equal(byName.get("mystery.txt")?.status, "review");
    assert.equal(byName.get("invented.txt")?.status, "review");

    // Пошкоджений файл — помилка, не виняток.
    assert.equal(byName.get("broken.pdf")?.status, "error");

    // 6–7. Дублікати.
    assert.equal(result.duplicates?.identical.length, 1);
    assert.ok(result.duplicates?.sameBook.some((group) => group.title === "Тигролови" && group.formats.includes("fb2")));

    // План.
    const targets = (result.plan?.moves ?? []).map((move) => path.relative(output, move.target)).sort();
    assert.ok(targets.includes(path.join("Іван Багряний", "Тигролови", "Тигролови.epub")));
    assert.ok(targets.includes(path.join("Іван Багряний", "Тигролови", "Тигролови.fb2")));
    assert.ok(targets.includes(path.join("Террі Пратчетт", "Дискосвіт", "08 - Вартові! Вартові!.fb2")));
    assert.ok(targets.includes(path.join("Needs Review", "mystery.txt")));
    assert.ok(targets.includes(path.join("Needs Review", "invented.txt")));
    assert.ok(targets.includes(path.join("Needs Review", "broken.pdf")));
    assert.ok(result.plan?.skipped.some((skip) => skip.source.endsWith("copy of book.epub")), "ідентична копія лишається на місці");

    // Звіт не містить тексту книг.
    const report = JSON.stringify(buildReport(result, { mode: "organize", dryRun: true, config: setup().config, model: "m" }));
    assert.ok(!report.includes("Експрес мчав на схід. Експрес"));
  });

  it("повторний запуск бере результати з кешу — без нових AI-запитів", async () => {
    const { result, calls } = await run();

    assert.equal(calls.length, 0);
    assert.ok(result.records.filter((record) => record.status !== "error").every((record) => record.fromCache));
  });

  it("--force-reanalyze ігнорує кеш", async () => {
    const { calls } = await run({ forceReanalyze: true });
    assert.equal(calls.length, 4);
  });

  it("LM Studio недоступна: застосунок працює, книги з метаданими визначаються, решта — на перевірку", async () => {
    const { result } = await run({ forceReanalyze: true, mockReplies: false });
    const byName = new Map(result.records.map((record) => [record.file.filename, record]));

    assert.equal(byName.get("001.epub")?.status, "identified");
    assert.equal(byName.get("scan_77.txt")?.status, "review");
    assert.ok(byName.get("scan_77.txt")?.aiError);
    assert.ok(result.aiDisabledReason, "після кількох помилок поспіль AI вимикається");
  });

  it("переривання: обробка зупиняється без помилок", async () => {
    const controller = new AbortController();
    controller.abort();
    const { result } = await run({ forceReanalyze: true, signal: controller.signal });

    assert.equal(result.interrupted, true);
    assert.equal(result.moves.length, 0);
  });

  it("--apply: безпечне переміщення, нічого не перезаписано, копії й оригінали збережено", async () => {
    const journal = path.join(root, "logs", "moves.jsonl");
    const { result } = await run({ dryRun: false, journalFile: journal });

    assert.ok(result.moves.length > 0);
    assert.ok(result.moves.every((move) => move.status === "moved"), JSON.stringify(result.moves.filter((m) => m.status !== "moved")));

    const library = await listFiles(output);
    assert.ok(library.includes(path.join("Іван Багряний", "Тигролови", "Тигролови.epub")));
    assert.ok(library.includes(path.join("Ліна Костенко", "Маруся Чурай", "Маруся Чурай.txt")));
    assert.ok(library.includes(path.join("Іван Франко", "Захар Беркут", "Захар Беркут.txt")));
    assert.ok(library.includes(path.join("Needs Review", "mystery.txt")));

    // Ідентична копія не видалена й не переміщена.
    await fs.access(path.join(input, "nested", "copy of book.epub"));
    assert.equal((await fs.readFile(journal, "utf8")).trim().split("\n").length, result.moves.length);

    // Повторний запуск на тій самій теці: переміщувати нічого (копія лишається на місці).
    const again = await run({ dryRun: false });
    assert.equal(again.result.moves.length, 0);
  });
});
