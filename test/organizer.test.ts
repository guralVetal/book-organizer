import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it, mock } from "node:test";

import { EXTRACTOR_VERSION, MetadataCache } from "../src/cache/metadataCache.ts";
import {
  authorFolderName,
  destinationFor,
  executePlan,
  planOrganization,
  planUndo,
  readJournal,
  safeMove,
  sanitizeSegment,
} from "../src/organize/fileOrganizer.ts";
import { sha256File } from "../src/utils/fsutil.ts";
import { makeTempDir, removeDir } from "./helpers/fixtures.ts";
import { makeRecord } from "./helpers/records.ts";


describe("Назви файлів", () => {
  it("прибирає недопустимі символи, зарезервовані імена й крапки в кінці", () => {
    assert.equal(sanitizeSegment('Clean Code: A Handbook / "Agile"?'), "Clean Code - A Handbook - 'Agile'");
    assert.equal(sanitizeSegment("CON"), "CON_");
    assert.equal(sanitizeSegment("Назва..."), "Назва");
    assert.equal(sanitizeSegment("a<b>c|d*"), "a_b_c_d");
    assert.equal(sanitizeSegment("   "), "_");
    assert.ok(sanitizeSegment("Дуже довга назва ".repeat(20)).length <= 100);
  });

  it("папка автора для кількох авторів", () => {
    assert.equal(authorFolderName(["Іван Франко"]), "Іван Франко");
    assert.equal(authorFolderName(["A B", "C D"]), "A B, C D");
    assert.equal(authorFolderName(["A B", "C D", "E F", "G H"]), "A B et al");
  });

  it("структура для окремої книги й серії", () => {
    const standalone = destinationFor(makeRecord("/in/x.epub", { authors: ["Іван Багряний"], title: "Тигролови" }), "/lib");
    const series = destinationFor(makeRecord("/in/y.epub", { authors: ["Terry Pratchett"], title: "Guards! Guards!", series: "Discworld", seriesIndex: 8 }), "/lib");

    assert.equal(standalone?.dir, path.join("/lib", "Іван Багряний", "Тигролови"));
    assert.equal(standalone?.baseName, "Тигролови");
    assert.equal(series?.dir, path.join("/lib", "Terry Pratchett", "Discworld"));
    assert.equal(series?.baseName, "08 - Guards! Guards!");
  });
});

