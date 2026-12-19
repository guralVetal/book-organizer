import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CatalogService, scoreRecord, selectMatch } from "../src/catalog/catalogService.ts";
import { GoogleBooksProvider, OpenLibraryProvider } from "../src/catalog/providers.ts";
import { detectDuplicates } from "../src/dedupe/duplicateDetector.ts";
import type { CatalogRecord } from "../src/types.ts";
import { combineScores, levelFor, noisyOr } from "../src/verify/confidence.ts";
import { verifyBook } from "../src/verify/metadataValidator.ts";
import { makeAi, makeExtraction, makeRecord } from "./helpers/records.ts";


const thresholds = { high: 0.8, medium: 0.6 };
const chapter = "Розділ перший. " + "Звичайний текст роману без імен. ".repeat(20);

describe("Впевненість", () => {
  it("noisy-OR і пороги", () => {
    assert.equal(noisyOr([]), 0);
    assert.ok(Math.abs(noisyOr([0.5, 0.5]) - 0.75) < 1e-9);
    assert.equal(levelFor(0.85, thresholds), "HIGH");
    assert.equal(levelFor(0.7, thresholds), "MEDIUM");
    assert.equal(levelFor(0.3, thresholds), "LOW");
    assert.ok(combineScores(0.9, 0.1) < 0.4, "слабке поле домінує");
  });

  it("FB2 з повними метаданими, підтвердженими титулом — HIGH без AI", () => {
    const v = verifyBook({
      filename: "1234.fb2",
      extraction: makeExtraction("fb2", { title: "Тигролови", authors: ["Іван Багряний"] }, `Іван Багряний\nТигролови\n${chapter}`),
      ai: null,
      catalog: null,
      thresholds,
    });

    assert.equal(v.level, "HIGH");
    assert.deepEqual(v.book.authors, ["Іван Багряний"]);
    assert.equal(v.book.title, "Тигролови");
    assert.deepEqual(v.conflicts, []);
  });

  it("книга без метаданих, визначена AI за титульною сторінкою — щонайменше MEDIUM", () => {
    const v = verifyBook({
      filename: "scan_0001.txt",
      extraction: makeExtraction("txt", {}, `ВАЛЕРІЙ ШЕВЧУК\nДІМ НА ГОРІ\nРоман-балада\n${chapter}`),
      ai: makeAi({ authors: ["Валерій Шевчук"], title: "Дім на горі" }),
      catalog: null,
      thresholds,
    });

    assert.notEqual(v.level, "LOW");
    assert.deepEqual(v.book.authors, ["Валерій Шевчук"]);
    assert.ok(v.sources.author.includes("text"));
  });

  it("неправильне ім'я файлу не заважає визначенню", () => {
    const v = verifyBook({
      filename: "Kafka - Der Process.txt",
      extraction: makeExtraction("txt", {}, `Ліна Костенко\nМаруся Чурай\nІсторичний роман у віршах\n${chapter}`),
      ai: makeAi({ authors: ["Ліна Костенко"], title: "Маруся Чурай" }),
      catalog: null,
      thresholds,
    });

    assert.deepEqual(v.book.authors, ["Ліна Костенко"]);
    assert.equal(v.book.title, "Маруся Чурай");
    assert.notEqual(v.level, "LOW");
  });

  it("вигаданий AI автор (відсутній у вхідних даних) дає LOW", () => {
    const v = verifyBook({
      filename: "book.txt",
      extraction: makeExtraction("txt", {}, chapter),
      ai: makeAi({ authors: ["Лев Толстой"], title: "Війна і мир", confidence: 0.95 }),
      catalog: null,
      thresholds,
    });

    assert.equal(v.level, "LOW", "висока самооцінка AI не рятує непідтверджений результат");
    assert.ok(v.notes.some((note) => note.includes("не знайдено")));
  });

  it("невідомий автор — LOW (до Needs Review), автор не вигадується", () => {
    const v = verifyBook({
      filename: "x.txt",
      extraction: makeExtraction("txt", {}, `Дім на горі\n${chapter}`),
      ai: makeAi({ authors: [], title: "Дім на горі" }),
      catalog: null,
      thresholds,
    });

    assert.equal(v.level, "LOW");
    assert.deepEqual(v.book.authors, []);
    assert.ok(v.notes.includes("Автора не визначено"));
  });

  it("конфлікт авторів між метаданими й AI знижує впевненість", () => {
    const base = { filename: "a.epub", catalog: null, thresholds };
    const extraction = makeExtraction("epub", { title: "Сад Гетсиманський", authors: ["Іван Багряний"] }, `Сад Гетсиманський\nІван Багряний\nОлег Петренко\n${chapter}`);
    const agree = verifyBook({ ...base, extraction, ai: makeAi({ authors: ["Іван Багряний"], title: "Сад Гетсиманський" }) });
    const conflict = verifyBook({ ...base, extraction, ai: makeAi({ authors: ["Олег Петренко"], title: "Сад Гетсиманський" }) });

    assert.ok(conflict.score < agree.score);
    assert.ok(conflict.conflicts.some((c) => c.startsWith("Автор")));
  });

  it("перекладач, якого AI назвав автором, відкидається", () => {
    const v = verifyBook({
      filename: "a.epub",
      extraction: makeExtraction(
        "epub",
        { title: "1984", authors: ["George Orwell"], contributors: [{ name: "George Orwell", role: "author" }, { name: "Віталій Ткачук", role: "translator" }] },
        `George Orwell\n1984\nПереклад Віталій Ткачук\n${chapter}`,
      ),
      ai: makeAi({ authors: ["Віталій Ткачук"], title: "1984" }),
      catalog: null,
      thresholds,
    });

    assert.deepEqual(v.book.authors, ["George Orwell"]);
    assert.deepEqual(v.book.translators, ["Віталій Ткачук"]);
    assert.deepEqual(v.conflicts, []);
  });

  it("кілька авторів у різному порядку вважаються узгодженими", () => {
    const v = verifyBook({
      filename: "a.fb2",
      extraction: makeExtraction("fb2", { title: "Пікнік на узбіччі", authors: ["Аркадій Стругацький", "Борис Стругацький"] }, chapter),
      ai: makeAi({ authors: ["Борис Стругацький", "Аркадій Стругацький"], title: "Пікнік на узбіччі" }),
      catalog: null,
      thresholds,
    });

    assert.equal(v.book.authors.length, 2);
    assert.deepEqual(v.conflicts, []);
  });

  it("серія від AI приймається лише якщо є в тексті; том багатотомника", () => {
    const text = `Террі Пратчетт\nВартові! Вартові!\nДругий роман циклу «Нічна Варта»\n${chapter}`;
    const v = verifyBook({
      filename: "a.txt",
      extraction: makeExtraction("txt", {}, text),
      ai: makeAi({ authors: ["Террі Пратчетт"], title: "Вартові! Вартові!", series: "Нічна Варта", seriesNumber: 2 }),
      catalog: null,
      thresholds,
    });

    assert.equal(v.book.series, "Нічна Варта");
    assert.equal(v.book.seriesIndex, 2);

    const invented = verifyBook({
      filename: "a.txt",
      extraction: makeExtraction("txt", {}, `Террі Пратчетт\nВартові! Вартові!\n${chapter}`),
      ai: makeAi({ authors: ["Террі Пратчетт"], title: "Вартові! Вартові!", series: "Дискосвіт", seriesNumber: 8 }),
      catalog: null,
      thresholds,
    });

    assert.equal(invented.book.series, null);
  });

  it("збіг з каталогом підвищує впевненість", () => {
    const extraction = makeExtraction("pdf", { title: "Clean Code", authors: ["Robert C. Martin"] }, chapter);
    const record: CatalogRecord = { provider: "open-library", title: "Clean Code", authors: ["Robert C. Martin"], isbns: [], publisher: null, year: 2008, language: "en", series: null };
    const without = verifyBook({ filename: "cc.pdf", extraction, ai: null, catalog: null, thresholds });
    const withCatalog = verifyBook({ filename: "cc.pdf", extraction, ai: null, catalog: { record, score: 0.95, query: "q" }, thresholds });

    assert.ok(withCatalog.score > without.score);
    assert.equal(withCatalog.book.year, 2008);
  });
});

