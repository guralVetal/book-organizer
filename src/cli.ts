/**
 * TextBook Organizer — CLI.
 *
 *   npm run ebook:scan
 *   npm run ebook:analyze
 *   npm run ebook:organize                       (попередній перегляд)
 *   npm run ebook:organize -- --apply            (перемістити файли)
 *   npm run ebook:undo -- --journal <файл> [--apply]
 */

import path from "node:path";
import { parseArgs } from "node:util";

import { Agent, setGlobalDispatcher } from "undici";

import { LmStudioBookAnalyzer } from "./ai/ebookAnalyzer.ts";
import { LmStudioClient } from "./ai/lmStudioClient.ts";
import { MetadataCache } from "./cache/metadataCache.ts";
import { CatalogService, defaultCatalogCacheFile } from "./catalog/catalogService.ts";
import { GoogleBooksProvider, OpenLibraryProvider } from "./catalog/providers.ts";
import { loadConfig, loadDotEnv, parseFormats, type AppConfig } from "./config.ts";
import { Logger } from "./logger.ts";
import { executePlan, planUndo, readJournal } from "./organize/fileOrganizer.ts";
import { runPipeline, type PipelineMode, type PipelineResult, type ProgressReporter } from "./pipeline.ts";
import { buildReport, summarize, writeReport } from "./report.ts";
import { timestamp } from "./utils/fsutil.ts";
import { errorMessage } from "./utils/text.ts";


const HELP = `TextBook Organizer

Команди:
  scan        знайти книги, визначити формати й однакові файли
  analyze     визначити авторів і назви (без переміщення)
  organize    скласти план і (з --apply) розкласти файли
  undo        повернути файли на місце за журналом переміщень

Параметри:
  --input <dir>          вхідний каталог (BOOKS_INPUT_DIR)
  --output <dir>         бібліотека (BOOKS_OUTPUT_DIR)
  --format <list>        epub,fb2,pdf,txt
  --dry-run              лише показати план (типово)
  --apply                справді перемістити файли
  --force-reanalyze      ігнорувати кеш
  --online / --offline   увімкнути / вимкнути зовнішні каталоги
  --no-ai                не звертатися до LM Studio
  --concurrency <n>      паралельне витягування тексту
  --report <file>        шлях до JSON-звіту
  --journal <file>       журнал переміщень (для undo)
  --verbose              показувати попередження для кожного файлу
`;