describe("План і переміщення", () => {
  let dir: string;
  let input: string;
  let output: string;

  before(async () => {
    dir = await makeTempDir();
  });

  after(() => removeDir(dir));

  async function setup(name: string, files: Record<string, string>) {
    input = path.join(dir, name, "in");
    output = path.join(dir, name, "out");
    await fs.mkdir(input, { recursive: true });
    await fs.mkdir(output, { recursive: true });

    for (const [file, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(input, file)), { recursive: true });
      await fs.writeFile(path.join(input, file), content);
    }
  }

  async function record(file: string, book: Parameters<typeof makeRecord>[1], level: "HIGH" | "MEDIUM" | "LOW" = "HIGH") {
    const full = path.join(input, file);
    const r = makeRecord(full, book, { sha256: await sha256File(full), level });

    if (level === "LOW") r.status = "review";

    r.file.extension = path.extname(file);
    return r;
  }

  it("dry-run нічого не змінює на диску", async () => {
    await setup("dry", { "a.epub": "A", "b.txt": "B" });
    const records = [await record("a.epub", { authors: ["X Y"], title: "Book" }), await record("b.txt", null, "LOW")];
    const plan = await planOrganization(records, { outputDir: output, duplicateAction: "skip" });
    const results = await executePlan(plan, { dryRun: true, journalFile: null });

    assert.equal(results.length, 2);
    assert.ok(results.every((r) => r.status === "planned"));
    assert.deepEqual((await fs.readdir(input)).sort(), ["a.epub", "b.txt"]);
    assert.deepEqual(await fs.readdir(output), []);
  });

  it("групує формати однієї книги в одній папці; невпевнені — у Needs Review", async () => {
    await setup("group", { "x1.epub": "E", "x2.fb2": "F", "x3.pdf": "P", "unknown.txt": "?" });
    const book = { authors: ["Jane Austen"], title: "Emma" };
    const records = [await record("x1.epub", book), await record("x2.fb2", book), await record("x3.pdf", book, "MEDIUM"), await record("unknown.txt", null, "LOW")];
    const plan = await planOrganization(records, { outputDir: output, duplicateAction: "skip" });
    const targets = plan.moves.map((move) => path.relative(output, move.target)).sort();

    assert.deepEqual(targets, [
      path.join("Jane Austen", "Emma", "Emma.epub"),
      path.join("Jane Austen", "Emma", "Emma.fb2"),
      path.join("Jane Austen", "Emma", "Emma.pdf"),
      path.join("Needs Review", "unknown.txt"),
    ]);
    assert.match(plan.moves.find((m) => m.target.endsWith(".pdf"))?.reason ?? "", /MEDIUM/);
  });

  it("колізії імен: наявний файл не перезаписується, додається (2); такий самий файл пропускається", async () => {
    await setup("collide", { "new.epub": "NEW CONTENT", "same.epub": "SAME CONTENT" });
    const existingDir = path.join(output, "A B", "T");
    await fs.mkdir(existingDir, { recursive: true });
    await fs.writeFile(path.join(existingDir, "T.epub"), "OLD CONTENT");

    const sameDir = path.join(output, "C D", "S");
    await fs.mkdir(sameDir, { recursive: true });
    await fs.writeFile(path.join(sameDir, "S.epub"), "SAME CONTENT");

    const records = [await record("new.epub", { authors: ["A B"], title: "T" }), await record("same.epub", { authors: ["C D"], title: "S" })];
    const plan = await planOrganization(records, { outputDir: output, duplicateAction: "skip" });

    assert.equal(plan.moves.length, 1);
    assert.equal(path.basename(plan.moves[0]?.target ?? ""), "T (2).epub");
    assert.match(plan.skipped[0]?.reason ?? "", /уже є/);

    await executePlan(plan, { dryRun: false, journalFile: null });
    assert.equal(await fs.readFile(path.join(existingDir, "T.epub"), "utf8"), "OLD CONTENT");
    assert.equal(await fs.readFile(path.join(existingDir, "T (2).epub"), "utf8"), "NEW CONTENT");
  });

  it("різні видання одного формату розрізняються в назві; ідентичні дублікати лишаються на місці", async () => {
    await setup("editions", { "e1.pdf": "ED1", "e2.pdf": "ED2", "e1-copy.pdf": "ED1" });
    const records = [
      await record("e1.pdf", { authors: ["A B"], title: "Book", isbn: "9780306406157", publisher: "Pub", year: 2001 }),
      await record("e2.pdf", { authors: ["A B"], title: "Book", isbn: "9789660345676", publisher: "Other", year: 2015 }),
      await record("e1-copy.pdf", { authors: ["A B"], title: "Book", isbn: "9780306406157", publisher: "Pub", year: 2001 }),
    ];
    const plan = await planOrganization(records, { outputDir: output, duplicateAction: "skip" });
    const names = plan.moves.map((move) => path.basename(move.target)).sort();

    assert.equal(plan.moves.length, 2);
    assert.ok(names.includes("Book.pdf"));
    assert.ok(names.some((name) => /Book \(Other, 2015\)\.pdf|Book \(Pub, 2001\)\.pdf/.test(name)));
    assert.match(plan.skipped.find((s) => s.source.endsWith("e1-copy.pdf"))?.reason ?? "", /дублікат/);
  });

  it("переміщення перевіряється й записується в журнал; відкат повертає файли", async () => {
    await setup("move", { "sub/book.fb2": "FB2 DATA", "loose.txt": "TXT" });
    const records = [await record(path.join("sub", "book.fb2"), { authors: ["A B"], title: "Title" }), await record("loose.txt", null, "LOW")];
    const plan = await planOrganization(records, { outputDir: output, duplicateAction: "skip" });
    const journal = path.join(dir, "move", "journal.jsonl");
    const results = await executePlan(plan, { dryRun: false, journalFile: journal });

    assert.ok(results.every((r) => r.status === "moved"), JSON.stringify(results));
    assert.equal(await fs.readFile(path.join(output, "A B", "Title", "Title.fb2"), "utf8"), "FB2 DATA");
    assert.equal(await fs.readFile(path.join(output, "Needs Review", "loose.txt"), "utf8"), "TXT");
    await assert.rejects(fs.access(path.join(input, "sub", "book.fb2")));

    const entries = await readJournal(journal);
    assert.equal(entries.length, 2);

    const undo = await executePlan(planUndo(entries), { dryRun: false, journalFile: null });
    assert.ok(undo.every((r) => r.status === "moved"));
    assert.equal(await fs.readFile(path.join(input, "sub", "book.fb2"), "utf8"), "FB2 DATA");
  });

  it("safeMove: відмова, якщо ціль існує; оригінал не втрачається", async () => {
    await setup("exists", { "a.txt": "A" });
    await fs.writeFile(path.join(output, "a.txt"), "B");

    await assert.rejects(safeMove(path.join(input, "a.txt"), path.join(output, "a.txt"), null), /уже існує/);
    assert.equal(await fs.readFile(path.join(input, "a.txt"), "utf8"), "A");
    assert.equal(await fs.readFile(path.join(output, "a.txt"), "utf8"), "B");
  });

  it("safeMove: якщо hard link неможливий — копія з перевіркою SHA-256", async () => {
    await setup("copy", { "a.txt": "COPY ME" });
    const source = path.join(input, "a.txt");
    const hash = await sha256File(source);
    const linkMock = mock.method(fs, "link", async () => {
      throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
    });

    try {
      const method = await safeMove(source, path.join(output, "x", "a.txt"), hash);
      assert.equal(method, "copy");
    } finally {
      linkMock.mock.restore();
    }

    assert.equal(await fs.readFile(path.join(output, "x", "a.txt"), "utf8"), "COPY ME");
    await assert.rejects(fs.access(source));
    assert.deepEqual((await fs.readdir(path.join(output, "x"))).filter((n) => n.includes("staging")), []);
  });

  it("safeMove: невідповідність контрольної суми — оригінал лишається, staging прибирається", async () => {
    await setup("badhash", { "a.txt": "DATA" });
    const source = path.join(input, "a.txt");
    const linkMock = mock.method(fs, "link", async () => {
      throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
    });

    try {
      await assert.rejects(safeMove(source, path.join(output, "y", "a.txt"), "0".repeat(64)), /Контрольна сума/);
    } finally {
      linkMock.mock.restore();
    }

    assert.equal(await fs.readFile(source, "utf8"), "DATA");
    assert.deepEqual(await fs.readdir(path.join(output, "y")), []);
  });
});