describe("Каталоги", () => {
  const rec = (title: string, authors: string[], isbns: string[] = []): CatalogRecord => ({
    provider: "google-books", title, authors, isbns, publisher: null, year: null, language: null, series: null,
  });

  it("ISBN-збіг має високу оцінку; лише назва — не вище 0.8", () => {
    assert.ok(scoreRecord({ isbn: "9780306406157", title: "Kobzar", authors: [] }, rec("Kobzar", ["T"], ["9780306406157"])) >= 0.95);
    assert.ok(scoreRecord({ isbn: null, title: "Kobzar", authors: [] }, rec("Kobzar", ["T"])) <= 0.8);
  });

  it("неоднозначні результати не обираються автоматично", () => {
    const decision = selectMatch({ isbn: null, title: "Emma", authors: [] }, [rec("Emma", ["Jane Austen"]), rec("Emma", ["Someone Else"])], "q");

    assert.equal(decision.match, null);
    assert.match(decision.reason, /неоднозначно/);
  });

  it("звіряє автора: інший автор — слабкий збіг", () => {
    const decision = selectMatch({ isbn: null, title: "Emma", authors: ["Jane Austen"] }, [rec("Emma", ["Jane Austen"]), rec("Emma", ["Someone Else"])], "q");
    assert.deepEqual(decision.match?.record.authors, ["Jane Austen"]);
  });

  it("сервіс: шукає за ISBN, кешує результат, переживає недоступність провайдера", async () => {
    let googleCalls = 0;
    let olCalls = 0;
    const fetchMock = (async (url: string | URL | Request) => {
      const u = String(url);

      if (u.includes("googleapis")) {
        googleCalls++;
        return new Response("down", { status: 503 });
      }

      olCalls++;
      assert.match(u, /isbn=9780306406157/);
      return Response.json({ docs: [{ title: "Kobzar", author_name: ["Taras Shevchenko"], isbn: ["9780306406157"], first_publish_year: 1840 }] });
    }) as typeof fetch;

    const service = new CatalogService([new GoogleBooksProvider(null, fetchMock), new OpenLibraryProvider(fetchMock)], {
      cacheFile: null,
      cacheTtlDays: 30,
      minIntervalMs: 0,
      timeoutMs: 1000,
    });

    const local = { isbn: "9780306406157", title: "Kobzar", authors: [] };
    const first = await service.lookup(local);
    const second = await service.lookup(local);

    assert.equal(first.match?.record.title, "Kobzar");
    assert.equal(second.match?.record.title, "Kobzar");
    assert.equal(olCalls, 1, "другий пошук узято з кешу");
    assert.equal(googleCalls, 2, "помилки не кешуються");
  });

  it("усі провайдери недоступні — результат без збігу, без винятку", async () => {
    const failing = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const service = new CatalogService([new OpenLibraryProvider(failing)], { cacheFile: null, cacheTtlDays: 1, minIntervalMs: 0, timeoutMs: 500 });

    const decision = await service.lookup({ isbn: null, title: "Anything", authors: ["A B"] });
    assert.equal(decision.match, null);
  });
});