const colors = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string) => (text: string) => (colors ? `\x1b[${code}m${text}\x1b[0m` : text);
const green = paint("32");
const yellow = paint("33");
const red = paint("31");
const dim = paint("2");
const bold = paint("1");

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} с`;
}

function consoleReporter(config: AppConfig, verbose: boolean): ProgressReporter {
  let lastScanUpdate = 0;

  return {
    scanProgress(done, total) {
      if (!process.stdout.isTTY || Date.now() - lastScanUpdate < 200) return;

      lastScanUpdate = Date.now();
      process.stdout.write(`\rХешування: ${done}/${total}`);
    },
    scanDone(result) {
      if (process.stdout.isTTY) process.stdout.write("\r\x1b[K");

      console.log(`Знайдено файлів: ${bold(String(result.files.length))} (пропущено непідтримуваних: ${result.ignored}, хеші з кешу: ${result.hashesReused})`);

      for (const error of result.errors) console.log(red(`  ✖ ${error.path}: ${error.error}`));
    },
    bookDone(record, done, total) {
      const v = record.verification;
      const name = record.file.relPath;
      const level = v?.level ?? "—";
      const aiMark = record.ai ? (record.timings.inferenceMs > 0 ? `AI ${seconds(record.timings.inferenceMs)}` : "AI з кешу") : null;
      const marks = [record.fromCache ? "кеш" : null, aiMark, record.catalog ? "каталог" : null]
        .filter(Boolean)
        .join(", ");
      const prefix = dim(`[${done}/${total}]`);

      if (record.status === "error") {
        console.log(`${prefix} ${red("✖")} ${name} — ${red(record.errors[0] ?? "помилка")}`);
      } else if (record.status === "review") {
        const reason = v?.notes[0] ?? v?.conflicts[0] ?? "низька впевненість";
        console.log(`${prefix} ${yellow("?")} ${name} — ${yellow(`перевірка (${v?.score ?? 0}): ${reason}`)}${marks ? dim(` [${marks}]`) : ""}`);
      } else {
        const book = v?.book;
        const series = book?.series ? dim(` · ${book.series}${book.seriesIndex ? ` #${book.seriesIndex}` : ""}`) : "";
        const levelText = level === "HIGH" ? green(level) : yellow(level);
        console.log(`${prefix} ${green("✓")} ${name} → ${bold(book?.authors.join(", ") ?? "")} — ${book?.title ?? ""}${series} ${levelText} ${dim(`${v?.score}`)}${marks ? dim(` [${marks}]`) : ""}`);
      }

      if (verbose) {
        for (const warning of record.extraction?.warnings ?? []) console.log(dim(`      ⚠ ${warning}`));
        for (const conflict of v?.conflicts ?? []) console.log(yellow(`      ≠ ${conflict}`));
      }
    },
    aiDisabled(reason) {
      console.log(red(`\n⚠ ${reason}\n`));
    },
    moveDone(result, index, total) {
      const mark = result.status === "moved" ? green("→") : red("✖");
      console.log(`${dim(`[${index + 1}/${total}]`)} ${mark} ${path.relative(config.inputDir, result.source)} ${dim("→")} ${path.relative(config.outputDir, result.target)}${result.error ? red(` (${result.error})`) : ""}`);
    },
  };
}

function printResult(result: PipelineResult, mode: PipelineMode, dryRun: boolean, config: AppConfig): void {
  const summary = summarize(result);

  if (mode !== "scan" && result.duplicates) {
    const d = result.duplicates;

    if (result.scan.identicalGroups.length || d.sameBook.length || d.possible.length) {
      console.log(bold("\n=== ДУБЛІКАТИ (нічого не видаляється) ==="));

      for (const group of result.scan.identicalGroups) {
        console.log(`  ≡ Однакові файли: ${group.map((file) => file.relPath).join(" | ")}`);
      }

      for (const group of d.sameBook) {
        console.log(`  📚 ${group.author} — ${group.title}: ${group.formats.join(", ")} (${group.files.length} файли)`);
      }

      for (const group of d.editions) {
        console.log(`  🗐 Різні видання «${group.title}»: ${group.editions.map((edition) => edition.label).join(" | ")}`);
      }

      for (const group of d.possible) {
        console.log(yellow(`  ? Можливий дублікат (${group.reason}): ${group.files.map((file) => path.basename(file)).join(" | ")}`));
      }
    }
  } else if (mode === "scan") {
    const errors = result.records.filter((record) => record.status === "error");
    const mismatched = result.records.filter((record) => record.detection.extensionMismatch);

    if (result.scan.identicalGroups.length) {
      console.log(bold("\n=== ОДНАКОВІ ФАЙЛИ ==="));

      for (const group of result.scan.identicalGroups) console.log(`  ≡ ${group.map((file) => file.relPath).join(" | ")}`);
    }

    for (const record of mismatched) console.log(yellow(`  ⚠ ${record.file.relPath}: ${record.detection.reason}`));
    for (const record of errors) console.log(red(`  ✖ ${record.file.relPath}: ${record.errors[0]}`));

    const byFormat = new Map<string, number>();

    for (const record of result.records) {
      const format = record.detection.format ?? "невідомо";
      byFormat.set(format, (byFormat.get(format) ?? 0) + 1);
    }

    console.log(`\nФормати: ${[...byFormat.entries()].map(([format, count]) => `${format}: ${count}`).join(", ") || "—"}`);
  }

  if (mode === "organize" && result.plan) {
    console.log(bold(`\n=== ${dryRun ? "ПЛАН (попередній перегляд)" : "ПЕРЕМІЩЕННЯ"} ===`));

    if (dryRun) {
      for (const move of result.plan.moves) {
        const mark = move.kind === "review" ? yellow("?") : move.kind === "duplicate" ? dim("≡") : green("→");
        console.log(`  ${mark} ${path.relative(config.inputDir, move.source)}\n      ${dim("→")} ${path.relative(config.outputDir, move.target)}${move.kind !== "organize" || move.reason !== "HIGH" ? dim(`  (${move.reason})`) : ""}`);
      }
    }

    for (const skip of result.plan.skipped) console.log(dim(`  · ${path.relative(config.inputDir, skip.source)}: ${skip.reason}`));
  }

  console.log(bold("\n=== ПІДСУМОК ==="));
  console.log(`Знайдено файлів:          ${summary.filesFound}`);

  if (mode !== "scan") {
    console.log(`Визначено:                ${green(String(summary.identified))} (HIGH: ${summary.high}, MEDIUM: ${summary.medium})`);
    console.log(`Потребують перевірки:     ${summary.needsReview ? yellow(String(summary.needsReview)) : "0"}`);
    console.log(`Помилки:                  ${summary.errors ? red(String(summary.errors)) : "0"}`);
    console.log(`З кешу:                   ${summary.fromCache}`);
    console.log(`Запитів до AI:            ${summary.aiRequests}`);
    console.log(`Збігів у каталогах:       ${summary.catalogMatches}`);
    console.log(`Групи дублікатів:         однакові ${summary.identicalGroups}, одна книга ${summary.sameBookGroups}, видання ${summary.editionGroups}, можливі ${summary.possibleDuplicates}`);
  } else {
    console.log(`Групи однакових файлів:   ${summary.identicalGroups}`);
  }

  if (mode === "organize") {
    console.log(dryRun ? `Заплановано переміщень:   ${summary.planned}` : `Переміщено:               ${green(String(summary.moved))}, помилок: ${summary.moveFailures}`);
  }

  const t = result.timings;
  console.log(dim(`Час: усього ${seconds(t.totalMs)} · сканування ${seconds(t.scanMs)} · витягування ${seconds(t.extractionMs)} · AI ${seconds(t.inferenceMs)} · каталоги ${seconds(t.catalogMs)}`));

  if (result.interrupted) console.log(yellow("\nОбробку перервано користувачем. Оброблені результати збережено в кеш."));

  if (mode === "organize" && dryRun) {
    console.log(`\nЦе попередній перегляд — файли не змінювалися.\nДля переміщення: ${bold("npm run ebook:organize -- --apply")}`);
  }
}

async function runUndo(config: AppConfig, journal: string | undefined, apply: boolean, signal: AbortSignal): Promise<void> {
  if (!journal) throw new Error("Вкажи журнал: --journal <файл>");

  const entries = await readJournal(path.resolve(journal));
  const plan = planUndo(entries);
  console.log(`Записів у журналі: ${entries.length}`);

  const results = await executePlan(plan, { dryRun: !apply, journalFile: null, signal });

  for (const result of results) {
    const mark = result.status === "failed" ? red("✖") : green("←");
    console.log(`${mark} ${result.source} → ${result.target}${result.error ? red(` (${result.error})`) : ""}`);
  }

  if (!apply) console.log(`\nЦе попередній перегляд. Для відкату: ${bold("npm run ebook:undo -- --journal <файл> --apply")}`);

  void config;
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      input: { type: "string" },
      output: { type: "string" },
      format: { type: "string" },
      "dry-run": { type: "boolean" },
      apply: { type: "boolean" },
      "force-reanalyze": { type: "boolean" },
      online: { type: "boolean" },
      offline: { type: "boolean" },
      "no-ai": { type: "boolean" },
      concurrency: { type: "string" },
      report: { type: "string" },
      journal: { type: "string" },
      verbose: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  const command = positionals[0] as PipelineMode | "undo" | undefined;

  if (values.help || !command || !["scan", "analyze", "organize", "undo"].includes(command)) {
    console.log(HELP);
    process.exitCode = values.help ? 0 : 1;
    return;
  }

  loadDotEnv();
  const config = loadConfig();

  if (values.input) config.inputDir = path.resolve(values.input);
  if (values.output) config.outputDir = path.resolve(values.output);
  if (values.format) config.formats = parseFormats(values.format);
  if (values.online) config.catalog.enabled = true;
  if (values.offline) config.catalog.enabled = false;
  if (values["no-ai"]) config.ai.enabled = false;
  if (values.concurrency) config.extraction.concurrency = Math.max(1, Number(values.concurrency) || 1);

  // Переміщення лише з явним --apply; --dry-run має пріоритет.
  const dryRun = !values.apply || !!values["dry-run"];

  // Graceful interruption: перший Ctrl+C завершує поточні книги й зберігає кеш, другий — негайний вихід.
  const controller = new AbortController();
  process.on("SIGINT", () => {
    if (controller.signal.aborted) {
      console.log(red("\nПримусове завершення."));
      process.exit(130);
    }

    console.log(yellow("\nЗупиняюся після поточних операцій… (Ctrl+C ще раз — негайно)"));
    controller.abort(new Error("interrupted"));
  });

  if (command === "undo") {
    await runUndo(config, values.journal, !!values.apply, controller.signal);
    return;
  }

  // Тайм-аути undici за замовчуванням (300 с) не повинні обривати довгі запити до моделі.
  setGlobalDispatcher(new Agent({ headersTimeout: config.lmStudio.timeoutMs + 10000, bodyTimeout: config.lmStudio.timeoutMs + 10000 }));

  const logger = new Logger(config.logDir);
  const mode = command;

  console.log(bold("\n=== TEXTBOOK ORGANIZER ==="));
  console.log(`Команда:  ${mode}${mode === "organize" ? (dryRun ? " (попередній перегляд)" : red(" (ПЕРЕМІЩЕННЯ)")) : ""}`);
  console.log(`Вхід:     ${config.inputDir}`);

  if (mode === "organize") console.log(`Вихід:    ${config.outputDir}`);

  console.log(`Формати:  ${config.formats.join(", ")}`);

  let analyzer: LmStudioBookAnalyzer | null = null;
  let model: string | null = null;

  if (mode !== "scan" && config.ai.enabled) {
    const client = new LmStudioClient({ ...config.lmStudio, logger });
    const health = await client.healthCheck(controller.signal);

    if (health.ok) {
      analyzer = new LmStudioBookAnalyzer(client, { maxInputChars: config.ai.maxInputChars });
      model = config.lmStudio.model;
      console.log(`AI:       ${config.lmStudio.model} @ ${config.lmStudio.baseUrl}${health.modelLoaded ? "" : yellow(" (модель не в списку завантажених — LM Studio спробує завантажити її за запитом)")}`);
    } else {
      console.log(yellow(`AI:       LM Studio недоступна (${config.lmStudio.baseUrl}: ${health.error}). Книги без надійних метаданих підуть у Needs Review.`));
    }
  } else if (mode !== "scan") {
    console.log("AI:       вимкнено");
  }

  const catalog =
    mode !== "scan" && config.catalog.enabled
      ? new CatalogService([new OpenLibraryProvider(), new GoogleBooksProvider(config.catalog.googleApiKey)], {
        cacheFile: defaultCatalogCacheFile(config.cacheDir),
        cacheTtlDays: config.catalog.cacheTtlDays,
        minIntervalMs: config.catalog.minIntervalMs,
        timeoutMs: config.catalog.timeoutMs,
        logger,
      })
      : null;

  if (mode !== "scan") console.log(`Каталоги: ${catalog ? "увімкнено (Open Library, Google Books)" : "вимкнено"}`);

  console.log("");

  const cache = MetadataCache.inDir(config.cacheDir);
  await cache.load();

  const journalFile = mode === "organize" && !dryRun ? path.resolve(values.journal ?? path.join(config.logDir, `moves-${timestamp()}.jsonl`)) : null;

  const result = await runPipeline({
    config,
    mode,
    dryRun,
    forceReanalyze: !!values["force-reanalyze"],
    analyzer,
    catalog,
    cache,
    logger,
    reporter: consoleReporter(config, !!values.verbose),
    signal: controller.signal,
    journalFile,
  });

  await catalog?.save();
  printResult(result, mode, dryRun, config);

  const reportFile = await writeReport(config.reportDir, buildReport(result, { mode, dryRun, config, model }), values.report);
  console.log(dim(`\nЗвіт:   ${reportFile}`));

  if (logger.file) console.log(dim(`Журнал: ${logger.file}`));
  if (journalFile && result.moves.some((move) => move.status === "moved")) {
    console.log(dim(`Переміщення: ${journalFile} (відкат: npm run ebook:undo -- --journal "${journalFile}" --apply)`));
  }

  await logger.close();

  if (result.moves.some((move) => move.status === "failed")) process.exitCode = 2;
}

main().catch((error) => {
  console.error(red(`\nКритична помилка: ${errorMessage(error)}`));
  process.exitCode = 1;
});