describe("Кеш", () => {
  let dir: string;

  before(async () => {
    dir = await makeTempDir();
  });

  after(() => removeDir(dir));

  it("зберігає й відновлює хеші та результати; зміна розміру інвалідовує запис", async () => {
    const cache = MetadataCache.inDir(dir);
    cache.rememberFile("/books/a.epub", 10, 111, "h".repeat(64));
    cache.setBook({
      sha256: "h".repeat(64),
      size: 10,
      mtimeMs: 111,
      extractorVersion: EXTRACTOR_VERSION,
      extraction: null,
      extractionError: "x",
      aiKey: null,
      ai: null,
      aiCall: null,
      verification: null,
      status: "error",
      updatedAt: "",
    });
    await cache.save();

    const reloaded = MetadataCache.inDir(dir);
    await reloaded.load();

    assert.equal(reloaded.knownHash("/books/a.epub", 10, 111), "h".repeat(64));
    assert.equal(reloaded.knownHash("/books/a.epub", 11, 111), null, "змінився розмір");
    assert.equal(reloaded.knownHash("/books/a.epub", 10, 222), null, "змінився час");
    assert.ok(reloaded.getBook("h".repeat(64), 10));
    assert.equal(reloaded.getBook("h".repeat(64), 99), null);
  });
});