describe("Дублікати", () => {
  it("однакові файли, одна книга в різних форматах, різні видання, схожі назви", () => {
    const austen = { authors: ["Jane Austen"], title: "Pride and Prejudice" };
    const records = [
      makeRecord("/in/a.epub", { ...austen, isbn: "9780141439518" }, { sha256: "a".repeat(64) }),
      makeRecord("/in/copy-of-a.epub", { ...austen, isbn: "9780141439518" }, { sha256: "a".repeat(64) }),
      makeRecord("/in/b.fb2", austen, { sha256: "b".repeat(64) }),
      makeRecord("/in/c.pdf", { ...austen, isbn: "9780307386861" }, { sha256: "c".repeat(64) }),
      makeRecord("/in/d.txt", { authors: ["Austen, Jane"], title: "Pride & Prejudice" }, { sha256: "d".repeat(64) }),
      makeRecord("/in/e.txt", { authors: ["Unknown"], title: "X" }, { sha256: "e".repeat(64), level: "LOW" }),
      makeRecord("/in/f.pdf", { authors: ["Jane Austen"], title: "Pride and Prejudice: Annotated Edition" }, { sha256: "f".repeat(64) }),
    ];

    const report = detectDuplicates(records);

    assert.equal(report.identical.length, 1);
    assert.equal(report.identical[0]?.files.length, 2);

    assert.equal(report.sameBook.length, 1);
    assert.deepEqual(report.sameBook[0]?.formats.sort(), ["epub", "fb2", "pdf", "txt"], "Pride & Prejudice — та сама книга");

    assert.equal(report.editions.length, 1, "два різні ISBN — два видання");

    assert.equal(report.possible.length, 1);
    assert.match(report.possible[0]?.reason ?? "", /схожі назви/);
  });
});
